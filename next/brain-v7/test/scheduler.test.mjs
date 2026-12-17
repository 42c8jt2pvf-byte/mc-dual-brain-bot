import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PriorityScheduler } from '../scheduler.mjs';

function makeRunner() {
    return {
        busy: false,
        starts: [],
        cancels: [],
        async start(goal, owner) { this.starts.push({ goal, owner }); this.busy = true; return { id: 't', goal, owner }; },
        async cancel(reason) { this.cancels.push(reason); this.busy = false; },
    };
}

function makeBody(state = {}) {
    const s = {
        connected: true, food: 20, freeSlots: 30, isDay: true, inventory: {},
        nearbyEntities: [], ...state,
    };
    return { lastState: s, async getState() { return s; } };
}

function tmpDir() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'mc-schedule-'));
}

test('player command preempts background and clear pause', async () => {
    const runner = makeRunner();
    const s = new PriorityScheduler({ runner, body: makeBody(), stateDir: tmpDir() });
    await s.playerStop('test stop');
    assert.equal(s.status().pausedByPlayer, true);
    await s.playerGoal('去存东西', 'Steve');
    assert.equal(s.status().pausedByPlayer, false);
    assert.equal(runner.starts.at(-1).owner, 'player:Steve');
});

test('highest-priority due job wins by world condition', async () => {
    const runner = makeRunner();
    const s = new PriorityScheduler({ runner, body: makeBody({ food: 8 }), stateDir: tmpDir() });
    const job = s.pick(s.body.lastState);
    assert.equal(job.id, 'eat_when_hungry');
});

test('tick starts a background job and records owner', async () => {
    const runner = makeRunner();
    const s = new PriorityScheduler({ runner, body: makeBody(), stateDir: tmpDir() });
    s.jobs.forEach(j => { j.nextDue = 0; });
    await s.tick();
    assert.ok(runner.starts.length >= 1);
    assert.match(runner.starts[0].owner, /^schedule:/);
});

test('cancelled background job becomes due again, failed job backs off', async () => {
    const runner = makeRunner();
    const s = new PriorityScheduler({ runner, body: makeBody(), stateDir: tmpDir() });
    s.jobs.forEach(j => { j.nextDue = 0; });
    await s.tick();
    const id = s.activeJobId;
    s.onTaskEnd({ status: 'cancelled', task: { owner: `schedule:${id}` }, reason: 'player' });
    assert.equal(s.job(id).nextDue <= Date.now(), true);
    s.activeJobId = id;
    s.onTaskEnd({ status: 'failed', task: { owner: `schedule:${id}` }, reason: 'boom' });
    assert.ok(s.job(id).nextDue > Date.now());
});

test('player stop pauses the schedule until the next player goal', async () => {
    const runner = makeRunner();
    const s = new PriorityScheduler({ runner, body: makeBody(), stateDir: tmpDir() });
    await s.playerStop('halt');
    await s.tick();
    assert.equal(runner.starts.length, 0);
    await s.playerGoal('继续农场', 'Steve');
    assert.equal(s.status().pausedByPlayer, false);
});

test('a background chore that overruns the time budget is cancelled', async () => {
    const runner = makeRunner();
    runner.busy = true;
    runner.task = {
        owner: 'schedule:torch_base', status: 'running',
        createdAt: new Date(Date.now() - 20 * 60_000).toISOString(),
    };
    const s = new PriorityScheduler({
        runner, body: makeBody(), stateDir: tmpDir(), maxTaskMs: 15 * 60_000,
    });
    await s.tick();
    assert.equal(runner.cancels.length, 1);
    assert.match(runner.cancels[0], /超过 15 分钟上限/);
});

test('a fresh chore and an old player task are not reaped', async () => {
    const runner = makeRunner();
    runner.busy = true;
    runner.task = {
        owner: 'schedule:harvest_wheat', status: 'running',
        createdAt: new Date(Date.now() - 60_000).toISOString(),
    };
    const s = new PriorityScheduler({
        runner, body: makeBody(), stateDir: tmpDir(), maxTaskMs: 15 * 60_000,
    });
    await s.tick();
    assert.equal(runner.cancels.length, 0);

    runner.task = {
        owner: 'player:Steve', status: 'running',
        createdAt: new Date(Date.now() - 60 * 60_000).toISOString(),
    };
    await s.tick();
    assert.equal(runner.cancels.length, 0);
});
