import test from 'node:test';
import assert from 'node:assert/strict';
import { createSimulator } from '../body/simulator.mjs';
import { BodyClient } from '../body/client.mjs';
import { BodyAdapter } from '../body/adapter.mjs';
import { GTOrchestrator } from '../brain/gt_orchestrator.mjs';

import { createMachineSim } from './fixtures/machine-sim.mjs';

const POS = { x: 1, y: 64, z: 0 };
const TOKEN = 'test-writer-token';
const item = (id, count) => ({ id, count, nbtHash: null });

const RECIPE = {
    schemaVersion: 'gtm.v1',
    id: 'gtceu:macerator/raw_copper',
    type: 'gtceu:macerator',
    machine: 'gtceu:lv_macerator',
    tier: 'LV',
    euPerTick: 2,
    durationTicks: 200,
    inputs: [{ item: 'gtceu:raw_copper', count: 1 }],
    outputs: [{ item: 'gtceu:crushed_copper_ore', count: 2 }],
    fluidInputs: [],
    fluidOutputs: [],
    fingerprint: 'sha256:sim',
};

function fakePack(sim) {
    const recipe = RECIPE;
    const processor = createMachineSim(sim, { position: POS, recipe });
    return {
        async players(name) {
            const s = sim.getState();
            return {
                schemaVersion: 'gtm.v1', fingerprint: 'sha256:sim', name,
                op: false, permissionLevel: 0, gameMode: 'survival',
                position: s.body.position, inventory: s.inventory,
            };
        },
        async block(q) {
            const p = q?.position || q;
            return { schemaVersion: 'gtm.v1', fingerprint: 'sha256:sim', dimension: 'minecraft:overworld', position: p, id: sim.debug.blockAt(p), state: {}, source: 'server' };
        },
        async machine(q) {
            const p = q?.position || q;
            if (p.x !== POS.x || p.y !== POS.y || p.z !== POS.z) return null;
            return processor.machine();
        },
        async world(dimension) {
            const s = sim.getState();
            return { schemaVersion: 'gtm.v1', fingerprint: 'sha256:sim', dimension, timeOfDay: s.world.timeOfDay, weather: s.world.weather, source: 'server' };
        },
        async recipe(id) { return id === recipe.id ? recipe : null; },
    };
}

test('first machine: open → insert → wait → extract with Pack/body evidence', async (t) => {
    const sim = await createSimulator({
        token: TOKEN,
        initialState: {
            username: 'DaFeiYu',
            position: { x: 0, y: 64, z: 0 },
            blocks: [
                { position: POS, id: 'gtceu:lv_macerator' },
            ],
            containers: {
                '1,64,0': {
                    type: 'gtceu:lv_macerator',
                    title: 'LV Macerator',
                    items: [],
                },
            },
            inventory: [
                { slot: 0, item: item('minecraft:iron_pickaxe', 1) },
                { slot: 9, item: item('gtceu:raw_copper', 4) },
            ],
        },
    });
    t.after(() => sim.close());
    const body = new BodyAdapter(new BodyClient({ url: sim.url, token: TOKEN }));
    const pack = fakePack(sim);
    const q = new GTOrchestrator({ body, pack });
    const enq = q.enqueueGoal('跑第一台 LV 磨粉机', {
        steps: [
            { skill: 'gt_open_machine', args: { position: POS }, expect: '打开磨粉机' },
            { skill: 'gt_insert', args: { position: POS, slot: 0, item: 'gtceu:raw_copper', count: 1 }, expect: '放入粗铜' },
            { skill: 'gt_wait', args: { position: POS, timeoutMs: 2000, until: 'progress_complete' }, expect: '等待加工完成' },
            { skill: 'gt_extract', args: { position: POS, slot: 1, count: 2 }, expect: '取出粉碎铜矿' },
        ],
    });
    assert.equal(enq.ok, true, enq.reason);

    const out = await q.runOnce();
    assert.equal(out.ok, true, out.reason);
    const out2 = await q.runOnce();
    assert.equal(out2.ok, true, out2.reason);
    const out3 = await q.runOnce();
    assert.equal(out3.ok, true, out3.reason);
    const out4 = await q.runOnce();
    assert.equal(out4.ok, true, out4.reason);
    assert.equal(q.queue.getActive(), null, 'mission should be done after the last step');

    const after = sim.getState();
    const crushed = after.inventory.slots.find((s) => s.item?.id === 'gtceu:crushed_copper_ore');
    assert.ok(crushed, 'player should have the machine output');
    assert.ok(crushed.item.count >= 2);
    const container = after.container;
    const output = container?.slots?.find((s) => s.slot === 1);
    assert.ok(!output || output.empty, 'machine output slot should be empty after extraction');
    assert.ok(out.checks.some((c) => c.source === 'pack' && c.ok), 'step 1 needs pack evidence');
});

test('pause/resume does not replay an in-flight skill step (stable job ids)', async (t) => {
    const sim = await createSimulator({
        token: TOKEN,
        initialState: {
            username: 'DaFeiYu',
            position: { x: 0, y: 64, z: 0 },
            blocks: [{ position: POS, id: 'gtceu:lv_macerator' }],
            containers: {
                '1,64,0': { type: 'gtceu:lv_macerator', title: 'LV Macerator', items: [] },
            },
            inventory: [
                { slot: 0, item: item('minecraft:iron_pickaxe', 1) },
                { slot: 9, item: item('gtceu:raw_copper', 8) },
            ],
        },
    });
    t.after(() => sim.close());
    const body = new BodyAdapter(new BodyClient({ url: sim.url, token: TOKEN }));
    const pack = fakePack(sim);
    const q = new GTOrchestrator({ body, pack });
    const enq = q.enqueueGoal('暂停恢复不重放', {
        steps: [
            { skill: 'gt_open_machine', args: { position: POS }, expect: '打开磨粉机' },
            { skill: 'gt_insert', args: { position: POS, slot: 0, item: 'gtceu:raw_copper', count: 4 }, expect: '放入 4 个粗铜' },
        ],
    });
    assert.equal(enq.ok, true, enq.reason);
    const missionId = enq.mission.id;

    // Pause while the insert is in flight: the first click has already been
    // accepted. The skill still finishes its remaining clicks, but the queue
    // must reject the result because the mission is no longer running.
    let paused = false;
    const seenClicks = [];
    const originalAct = body.act.bind(body);
    body.act = async (action) => {
        if (action.kind === 'container_click') seenClicks.push({ id: action.id, args: action.args });
        const res = await originalAct(action);
        if (!paused && action.kind === 'container_click' && q.queue.get(missionId)?.cursor === 1) {
            paused = true;
            q.queue.pause(missionId, 'test pause');
        }
        return res;
    };

    const open = await q.runOnce();
    assert.equal(open.ok, true, open.reason);
    const interrupted = await q.runOnce();
    assert.equal(interrupted.ok, false);
    assert.equal(interrupted.code, 'stale_generation', interrupted.reason);
    assert.equal(q.queue.get(missionId).cursor, 1, 'the paused step must not advance');

    const playerCopper = () => sim.getState().inventory.slots.find((s) => s.slot === 9)?.item?.count ?? 0;
    const machineOutput = () => {
        const slot = sim.getState().container?.slots?.find((s) => s.slot === 1);
        return slot && !slot.empty ? slot.item.count : 0;
    };
    assert.equal(playerCopper(), 4, 'the first attempt really consumed 4 of the 8');
    assert.equal(machineOutput(), 2, 'the processor consumed that batch once');
    const firstJobs = sim.debug.jobs().filter((j) => j.kind === 'container_click');
    assert.equal(firstJobs.length, 3, 'partial insert is three physical clicks');
    assert.ok(firstJobs.every((j) => j.status === 'done'));

    q.queue.resume(missionId);
    assert.equal(q.queue.get(missionId).status, 'running');
    const resumed = await q.runOnce();
    assert.equal(resumed.ok, false, `a resumed step cannot claim a no-op retry as success; code=${resumed.code} reason=${resumed.reason}`);
    assert.equal(playerCopper(), 4, 'resume must not consume the remaining 4');
    assert.equal(machineOutput(), 2, 'resume must not process a second batch');

    // The only clicks the body knows are the original three: the retry either
    // hits the idempotency table or is rejected as an id/args conflict. No new
    // physical click may be recorded.
    const finalJobs = sim.debug.jobs().filter((j) => j.kind === 'container_click');
    assert.equal(finalJobs.length, 3, `no new physical click may be issued; got ${JSON.stringify(finalJobs)}`);
    const originalIds = new Set(seenClicks.slice(0, 3).map((c) => c.id));
    const retryIds = seenClicks.slice(3).map((c) => c.id);
    assert.ok(retryIds.length > 0, 'the resumed skill must actually try its first click');
    assert.ok(retryIds.every((id) => originalIds.has(id)), `retry must reuse stable ids, not fresh ones: ${JSON.stringify(retryIds)}`);
});

test('gt_craft verification rejects a machine that claims completion without consuming input or producing the recipe output', async (t) => {
    const sim = await createSimulator({
        token: TOKEN,
        initialState: {
            username: 'DaFeiYu',
            position: { x: 0, y: 64, z: 0 },
            blocks: [{ position: POS, id: 'gtceu:lv_macerator' }],
            containers: {
                '1,64,0': { type: 'gtceu:lv_macerator', title: 'LV Macerator', items: [] },
            },
            inventory: [
                { slot: 0, item: item('minecraft:iron_pickaxe', 1) },
                { slot: 9, item: item('gtceu:raw_copper', 2) },
            ],
        },
    });
    t.after(() => sim.close());
    const body = new BodyAdapter(new BodyClient({ url: sim.url, token: TOKEN }));
    const pack = fakePack(sim);
    // A lying Pack: progress says complete, but the machine input is still
    // there and the declared output slot is empty.
    pack.machine = async (q) => {
        const p = q?.position || q;
        if (p.x !== POS.x || p.y !== POS.y || p.z !== POS.z) return null;
        const slot = (index) => {
            const found = sim.getState().container?.slots?.find((s) => s.slot === index);
            return found
                ? { slot: index, empty: found.empty === true, item: found.item ? { ...found.item } : null }
                : { slot: index, empty: true, item: null };
        };
        return {
            schemaVersion: 'gtm.v1', fingerprint: 'sha256:sim', id: 'gtceu:lv_macerator',
            dimension: 'minecraft:overworld', position: { ...POS }, tier: 'LV',
            euStored: 1000, euCapacity: 1000, progress: 200, maxProgress: 200,
            recipeId: RECIPE.id,
            inputs: [slot(0)], outputs: [{ slot: 1, empty: true, item: null }],
            fluidInputs: [], fluidOutputs: [], source: 'gtceu',
        };
    };

    const q = new GTOrchestrator({ body, pack });
    const enq = q.enqueueGoal('假完成', {
        steps: [{ skill: 'gt_craft', args: { recipeId: RECIPE.id, count: 1, position: POS }, expect: '磨粉' }],
    });
    assert.equal(enq.ok, true, enq.reason);
    const out = await q.runOnce();
    assert.equal(out.ok, false, 'a fake completion must not pass acceptance');
    assert.ok(out.checks.some((c) => c.name === 'machine_input_consumed:gtceu:raw_copper' && c.ok === false),
        JSON.stringify(out.checks));
    assert.ok(out.checks.some((c) => c.name === 'machine_output:gtceu:crushed_copper_ore' && c.ok === false),
        JSON.stringify(out.checks));
    assert.equal(sim.getState().inventory.slots.some((s) => s.item?.id === 'gtceu:crushed_copper_ore'), false,
        'no output may appear from a fake completion');
});
