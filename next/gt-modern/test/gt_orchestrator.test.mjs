import test from 'node:test';
import assert from 'node:assert/strict';
import { GTOrchestrator, MISSION_PRIORITY } from '../brain/gt_orchestrator.mjs';

function mkState(over = {}) {
    return {
        schemaVersion: 'gtm.v1', fingerprint: 'sha256:test',
        body: {
            username: 'DaFeiYu', connected: true, op: false, permissionLevel: 0,
            dimension: 'minecraft:overworld', position: { x: 0, y: 64, z: 0 },
            health: 20, food: 20, gameMode: 'survival',
        },
        inventory: { selectedSlot: 0, slots: [{ slot: 0, empty: false, item: { id: 'minecraft:bread', count: 2, nbtHash: null } }] },
        container: null,
        nearby: { blocks: [], entities: [] },
        machines: [],
        events: [],
        ...over,
    };
}

function mkBody({ state = mkState(), onAct = () => {} } = {}) {
    const jobs = new Map();
    return {
        state: async () => state,
        async act(action) {
            const job = { schemaVersion: 'gtm.v1', id: action.id, kind: action.kind, status: 'done', evidence: { checks: [{ name: 'job_ok', ok: true, source: 'body' }] } };
            jobs.set(action.id, job);
            onAct(action, state);
            return { ok: true, job };
        },
        async job(id) { return jobs.get(id) || { status: 'unknown' }; },
    };
}

function mkPack({ blocks = {}, player = null, machine = null, world = null } = {}) {
    return {
        blocks,
        async player(name) {
            const base = player || { name, op: false, permissionLevel: 0, gameMode: 'survival', position: { x: 0, y: 64, z: 0 }, inventory: { selectedSlot: 0, slots: [] } };
            return JSON.parse(JSON.stringify({ ...base, name }));
        },
        async block(q) { const p = q?.position || q; return blocks[`${p.x},${p.y},${p.z}`] || { id: 'minecraft:air', position: p, state: {}, source: 'server' }; },
        async machine(q) { const p = q?.position || q; return machine && { ...machine, position: p }; },
        async world() { return JSON.parse(JSON.stringify(world || { timeOfDay: 6000, weather: 'clear', source: 'server' })); },
        async recipe(id) { return { schemaVersion: 'gtm.v1', id, type: 'minecraft:crafting', machine: 'minecraft:crafting_table', tier: 'LV', euPerTick: 0, durationTicks: 1, inputs: [{ item: 'minecraft:oak_planks', count: 1 }], outputs: [{ item: 'minecraft:crafting_table', count: 1 }], fluidInputs: [], fluidOutputs: [], fingerprint: 'sha256:test' }; },
    };
}

test('chat step completes with body-only acceptance', async () => {
    const q = new GTOrchestrator({ body: mkBody(), pack: mkPack() });
    const enq = q.enqueueGoal('打个招呼', { steps: [{ action: 'chat', args: { text: '来了' }, expect: '公屏回复' }] });
    assert.equal(enq.ok, true);
    const out = await q.runOnce();
    assert.equal(out.ok, true, out.reason);
    assert.equal(q.queue.getActive(), null);
});

test('mine requires Pack to confirm the block became air', async () => {
    const pack = mkPack({ blocks: { '1,64,2': { id: 'minecraft:stone', position: { x: 1, y: 64, z: 2 }, state: {}, source: 'server' } } });
    const body = mkBody({ onAct: (a) => { if (a.kind === 'mine') pack.blocks['1,64,2'] = { id: 'minecraft:air', position: { x: 1, y: 64, z: 2 }, state: {}, source: 'server' }; } });
    const q = new GTOrchestrator({ body, pack });
    q.enqueueGoal('挖一块石头', { steps: [{ action: 'mine', args: { position: { x: 1, y: 64, z: 2 } }, expect: '石头变空气' }] });
    const out = await q.runOnce();
    assert.equal(out.ok, true, out.reason);
    assert.ok(out.checks.some((c) => c.name === 'pack_block_air' && c.ok));
});

test('mine fails when Pack still sees a non-air block', async () => {
    const pack = mkPack({ blocks: { '1,64,2': { id: 'minecraft:stone', position: { x: 1, y: 64, z: 2 }, state: {}, source: 'server' } } });
    const q = new GTOrchestrator({ body: mkBody(), pack });
    q.enqueueGoal('挖一块石头', { steps: [{ action: 'mine', args: { position: { x: 1, y: 64, z: 2 } }, expect: '石头变空气' }] });
    const out = await q.runOnce();
    assert.equal(out.ok, false);
    assert.ok(out.checks.some((c) => c.name === 'pack_block_air' && !c.ok));
});

test('world action without Pack fails closed', async () => {
    const q = new GTOrchestrator({ body: mkBody(), pack: null });
    q.enqueueGoal('挖一块石头', { steps: [{ action: 'mine', args: { position: { x: 1, y: 64, z: 2 } }, expect: '石头变空气' }] });
    const out = await q.runOnce();
    assert.equal(out.ok, false);
    assert.ok(out.checks.some((c) => c.name === 'pack_available' && !c.ok));
});

test('craft action is accepted only when Pack sees input consumed and output added', async () => {
    const player = {
        name: 'DaFeiYu', op: false, permissionLevel: 0, gameMode: 'survival',
        position: { x: 0, y: 64, z: 0 },
        inventory: { selectedSlot: 0, slots: [{ slot: 0, empty: false, item: { id: 'minecraft:oak_planks', count: 1, nbtHash: null } }] },
    };
    const body = mkBody({
        onAct: (action) => {
            if (action.kind !== 'craft') return;
            player.inventory.slots = [{ slot: 0, empty: false, item: { id: 'minecraft:crafting_table', count: 1, nbtHash: null } }];
        },
    });
    const q = new GTOrchestrator({ body, pack: mkPack({ player }) });
    q.enqueueGoal('做工作台', { steps: [{ action: 'craft', args: { recipeId: 'minecraft:crafting_table', count: 1 }, expect: '工作台进背包' }] });
    const out = await q.runOnce();
    assert.equal(out.ok, true, out.reason);
    assert.ok(out.checks.some((c) => c.name === 'craft_out_minecraft:crafting_table_inventory' && c.ok));
    assert.ok(out.checks.some((c) => c.name === 'craft_in_minecraft:oak_planks_inventory' && c.ok));
});

test('concurrent runOnce is refused instead of executing the same step twice', async () => {
    let acts = 0;
    const slow = {
        async state() { return mkState(); },
        async act(action) {
            acts++;
            await new Promise((r) => setTimeout(r, 30));
            return { ok: true, job: { schemaVersion: 'gtm.v1', id: action.id, kind: action.kind, status: 'done', evidence: { checks: [{ name: 'ok', ok: true, source: 'body' }] } } };
        },
        async job(id) { return { status: 'done', id, evidence: { checks: [{ name: 'ok', ok: true, source: 'body' }] } }; },
    };
    const q = new GTOrchestrator({ body: slow, pack: mkPack() });
    q.enqueueGoal('并发测试', { steps: [{ action: 'chat', args: { text: '一' } }] });
    const [a, b] = await Promise.all([q.runOnce(), q.runOnce()]);
    assert.equal(acts, 1, 'only one physical action may be submitted');
    assert.equal([a.ok, b.ok].filter(Boolean).length, 1);
    assert.ok([a.code, b.code].includes('busy'));
});

test('a paused/preempted step is not counted as completed', async () => {
    const slow = {
        async state() { return mkState(); },
        async act(action) {
            await new Promise((r) => setTimeout(r, 30));
            return { ok: true, job: { schemaVersion: 'gtm.v1', id: action.id, kind: action.kind, status: 'done', evidence: { checks: [{ name: 'ok', ok: true, source: 'body' }] } } };
        },
        async job(id) { return { status: 'done', id, evidence: { checks: [{ name: 'ok', ok: true, source: 'body' }] } }; },
    };
    const q = new GTOrchestrator({ body: slow, pack: mkPack() });
    const enq = q.enqueueGoal('暂停测试', { steps: [{ action: 'chat', args: { text: '一' } }, { action: 'chat', args: { text: '二' } }] });
    const running = q.runOnce();
    await new Promise((r) => setTimeout(r, 5));
    q.queue.pause(enq.mission.id, 'test pause');
    const out = await running;
    assert.equal(out.ok, false);
    assert.equal(out.code, 'stale_generation');
    const mission = q.queue.get(enq.mission.id);
    assert.equal(mission.status, 'paused');
    assert.equal(mission.cursor, 0, 'the in-flight step must not advance the paused mission');
});

test('a no-op body cannot pass any authoritative world action', async () => {
    const player = {
        name: 'DaFeiYu', op: false, permissionLevel: 0, gameMode: 'survival',
        position: { x: 0, y: 64, z: 0 },
        inventory: { selectedSlot: 0, slots: [{ slot: 0, empty: false, item: { id: 'minecraft:oak_planks', count: 1, nbtHash: null } }] },
    };
    const machine = {
        schemaVersion: 'gtm.v1', fingerprint: 'sha256:test', id: 'gtceu:lv_macerator',
        dimension: 'minecraft:overworld', position: { x: 1, y: 64, z: 2 }, tier: 'LV',
        euStored: 1000, euCapacity: 1000, progress: 0, maxProgress: 200, recipeId: null,
        inputs: [{ slot: 0, empty: true, item: null }], outputs: [{ slot: 1, empty: true, item: null }],
        fluidInputs: [], fluidOutputs: [], source: 'gtceu',
    };
    const pack = mkPack({
        blocks: { '1,64,2': { id: 'minecraft:stone', position: { x: 1, y: 64, z: 2 }, state: {}, source: 'server' } },
        player,
        machine,
        world: { timeOfDay: 6000, weather: 'clear', source: 'server' },
    });
    const cases = [
        ['place', { position: { x: 1, y: 64, z: 2 }, item: 'minecraft:oak_planks' }],
        ['craft', { recipeId: 'minecraft:crafting_table', count: 1 }],
        ['container_click', { slot: 0, session: 'menu-1', clickType: 'quick_move' }],
        ['sleep', { position: { x: 0, y: 64, z: 0 } }],
        ['baritone', { command: 'goto', position: { x: 5, y: 64, z: 5 } }],
        ['attack', { entity_name: 'zombie' }],
        ['use_item', { item: 'minecraft:bread' }],
        ['equip', { item: 'minecraft:iron_sword' }],
        ['gui_click', { label: 'start' }],
        ['gui_key', { key: 'E' }],
        ['gui_type', { text: '1' }],
        ['goto_player', { name: 'DaFeiYu' }],
    ];
    for (const [action, args] of cases) {
        const q = new GTOrchestrator({ body: mkBody(), pack });
        q.enqueueGoal(`noop ${action}`, { steps: [{ action, args }] });
        const out = await q.runOnce();
        assert.equal(out.ok, false, `${action} must not pass with a no-op body; checks=${JSON.stringify(out.checks)}`);
    }
});

test('planner failure is reported before enqueue', () => {
    const q = new GTOrchestrator({ body: mkBody(), pack: mkPack() });
    const out = q.enqueueGoal('不存在的东西', { recipes: [], inventory: {} });
    assert.equal(out.ok, false);
    assert.equal(out.code, 'plan_failed');
});

test('priority is carried into the queue', () => {
    const q = new GTOrchestrator({ body: mkBody(), pack: mkPack() });
    const out = q.enqueueGoal('自主任务', { steps: [{ action: 'chat', args: { text: '干活' } }], priority: MISSION_PRIORITY.AUTONOMOUS });
    assert.equal(out.ok, true);
    assert.equal(out.mission.priority, MISSION_PRIORITY.AUTONOMOUS);
});

test('vanilla gt_craft cannot pass on the body inventory claim alone', async () => {
    const state = mkState({
        inventory: { selectedSlot: 0, slots: [{ slot: 0, empty: false, item: { id: 'minecraft:oak_planks', count: 4, nbtHash: null } }] },
    });
    const body = mkBody({
        state,
        onAct: (action, s) => {
            if (action.kind !== 'craft') return;
            s.inventory.slots = [{ slot: 0, empty: false, item: { id: 'minecraft:crafting_table', count: 1, nbtHash: null } }];
        },
    });
    // Pack player inventory stays empty: the body's claimed output is a lie.
    const pack = mkPack();
    const q = new GTOrchestrator({ body, pack });
    q.enqueueGoal('做工作台', { steps: [{ skill: 'gt_craft', args: { recipeId: 'minecraft:crafting_table', count: 1 } }] });
    const out = await q.runOnce();
    assert.equal(out.ok, false, 'body-only inventory evidence must not pass');
    assert.ok(out.checks.some((c) => c.name.startsWith('craft_pack_out_') && c.ok === false), JSON.stringify(out.checks));
    assert.ok(!out.reason.includes('已提交合成'), `failure must not echo the skill success sentence: ${out.reason}`);
});

test('machine gt_craft must also satisfy Pack player inventory deltas', async () => {
    const recipe = {
        id: 'gtceu:macerator/raw_copper', machine: 'gtceu:lv_macerator',
        inputs: [{ item: 'gtceu:raw_copper', count: 1 }],
        outputs: [{ item: 'gtceu:crushed_copper_ore', count: 2 }],
    };
    const fakeSkill = {
        name: 'gt_craft',
        precheck: () => null,
        run: async () => ({ ok: true, path: 'machine', recipe, jobIds: ['job_1'], reason: '机器说完成了' }),
        verify: () => ({ ok: true, checks: [{ name: 'machine_authority', ok: true, source: 'pack', detail: 'fake' }] }),
    };
    // The Pack player inventory never moves; only the body claims success.
    const pack = mkPack({ player: { name: 'DaFeiYu', inventory: { selectedSlot: 0, slots: [] } } });
    const q = new GTOrchestrator({ body: mkBody(), pack, skills: { gt_craft: fakeSkill } });
    q.enqueueGoal('机器合成', { steps: [{ skill: 'gt_craft', args: { recipeId: recipe.id, count: 1, position: { x: 1, y: 64, z: 2 } } }] });
    const out = await q.runOnce();
    assert.equal(out.ok, false);
    assert.ok(out.checks.some((c) => c.name === 'craft_pack_out_gtceu:crushed_copper_ore_inventory' && c.ok === false), JSON.stringify(out.checks));
    assert.ok(out.checks.some((c) => c.name === 'craft_pack_in_gtceu:raw_copper_inventory' && c.ok === false), JSON.stringify(out.checks));
});

test('a skill failure keeps its own precise reason', async () => {
    const fakeSkill = {
        name: 'gt_craft',
        precheck: () => null,
        run: async () => ({ ok: false, reason: '机器仍在加工（progress 100/200），M1 拒绝开工' }),
        verify: () => ({ ok: false, checks: [{ name: 'machine_authority', ok: false, source: 'pack', detail: '没有机器回读' }] }),
    };
    const q = new GTOrchestrator({ body: mkBody(), pack: mkPack(), skills: { gt_craft: fakeSkill } });
    q.enqueueGoal('机器合成', { steps: [{ skill: 'gt_craft', args: { recipeId: 'gtceu:macerator/raw_copper', count: 1, position: { x: 1, y: 64, z: 2 } } }] });
    const out = await q.runOnce();
    assert.equal(out.ok, false);
    assert.match(out.reason, /机器仍在加工/);
});

test('planner machine batches are split into count=1 mission steps', () => {
    const q = new GTOrchestrator({ body: mkBody(), pack: mkPack() });
    const steps = q.stepsFromPlan({
        steps: [{ kind: 'craft', recipeId: 'gtceu:macerator/raw_copper', machine: 'gtceu:lv_macerator', count: 4, inputs: [], outputs: [] }],
    }, { 'gtceu:lv_macerator': { x: 1, y: 64, z: 2 } });
    assert.equal(steps.length, 4, 'every priced craft must become a real step');
    for (const [index, step] of steps.entries()) {
        assert.equal(step.args.count, 1);
        assert.deepEqual(step.args.position, { x: 1, y: 64, z: 2 });
        assert.match(step.expect, new RegExp(`第 ${index + 1}/4 次`));
    }
});

test('vanilla batches above 64 are chunked for the body craft limit', () => {
    const q = new GTOrchestrator({ body: mkBody(), pack: mkPack() });
    const steps = q.stepsFromPlan({
        steps: [{ kind: 'craft', recipeId: 'minecraft:stick', machine: 'minecraft:crafting_table', count: 100, inputs: [], outputs: [] }],
    });
    assert.deepEqual(steps.map((s) => s.args.count), [64, 36]);
    assert.match(steps[0].expect, /第 1\/2 次/);
    assert.match(steps[1].expect, /第 2\/2 次/);
});

test('an oversized machine batch is rejected instead of allocating a huge step list', () => {
    const q = new GTOrchestrator({ body: mkBody(), pack: mkPack() });
    const steps = q.stepsFromPlan({
        steps: [{ kind: 'craft', recipeId: 'gtceu:macerator/raw_copper', machine: 'gtceu:lv_macerator', count: 1000, inputs: [], outputs: [] }],
    }, { 'gtceu:lv_macerator': { x: 1, y: 64, z: 2 } });
    assert.equal(steps.length, 1);
    assert.equal(steps[0].oversized, true);
    const out = q.enqueueGoal('超大目标', { steps });
    assert.equal(out.ok, false);
    assert.equal(out.code, 'plan_failed');
    assert.match(out.reason, /上限/);

    const vanilla = q.stepsFromPlan({
        steps: [{ kind: 'craft', recipeId: 'minecraft:stick', machine: 'minecraft:crafting_table', count: 64 * 513, inputs: [], outputs: [] }],
    });
    assert.equal(vanilla.length, 1);
    assert.equal(vanilla[0].oversized, true);
});

test('sleep needs a Pack night -> morning transition', async () => {
    const world = { timeOfDay: 18000, weather: 'clear', source: 'server' };
    const body = mkBody({ onAct: (action) => { if (action.kind === 'sleep') world.timeOfDay = 0; } });
    const pack = mkPack({ world });
    const q = new GTOrchestrator({ body, pack });
    q.enqueueGoal('睡觉', { steps: [{ action: 'sleep', args: { position: { x: 0, y: 64, z: 0 } } }] });
    const out = await q.runOnce();
    assert.equal(out.ok, true, out.reason);
    assert.ok(out.checks.some((c) => c.name === 'pack_sleep_time' && c.ok), JSON.stringify(out.checks));
});

test('sleep fails when the world clock merely ticks instead of skipping to morning', async () => {
    const world = { timeOfDay: 18000, weather: 'clear', source: 'server' };
    const body = mkBody({ onAct: (action) => { if (action.kind === 'sleep') world.timeOfDay = 18005; } });
    const q = new GTOrchestrator({ body, pack: mkPack({ world }) });
    q.enqueueGoal('假装睡觉', { steps: [{ action: 'sleep', args: { position: { x: 0, y: 64, z: 0 } } }] });
    const out = await q.runOnce();
    assert.equal(out.ok, false);
    assert.ok(out.checks.some((c) => c.name === 'pack_sleep_time' && c.ok === false), JSON.stringify(out.checks));
});

test('a body without job() cannot pass a world action', async () => {
    const body = mkBody();
    delete body.job;
    const q = new GTOrchestrator({ body, pack: mkPack() });
    q.enqueueGoal('喊话', { steps: [{ action: 'chat', args: { text: '在吗' } }] });
    const out = await q.runOnce();
    assert.equal(out.ok, false);
    assert.ok(out.checks.some((c) => c.name === 'job_done' && c.ok === false));
});
