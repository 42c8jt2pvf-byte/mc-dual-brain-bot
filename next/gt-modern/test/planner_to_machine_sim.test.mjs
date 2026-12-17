import test from 'node:test';
import assert from 'node:assert/strict';
import { createSimulator } from '../body/simulator.mjs';
import { BodyClient } from '../body/client.mjs';
import { BodyAdapter } from '../body/adapter.mjs';
import { GTOrchestrator } from '../brain/gt_orchestrator.mjs';
import { createMachineSim } from './fixtures/machine-sim.mjs';

const POS = { x: 1, y: 64, z: 0 };
const TOKEN = 'planner-writer-token';

function item(id, count) { return { id, count, nbtHash: null }; }

function fakePack(sim, recipe) {
    const processor = createMachineSim(sim, { position: POS, recipe });
    return {
        async players(name) {
            const s = sim.getState();
            return { schemaVersion: 'gtm.v1', fingerprint: 'sha256:sim', name, op: false, permissionLevel: 0, gameMode: 'survival', position: s.body.position, inventory: s.inventory };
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

test('planner → gt_craft → machine → Pack evidence, no hand-written steps', async (t) => {
    const recipe = {
        schemaVersion: 'gtm.v1', id: 'gtceu:macerator/raw_copper', type: 'gtceu:macerator',
        machine: 'gtceu:lv_macerator', tier: 'LV', euPerTick: 2, durationTicks: 200,
        inputs: [{ item: 'gtceu:raw_copper', count: 1 }],
        outputs: [{ item: 'gtceu:crushed_copper_ore', count: 2 }],
        fluidInputs: [], fluidOutputs: [], fingerprint: 'sha256:sim',
    };
    const sim = await createSimulator({
        token: TOKEN,
        initialState: {
            username: 'DaFeiYu',
            position: { x: 0, y: 64, z: 0 },
            blocks: [{ position: POS, id: 'gtceu:lv_macerator' }],
            containers: {
                '1,64,0': {
                    type: 'gtceu:lv_macerator', title: 'LV Macerator',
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
    const pack = fakePack(sim, recipe);
    const q = new GTOrchestrator({ body, pack });
    const enq = q.enqueueGoal('gtceu:crushed_copper_ore', {
        count: 1,
        recipes: [recipe],
        inventory: { 'gtceu:raw_copper': 4 },
        machines: ['gtceu:lv_macerator'],
        machinePositions: { 'gtceu:lv_macerator': POS },
    });
    assert.equal(enq.ok, true, enq.reason);
    assert.equal(enq.mission.steps.length, 1);
    assert.equal(enq.mission.steps[0].skill, 'gt_craft');
    assert.deepEqual(enq.mission.steps[0].args.position, POS);

    const out = await q.runOnce();
    assert.equal(out.ok, true, out.reason);
    assert.equal(q.queue.getActive(), null);
    const after = sim.getState();
    const crushed = after.inventory.slots.find((s) => s.item?.id === 'gtceu:crushed_copper_ore');
    assert.ok(crushed?.item.count >= 2);
    assert.ok(out.checks.some((c) => c.source === 'pack' && c.ok));
});

test('planner machine batch runs two real count=1 crafts on the same machine', async (t) => {
    const recipe = {
        schemaVersion: 'gtm.v1', id: 'gtceu:macerator/raw_copper', type: 'gtceu:macerator',
        machine: 'gtceu:lv_macerator', tier: 'LV', euPerTick: 2, durationTicks: 200,
        inputs: [{ item: 'gtceu:raw_copper', count: 1 }],
        outputs: [{ item: 'gtceu:crushed_copper_ore', count: 2 }],
        fluidInputs: [], fluidOutputs: [], fingerprint: 'sha256:sim',
    };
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
    const pack = fakePack(sim, recipe);
    const q = new GTOrchestrator({ body, pack });
    const enq = q.enqueueGoal('gtceu:crushed_copper_ore', {
        count: 4,
        recipes: [recipe],
        inventory: { 'gtceu:raw_copper': 2 },
        machines: ['gtceu:lv_macerator'],
        machinePositions: { 'gtceu:lv_macerator': POS },
    });
    assert.equal(enq.ok, true, enq.reason);
    assert.equal(enq.mission.steps.length, 2, 'four output at two per craft means two count=1 steps');
    assert.deepEqual(enq.mission.steps.map((s) => s.args.count), [1, 1]);

    const first = await q.runOnce();
    assert.equal(first.ok, true, first.reason);
    const second = await q.runOnce();
    assert.equal(second.ok, true, second.reason);
    assert.equal(q.queue.getActive(), null);

    const after = sim.getState();
    const crushed = after.inventory.slots
        .filter((s) => s.item?.id === 'gtceu:crushed_copper_ore')
        .reduce((sum, s) => sum + s.item.count, 0);
    assert.equal(crushed, 4, 'both crafts must really land');
});
