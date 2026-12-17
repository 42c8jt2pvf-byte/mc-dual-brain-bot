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

function fakePack(sim) {
    const recipe = {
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
