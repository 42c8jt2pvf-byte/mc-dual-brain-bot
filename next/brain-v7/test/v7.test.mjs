import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { SKILLS, validateSchema } from '../skills.mjs';
import { TaskRunner } from '../task_runner.mjs';
import { BodyBus } from '../body_client.mjs';

function makeState(over = {}) {
    return {
        connected: true,
        position: { x: 0, y: 64, z: 0 },
        health: 20, food: 10,
        inventory: { apple: 1, cobblestone: 4 },
        freeSlots: 20,
        nearbyEntities: [],
        env: { inWater: false, oxygen: 20 },
        ...over,
    };
}

function makeBody() {
    const state = makeState();
    return {
        state,
        calls: [],
        async getState() { return JSON.parse(JSON.stringify(state)); },
        async call(name, args) {
            this.calls.push({ name, args });
            if (name === 'eat_food') {
                state.food = 20;
                state.health = 20;
                return { text: `已吃下 ${args.food_name || 'apple'}（当前饱食度 20/20，血量 20/20）。` };
            }
            if (name === 'go_to_position') {
                state.position = { x: args.x, y: args.y, z: args.z };
                return { text: `已到达 (${args.x}, ${args.y}, ${args.z})。` };
            }
            if (name === 'collect_blocks') {
                // deliberately do nothing: tests verification, not the body
                return { text: `已采集 1 个 ${args.block_name}` };
            }
            return { text: 'ok' };
        },
    };
}

function makePlanner(plans) {
    let i = 0;
    return {
        calls: [],
        async next(ctx) {
            this.calls.push(ctx);
            const p = plans[Math.min(i++, plans.length - 1)];
            return typeof p === 'function' ? p(ctx) : p;
        },
    };
}

function makeMemory() {
    const mem = { goal: null, events: [] };
    return {
        mem,
        setActiveGoal(g) { mem.goal = g; },
        clearActiveGoal(r) { mem.events.push(r); mem.goal = null; },
        buildPromptMemory() { return ''; },
        remember(e) { mem.events.push(e); },
        getRecentDialogues() { return []; },
        getStats() { return {}; },
    };
}

test('skill schema rejects missing required args', () => {
    const errs = validateSchema(SKILLS.goto.schema, { x: 1, y: 2 });
    assert.ok(errs.some(e => e.includes('z')));
    assert.deepEqual(validateSchema(SKILLS.goto.schema, { x: 1, y: 2, z: 3 }), []);
});

test('task runner executes a plan and verifies the world', async () => {
    const body = makeBody();
    const bus = new BodyBus(body);
    const planner = makePlanner([
        { done: false, steps: [{ skill: 'eat', args: {}, expect: '吃饱' }] },
        { done: true, steps: [], summary: '吃好了' },
    ]);
    const memory = makeMemory();
    let doneText = '';
    const runner = new TaskRunner({
        body, bus, planner, memory,
        stateDir: `${process.env.TEMP || '/tmp'}/mc-v7-test-${Date.now()}`,
        log: () => {},
        onNotify: async (t) => { doneText = t; },
    });
    await runner.start('吃点东西', 'test');
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && memory.mem.goal !== null) await new Promise(r => setTimeout(r, 20));
    assert.equal(memory.mem.goal, null, 'completed task must clear the active goal');
    assert.equal(doneText, '吃好了');
    assert.ok(body.calls.some(c => c.name === 'eat_food'));
});

test('failed verification triggers a repair plan', async () => {
    const body = makeBody();
    const bus = new BodyBus(body);
    const planner = makePlanner([
        { done: false, steps: [{ skill: 'collect', args: { block_name: 'cobblestone', count: 1 }, expect: '挖石头' }] },
        { done: false, steps: [{ skill: 'eat', args: {}, expect: '先恢复' }] },
        { done: true, steps: [], summary: '修好了' },
    ]);
    const memory = makeMemory();
    let notes = [];
    const runner = new TaskRunner({
        body, bus, planner, memory,
        stateDir: `${process.env.TEMP || '/tmp'}/mc-v7-test-${Date.now()}`,
        log: () => {},
        onNotify: async (t) => notes.push(t),
    });
    await runner.start('挖一块石头', 'test');
    const deadline = Date.now() + 6000;
    while (Date.now() < deadline && memory.mem.goal !== null) await new Promise(r => setTimeout(r, 20));
    assert.equal(memory.mem.goal, null);
    assert.ok(planner.calls.some(c => c.mode === 'repair'), 'planner must be asked to repair');
    assert.ok(body.calls.some(c => c.name === 'eat_food'));
});

test('read-only successes do not hide three plans with no real progress', async () => {
    const body = makeBody();
    const bus = new BodyBus(body);
    // Every plan starts with a successful goto/scan and then fails its real
    // action (collect's body reply does not change the inventory). Before the
    // fix, the goto reset both progress counters and the task looped forever.
    const plan = (x) => ({
        done: false,
        steps: [
            { skill: 'goto', args: { x, y: 64, z: 0 }, expect: '走过去' },
            { skill: 'scan', args: { radius: 8 }, expect: '看一下' },
            { skill: 'collect', args: { block_name: 'cobblestone', count: 1 }, expect: '挖石头' },
        ],
    });
    const planner = makePlanner([plan(1), plan(2), plan(3), plan(4)]);
    const memory = makeMemory();
    const ends = [];
    const runner = new TaskRunner({
        body, bus, planner, memory,
        stateDir: `${process.env.TEMP || '/tmp'}/mc-v7-test-loop-${Date.now()}`,
        log: () => {},
        onTaskEnd: (info) => ends.push(info),
    });
    await runner.start('挖一块石头', 'test');
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline && memory.mem.goal !== null) await new Promise(r => setTimeout(r, 20));
    assert.equal(memory.mem.goal, null);
    assert.equal(ends.at(-1)?.status, 'failed');
    assert.match(ends.at(-1)?.reason || '', /连续 3 轮计划没有成功步骤/);
    assert.equal(planner.calls.length, 3, 'must fail after three no-progress plans');
});

test('safety priority preempts a running task call', async () => {
    let aborted = false;
    const body = {
        async call(name, args, { signal } = {}) {
            if (name === 'collect_blocks') {
                return new Promise((resolve, reject) => {
                    const t = setTimeout(() => resolve({ text: 'done' }), 300);
                    signal?.addEventListener('abort', () => {
                        clearTimeout(t);
                        aborted = true;
                        reject(new Error('aborted'));
                    }, { once: true });
                });
            }
            return { text: 'ok' };
        },
        async preempt() {},
    };
    const bus = new BodyBus(body, { log: () => {} });
    const low = bus.run('collect_blocks', {}, { priority: 50, timeoutMs: 1000 }).catch(e => e);
    await new Promise(r => setTimeout(r, 20));
    const high = bus.run('eat_food', {}, { priority: 100, timeoutMs: 1000 });
    const [lowRes, highRes] = await Promise.all([low, high]);
    assert.ok(lowRes instanceof Error, 'low priority call must be aborted');
    assert.equal(highRes.text, 'ok');
    assert.equal(aborted, true);
});


test('checkpoint resumes from the saved cursor', async () => {
    const tmp = `${process.env.TEMP || '/tmp'}/mc-v7-resume-${Date.now()}`;
    fs.mkdirSync(tmp, { recursive: true });
    fs.writeFileSync(`${tmp}/task.json`, JSON.stringify({
        id: 'task_resume', goal: '继续走到目标', owner: 'test', status: 'running',
        plan: [
            { skill: 'eat', args: {}, expect: '先吃', status: 'pending' },
            { skill: 'goto', args: { x: 5, y: 64, z: 0 }, expect: '到达', status: 'pending' },
        ],
        cursor: 1, history: [{ skill: 'eat', args: {}, ok: true, reason: 'already done' }],
        steps: 1, plannerCalls: 1, repairs: 0,
    }), 'utf8');
    const body = makeBody();
    const bus = new BodyBus(body);
    const planner = makePlanner([{ done: true, steps: [], summary: '恢复完成' }]);
    const memory = makeMemory();
    let done = false;
    const runner = new TaskRunner({ body, bus, planner, memory, stateDir: tmp, log: () => {}, onNotify: async () => { done = true; } });
    assert.equal(runner.load()?.cursor, 1);
    runner.run();
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline && !done) await new Promise(r => setTimeout(r, 20));
    assert.equal(done, true);
    assert.ok(body.calls.some(c => c.name === 'go_to_position'), 'must resume the saved step');
    assert.ok(!body.calls.some(c => c.name === 'eat_food'), 'must not re-run the completed step');
    fs.rmSync(tmp, { recursive: true, force: true });
});


test('replacing a task cannot pollute the new task cursor', async () => {
    const body = makeBody();
    body.preempt = async () => {};
    const originalGoto = body.call.bind(body);
    body.call = async (name, args, opts) => {
        if (name === 'go_to_position') await new Promise(r => setTimeout(r, 150));
        return originalGoto(name, args, opts);
    };
    const bus = new BodyBus(body, { log: () => {} });
    const planner = {
        async next(ctx) {
            if (ctx.goal === 'A') return { done: false, steps: [{ skill: 'goto', args: { x: 1, y: 64, z: 1 }, expect: 'A' }] };
            return { done: true, steps: [], summary: 'B done' };
        },
    };
    const memory = makeMemory();
    let bDone = '';
    const runner = new TaskRunner({ body, bus, planner, memory, stateDir: `${process.env.TEMP || '/tmp'}/mc-v7-replace-${Date.now()}`, log: () => {}, onNotify: async t => { if (t === 'B done') bDone = t; } });
    await runner.start('A', 'test');
    await new Promise(r => setTimeout(r, 40));
    await runner.start('B', 'test');
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && !bDone) await new Promise(r => setTimeout(r, 20));
    assert.equal(bDone, 'B done', 'the replacement task must finish cleanly');
});

test('pickup with nothing nearby is not a failure', () => {
    const nothing = SKILLS.pickup.verify({}, {}, { radius: 8 }, { text: '附近 16 格内没有掉落物。' });
    assert.equal(nothing.ok, true, JSON.stringify(nothing));
    const broken = SKILLS.pickup.verify({}, {}, { radius: 8 }, { text: '工具执行异常：timeout' });
    assert.equal(broken.ok, false, JSON.stringify(broken));
});

test('place is satisfied when the target already holds the block', () => {
    const state = makeState({ inventory: { white_bed: 0 } });
    const res = SKILLS.place.verify(state, state, { x: 1, y: 64, z: 1, block_name: 'white_bed' },
        { text: '目标位置 (1,64,1) 已有方块 white_bed，跳过放置。' });
    assert.equal(res.ok, true, JSON.stringify(res));
});

test('collect walks over drops after mining', async () => {
    const calls = [];
    const ctx = {
        bus: {
            async run(name, args) {
                calls.push({ name, args });
                return { text: name === 'collect_blocks' ? '已采集 3 个 iron_ore（剩余背包空位 18）。' : '已前往捡取 1 处附近掉落物。' };
            },
        },
        body: { async getState() { return makeState(); } },
    };
    const out = await SKILLS.collect.run(ctx, { block_name: 'iron_ore', count: 3 }, {});
    assert.match(out.text, /已采集 3/);
    assert.ok(calls.some(c => c.name === 'pickup_nearby_items'), JSON.stringify(calls));
});

test('long goto walks in waypoint hops instead of one 260-block goal', async () => {
    let p = { x: 0, y: 64, z: 0 };
    const tooFar = [];
    const ctx = {
        body: { async getState() { return makeState({ position: { ...p } }); } },
        bus: {
            async run(name, args) {
                const dh = Math.hypot(args.x - p.x, args.z - p.z);
                if (dh > 25) tooFar.push(dh);
                const dx = args.x - p.x, dz = args.z - p.z;
                const d = Math.hypot(dx, dz) || 1;
                const step = Math.min(5, d);
                p = { x: p.x + (dx / d) * step, y: args.y, z: p.z + (dz / d) * step };
                return { text: '已到达' };
            },
        },
    };
    const out = await SKILLS.goto.run(ctx, { x: 100, y: 64, z: 0, range: 2 }, {});
    assert.deepEqual(tooFar, [], `each leg must stay <=24 blocks, got ${tooFar.join(',')}`);
    assert.match(out.text, /已到达/);
});

test('long productive task has no planner-call ceiling', async () => {
    const body = makeBody();
    const bus = new BodyBus(body);
    const plans = Array.from({ length: 50 }, (_, i) => ({
        done: false,
        steps: [{ skill: 'say', args: { message: `progress-${i}` }, expect: '说一句' }],
    }));
    plans.push({ done: true, steps: [], summary: '长任务完成' });
    const planner = makePlanner(plans);
    const memory = makeMemory();
    let doneText = '';
    const runner = new TaskRunner({
        body, bus, planner, memory,
        stateDir: `${process.env.TEMP || '/tmp'}/mc-v7-long-${Date.now()}`,
        log: () => {},
        onNotify: async (t) => { doneText = t; },
    });
    await runner.start('连续做 50 段小任务', 'test');
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline && memory.mem.goal !== null) await new Promise(r => setTimeout(r, 20));
    assert.equal(memory.mem.goal, null, 'productive long task should complete');
    assert.equal(doneText, '长任务完成');
    assert.ok(planner.calls.length >= 51, `planner calls=${planner.calls.length}`);
});
