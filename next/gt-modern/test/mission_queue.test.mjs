import test from 'node:test';
import assert from 'node:assert/strict';
import {
    MissionQueue, createMissionQueue, MISSION_STATUSES, SCHEMA_VERSION,
} from '../brain/mission_queue.mjs';

// Deterministic clock: returns each stamp in turn, then repeats the last one.
function clock(...stamps) {
    let i = 0;
    return () => stamps[Math.min(i++, stamps.length - 1)];
}

const step = (kind, extra = {}) => ({ kind, ...extra });
const runningCount = (queue) => queue.list().filter((m) => m.status === 'running').length;
const compact = (queue) => queue.list().map((m) => [m.id, m.status, m.cursor]);

// Current-generation helpers: completeStep/failStep now require the caller to
// present the mission generation, so tests must opt in explicitly.
function completeCurrent(queue, id, result = {}) {
    return queue.completeStep(id, result, { generation: queue.get(id)?.generation });
}
function failCurrent(queue, id, error = null) {
    return queue.failStep(id, error, { generation: queue.get(id)?.generation });
}

test('enqueue creates a queued mission with indexed pending steps', () => {
    const q = new MissionQueue({ now: clock('2026-12-17T00:00:00.000Z') });
    const mission = q.enqueue({
        goal: '  做出第一台 GT 机器  ',
        priority: 10,
        steps: [step('craft', { item: 'gtceu:lv_macerator' }), step('place')],
        meta: { source: 'player' },
    });

    assert.equal(mission.id, 'mission_1');
    assert.equal(mission.goal, '做出第一台 GT 机器');
    assert.equal(mission.status, 'queued');
    assert.equal(mission.priority, 10);
    assert.equal(mission.cursor, 0);
    assert.equal(mission.parentId, null);
    assert.equal(mission.generation, 0);
    assert.equal(mission.reason, '');
    assert.deepEqual(mission.history, []);
    assert.deepEqual(mission.steps.map((s) => [s.index, s.status, s.kind]), [
        [0, 'pending', 'craft'],
        [1, 'pending', 'place'],
    ]);
    assert.equal(mission.createdAt, '2026-12-17T00:00:00.000Z');
    assert.equal(mission.updatedAt, mission.createdAt);
    assert.deepEqual(q.get('mission_1').meta, { source: 'player' });
    // enqueue alone must not start anything
    assert.equal(q.getActive(), null);
});

test('queue-owned fields cannot be smuggled in through a step spec', () => {
    const q = new MissionQueue();
    const mission = q.enqueue({ goal: 'x', steps: [{ kind: 'wait', index: 9, status: 'done' }] });
    assert.deepEqual([mission.steps[0].index, mission.steps[0].status], [0, 'pending']);
});

test('returned missions are copies, not live queue state', () => {
    const q = new MissionQueue();
    q.enqueue({ goal: 'a', steps: [step('mine')], meta: { n: 1 } });

    const view = q.get('mission_1');
    view.status = 'done';
    view.steps[0].status = 'done';
    view.meta.n = 99;
    view.history.push({ type: 'fake' });

    assert.equal(q.get('mission_1').status, 'queued');
    assert.equal(q.get('mission_1').steps[0].status, 'pending');
    assert.deepEqual(q.get('mission_1').meta, { n: 1 });
    assert.deepEqual(q.get('mission_1').history, []);
});

test('same priority missions run in FIFO order', () => {
    const q = createMissionQueue();
    q.enqueue({ goal: 'a', steps: [step('mine')] });
    q.enqueue({ goal: 'b', steps: [step('mine')] });
    q.enqueue({ goal: 'c', steps: [step('mine')] });

    assert.equal(q.startNext().goal, 'a');
    // idempotent while a is running and nothing outranks it
    assert.equal(q.startNext().goal, 'a');

    completeCurrent(q, 'mission_1', { ok: true });
    assert.equal(q.get('mission_1').status, 'done');
    assert.equal(q.startNext().goal, 'b');

    completeCurrent(q, 'mission_2', {});
    assert.equal(q.startNext().goal, 'c');
    q.cancel('mission_3', 'test cleanup');
    assert.equal(q.startNext(), null);
    assert.deepEqual(compact(q), [
        ['mission_1', 'done', 1],
        ['mission_2', 'done', 1],
        ['mission_3', 'cancelled', 0],
    ]);
});

test('a higher priority mission preempts the running one and keeps its cursor', () => {
    const q = new MissionQueue();
    q.enqueue({ goal: 'autonomous: gather wood', priority: 0, steps: [step('mine'), step('mine'), step('mine')] });
    assert.equal(q.startNext().id, 'mission_1');
    completeCurrent(q, 'mission_1', { got: 'log' });
    assert.equal(q.get('mission_1').cursor, 1);

    q.enqueue({ goal: 'player: come here', priority: 100, steps: [step('goto')] });
    // enqueue is side-effect free; preemption happens when the scheduler runs
    assert.equal(q.get('mission_1').status, 'running');

    const active = q.startNext();
    assert.equal(active.id, 'mission_2');
    assert.equal(active.status, 'running');
    assert.equal(runningCount(q), 1);

    const paused = q.get('mission_1');
    assert.equal(paused.status, 'paused');
    assert.equal(paused.cursor, 1);
    assert.match(paused.reason, /preempted_by:mission_2/);
    assert.equal(paused.steps[0].status, 'done');
    assert.equal(paused.steps[1].status, 'pending');
    assert.ok(paused.history.some((h) => h.type === 'pause'));

    // a result from the preempted mission cannot advance anything
    assert.equal(completeCurrent(q, 'mission_1', { got: 'wood' }), null);
    assert.equal(q.get('mission_1').cursor, 1);

    completeCurrent(q, 'mission_2', { at: 'player' });
    assert.equal(q.get('mission_2').status, 'done');
    // the autonomous mission stays paused until explicitly resumed
    assert.equal(q.startNext(), null);
    assert.equal(q.getActive(), null);

    assert.equal(q.resume('mission_1').status, 'running');
    assert.equal(q.getActive().cursor, 1);
    completeCurrent(q, 'mission_1', {});
    completeCurrent(q, 'mission_1', {});
    const finished = q.get('mission_1');
    assert.equal(finished.status, 'done');
    assert.equal(finished.cursor, 3);
    assert.equal(finished.reason, 'all_steps_done');
});

test('pause/resume keep the cursor and block results while not running', () => {
    const q = new MissionQueue();
    q.enqueue({ goal: 'build', steps: [step('craft'), step('place')] });
    q.startNext();

    const paused = q.pause('mission_1', 'safety');
    assert.equal(paused.status, 'paused');
    assert.equal(paused.reason, 'safety');
    assert.equal(q.getActive(), null);
    assert.equal(runningCount(q), 0);

    // paused: no step may start, even with a "fresh" result
    assert.equal(completeCurrent(q, 'mission_1', {}), null);
    assert.equal(failCurrent(q, 'mission_1', 'boom'), null);
    assert.equal(q.get('mission_1').cursor, 0);
    assert.equal(q.get('mission_1').steps[0].status, 'pending');

    assert.equal(q.resume('mission_1').status, 'running');
    assert.equal(q.get('mission_1').cursor, 0);
    assert.equal(q.resume('mission_1'), null); // already running
    assert.equal(q.pause('mission_1').reason, 'paused'); // default reason
    assert.equal(q.pause('mission_1'), null); // already paused
    assert.equal(q.getActive(), null);
});

test('resume requeues when it does not outrank the running mission', () => {
    const q = new MissionQueue();
    q.enqueue({ goal: 'a', priority: 10, steps: [step('x'), step('y')] });
    q.enqueue({ goal: 'b', priority: 10, steps: [step('x')] });
    q.startNext();               // a
    completeCurrent(q, 'mission_1', {});
    q.pause('mission_1', 'hold');
    q.startNext();               // b, because a is paused
    assert.equal(q.getActive().id, 'mission_2');

    const requeued = q.resume('mission_1');
    assert.equal(requeued.status, 'queued');
    assert.match(requeued.reason, /requeued_behind:mission_2/);
    assert.equal(q.getActive().id, 'mission_2');

    q.cancel('mission_2', 'done waiting');
    assert.equal(q.startNext().id, 'mission_1');
    assert.equal(q.get('mission_1').cursor, 1); // cursor survived the round trip
    assert.equal(q.get('mission_1').steps[0].status, 'done');
});

test('resume preempts when it does outrank the running mission', () => {
    const q = new MissionQueue();
    q.enqueue({ goal: 'low', priority: 1, steps: [step('x')] });
    q.enqueue({ goal: 'high', priority: 99, steps: [step('x')] });
    q.startNext();
    assert.equal(q.getActive().id, 'mission_2'); // highest priority wins
    q.pause('mission_2', 'hold');
    assert.equal(q.startNext().id, 'mission_1');

    const resumed = q.resume('mission_2');
    assert.equal(resumed.status, 'running');
    assert.equal(q.get('mission_1').status, 'paused');
    assert.match(q.get('mission_1').reason, /preempted_by:mission_2/);
    assert.equal(runningCount(q), 1);
});

test('cancel stops the mission for good and is terminal', () => {
    const q = new MissionQueue();
    q.enqueue({ goal: 'a', steps: [step('x'), step('y'), step('z')] });
    q.enqueue({ goal: 'b', steps: [step('x')] });
    q.startNext();
    completeCurrent(q, 'mission_1', {});

    const cancelled = q.cancel('mission_1', 'player said stop');
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(cancelled.cursor, 1);
    assert.equal(cancelled.reason, 'player said stop');
    assert.equal(q.getActive(), null);

    assert.equal(completeCurrent(q, 'mission_1', {}), null);
    assert.equal(failCurrent(q, 'mission_1', 'late'), null);
    assert.equal(q.resume('mission_1'), null);
    assert.equal(q.get('mission_1').cursor, 1);
    assert.equal(q.get('mission_1').steps[1].status, 'pending');
    assert.equal(q.startNext().id, 'mission_2'); // cancelled is never picked again

    assert.equal(q.cancel('mission_1', 'again').status, 'cancelled');
    assert.equal(q.get('mission_1').history.filter((h) => h.type === 'cancel').length, 1);
});

test('blocked missions keep their cursor and resume like paused ones', () => {
    const q = new MissionQueue();
    q.enqueue({ goal: 'wait for power', steps: [step('x'), step('y')] });
    q.startNext();
    completeCurrent(q, 'mission_1', {});

    const blocked = q.block('mission_1', 'no_power');
    assert.equal(blocked.status, 'blocked');
    assert.equal(q.getActive(), null);
    assert.equal(completeCurrent(q, 'mission_1', {}), null);
    assert.equal(q.pause('mission_1', 'still waiting').status, 'paused');
    assert.equal(q.resume('mission_1').status, 'running');
    assert.equal(q.get('mission_1').cursor, 1);
});

test('completeStep never runs past the end and ignores duplicate delivery', () => {
    const q = new MissionQueue();
    q.enqueue({ goal: 'two steps', steps: [step('a'), step('b')] });
    q.startNext();

    completeCurrent(q, 'mission_1', { stepIndex: 0, ok: true });
    assert.equal(q.get('mission_1').cursor, 1);

    // redelivery of step 0 must not consume step 1
    assert.equal(completeCurrent(q, 'mission_1', { stepIndex: 0, ok: true }), null);
    assert.equal(q.get('mission_1').cursor, 1);
    assert.equal(q.get('mission_1').steps[1].status, 'pending');

    const done = completeCurrent(q, 'mission_1', { stepIndex: 1, ok: true });
    assert.equal(done.status, 'done');
    assert.equal(done.cursor, 2);

    assert.equal(completeCurrent(q, 'mission_1', { stepIndex: 2 }), null);
    assert.equal(completeCurrent(q, 'mission_1', {}), null);
    const after = q.get('mission_1');
    assert.equal(after.cursor, 2);
    assert.equal(after.steps.length, 2);
    assert.deepEqual(after.steps.map((s) => s.status), ['done', 'done']);
});

test('failStep fails the mission and later results are ignored', () => {
    const q = new MissionQueue();
    q.enqueue({ goal: 'a', steps: [step('x'), step('y')] });
    q.startNext();

    const failed = failCurrent(q, 'mission_1', { code: 'out_of_reach', message: 'too far' });
    assert.equal(failed.status, 'failed');
    assert.equal(failed.reason, 'too far');
    assert.equal(failed.cursor, 0);
    assert.equal(failed.steps[0].status, 'failed');
    assert.equal(failed.history.at(-1).type, 'failed');

    assert.equal(completeCurrent(q, 'mission_1', {}), null);
    assert.equal(q.get('mission_1').status, 'failed');
    assert.equal(q.getActive(), null);
});

test('stale generation tokens cannot advance a resumed mission', () => {
    const q = new MissionQueue();
    q.enqueue({ goal: 'long', steps: [step('a'), step('b')] });
    q.startNext();

    const token = q.getActive().generation;
    q.pause('mission_1', 'safety');
    q.resume('mission_1');
    assert.ok(q.get('mission_1').generation > token);

    // the result produced by the pre-pause attempt is stale
    assert.equal(q.completeStep('mission_1', {}, { generation: token }), null);
    assert.equal(q.get('mission_1').cursor, 0);

    const fresh = q.getActive().generation;
    assert.equal(q.completeStep('mission_1', {}, { generation: fresh }).cursor, 1);
});

test('a missing generation token cannot advance a mission', () => {
    const q = new MissionQueue();
    q.enqueue({ goal: 'long', steps: [step('a')] });
    q.startNext();
    q.pause('mission_1', 'safety');
    q.resume('mission_1');
    assert.equal(q.completeStep('mission_1', {}), null, 'no token means no proof of generation');
    assert.equal(q.failStep('mission_1', 'boom'), null);
    const current = q.getActive().generation;
    assert.equal(q.completeStep('mission_1', {}, { generation: current }).cursor, 1);
});

test('snapshot/restore continues at the next unfinished step', () => {
    const q = new MissionQueue({ now: clock('2026-12-17T00:00:00.000Z', '2026-12-17T00:00:01.000Z', '2026-12-17T00:00:02.000Z') });
    q.enqueue({ goal: 'machine', priority: 7, steps: [step('a'), step('b'), step('c')], meta: { n: 1 } });
    q.enqueue({ goal: 'later', priority: 0, steps: [step('d')] });
    q.startNext();
    completeCurrent(q, 'mission_1', { ok: true });

    const snapshot = q.snapshot();
    assert.equal(snapshot.schemaVersion, SCHEMA_VERSION);
    assert.deepEqual(JSON.parse(JSON.stringify(snapshot)), snapshot); // JSON-safe
    const text = JSON.stringify(snapshot);

    const restored = MissionQueue.fromSnapshot(text, { now: clock('2026-12-17T01:00:00.000Z') });
    assert.deepEqual(compact(restored), [
        ['mission_1', 'running', 1],
        ['mission_2', 'queued', 0],
    ]);
    assert.equal(restored.getActive().id, 'mission_1');
    assert.equal(restored.get('mission_1').steps[0].status, 'done');
    assert.equal(restored.get('mission_1').steps[1].status, 'pending');
    assert.deepEqual(restored.get('mission_1').meta, { n: 1 });

    // ids are not reused, so a new mission cannot inherit the old one's results
    assert.equal(restored.enqueue({ goal: 'fresh' }).id, 'mission_3');

    completeCurrent(restored, 'mission_1', {});
    completeCurrent(restored, 'mission_1', {});
    const finished = restored.get('mission_1');
    assert.equal(finished.status, 'done');
    assert.equal(finished.cursor, 3);
    // step 0 was not re-executed after the restore
    assert.equal(finished.history.filter((h) => h.type === 'step').length, 3);
});

test('restore invalidates outstanding step tokens', () => {
    const q = new MissionQueue();
    q.enqueue({ goal: 'long', steps: [step('a'), step('b')] });
    q.startNext();
    const token = q.getActive().generation;

    const restored = new MissionQueue().restore(q.snapshot());
    assert.ok(restored.get('mission_1').generation > token);
    assert.equal(restored.completeStep('mission_1', {}, { generation: token }), null);
    assert.equal(restored.get('mission_1').cursor, 0);

    const current = restored.getActive().generation;
    assert.equal(restored.completeStep('mission_1', {}, { generation: current }).cursor, 1);
});

test('restore rejects a broken or foreign checkpoint without mutating the queue', () => {
    const good = new MissionQueue();
    good.enqueue({ goal: 'a', steps: [step('x')] });
    good.enqueue({ goal: 'b', steps: [step('x')] });
    good.startNext();
    const before = good.snapshot();

    assert.throws(() => good.restore(null), /snapshot must be an object/);
    assert.throws(() => good.restore('{oops'), /not valid JSON/);
    assert.throws(() => good.restore({ ...before, schemaVersion: 'gtm.v0' }), /schemaVersion/);
    assert.throws(() => good.restore({ ...before, kind: 'task' }), /kind/);

    const badOrder = JSON.parse(JSON.stringify(before));
    badOrder.order = [...badOrder.order, 'mission_99'];
    assert.throws(() => good.restore(badOrder), /order/);

    const badStatus = JSON.parse(JSON.stringify(before));
    badStatus.missions[0].status = 'zombie';
    assert.throws(() => good.restore(badStatus), /status/);

    const badCursor = JSON.parse(JSON.stringify(before));
    badCursor.missions[0].cursor = 2;
    assert.throws(() => good.restore(badCursor), /cursor/);

    const twoRunning = JSON.parse(JSON.stringify(before));
    twoRunning.missions[1].status = 'running';
    assert.throws(() => good.restore(twoRunning), /more than one running mission/);

    // the live queue still works after every rejected restore
    assert.deepEqual(good.snapshot(), before);
    assert.equal(good.getActive().id, 'mission_1');
});

test('a mission without steps is closed instead of blocking the queue', () => {
    const q = new MissionQueue();
    q.enqueue({ goal: 'already done' });
    q.enqueue({ goal: 'real', steps: [step('x')] });

    const active = q.startNext();
    assert.equal(active.id, 'mission_2');
    const empty = q.get('mission_1');
    assert.equal(empty.status, 'done');
    assert.equal(empty.reason, 'no_steps');
    assert.equal(runningCount(q), 1);
});

test('enqueue validates its input', () => {
    const q = new MissionQueue();
    assert.throws(() => q.enqueue({}), /goal/);
    assert.throws(() => q.enqueue({ goal: '   ' }), /goal/);
    assert.throws(() => q.enqueue({ goal: 'x'.repeat(513) }), /goal/);
    assert.throws(() => q.enqueue({ goal: 'x', priority: Number.NaN }), /priority/);
    assert.throws(() => q.enqueue({ goal: 'x', priority: '10' }), /priority/);
    assert.throws(() => q.enqueue({ goal: 'x', steps: 'mine' }), /steps/);
    assert.throws(() => q.enqueue({ goal: 'x', steps: [null] }), /steps\[0\]/);
    assert.throws(() => q.enqueue({ goal: 'x', parentId: 7 }), /parentId/);
    assert.throws(() => q.enqueue({ goal: 'x', meta: [] }), /meta/);
    assert.throws(() => q.pause('nope'), /unknown mission/);
    assert.equal(q.get('nope'), null);
    assert.deepEqual(q.list(), []);
});

test('restore rejects a cursor that would re-run a completed step', () => {
    const q = new MissionQueue();
    q.enqueue({ goal: 'rollback', steps: [step('a'), step('b')] });
    const snap = q.snapshot();
    snap.missions[0].cursor = 1; // step 0 is still pending
    assert.throws(() => new MissionQueue().restore(snap), /before cursor must be done/);
});

test('restore rejects a paused mission whose cursor is at the end', () => {
    const q = new MissionQueue();
    q.enqueue({ goal: 'stuck', steps: [step('a'), step('b')] });
    q.startNext();
    completeCurrent(q, 'mission_1', {});
    q.pause('mission_1', 'hold');
    const snap = q.snapshot();
    snap.missions[0].cursor = 2;
    snap.missions[0].steps[1].status = 'done';
    assert.throws(() => new MissionQueue().restore(snap), /unfinished step/);
});

test('restore rejects a nextId that would collide with an existing mission', () => {
    const q = new MissionQueue();
    q.enqueue({ goal: 'id', steps: [step('a')] });
    const snap = q.snapshot();
    snap.nextId = 1;
    assert.throws(() => new MissionQueue().restore(snap), /nextId/);
});

test('statuses stay within the documented set and at most one mission runs', () => {
    const q = new MissionQueue();
    const check = () => {
        const list = q.list();
        for (const mission of list) assert.ok(MISSION_STATUSES.includes(mission.status), mission.status);
        assert.ok(list.filter((m) => m.status === 'running').length <= 1);
    };
    q.enqueue({ goal: 'a', steps: [step('x'), step('y')] }); check();
    q.enqueue({ goal: 'b', steps: [step('x')] }); check();
    q.startNext(); check();
    q.block('mission_1', 'no_power'); check();
    assert.equal(q.get('mission_1').status, 'blocked');
    q.resume('mission_1'); check();
    assert.equal(q.get('mission_1').status, 'running');
    q.pause('mission_1', 'hold'); check();
    q.startNext(); check();
    assert.equal(q.get('mission_2').status, 'running');
    q.cancel('mission_1', 'drop'); check();
    completeCurrent(q, 'mission_2', {}); check();
    assert.deepEqual(q.list().map((m) => m.status), ['cancelled', 'done']);
    q.enqueue({ goal: 'c', steps: [step('x')] }); check();
    assert.equal(q.list().at(-1).status, 'queued');
});
