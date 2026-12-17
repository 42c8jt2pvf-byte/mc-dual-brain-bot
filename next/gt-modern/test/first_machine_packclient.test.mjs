import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createSimulator } from '../body/simulator.mjs';
import { BodyClient } from '../body/client.mjs';
import { BodyAdapter } from '../body/adapter.mjs';
import { PackClient } from '../pack/client.mjs';
import { GTOrchestrator } from '../brain/gt_orchestrator.mjs';
import { createMachineSim } from './fixtures/machine-sim.mjs';

const POS = { x: 1, y: 64, z: 0 };
const TOKEN = 'packclient-writer-token';
const FP = 'sha256:sim';

const recipe = {
    schemaVersion: 'gtm.v1', id: 'gtceu:macerator/raw_copper', type: 'gtceu:macerator',
    machine: 'gtceu:lv_macerator', tier: 'LV', euPerTick: 2, durationTicks: 200,
    inputs: [{ item: 'gtceu:raw_copper', count: 1 }],
    outputs: [{ item: 'gtceu:crushed_copper_ore', count: 2 }],
    fluidInputs: [], fluidOutputs: [], fingerprint: FP,
};

function packServer(sim, processor) {
    const server = http.createServer((req, res) => {
        const url = new URL(req.url, 'http://127.0.0.1');
        const send = (extra = {}) => {
            res.statusCode = 200;
            res.setHeader('content-type', 'application/json');
            res.end(JSON.stringify({ schemaVersion: 'gtm.v1', fingerprint: FP, ...extra }));
        };
        if (url.pathname === '/health') return send({ ok: true });
        if (url.pathname === '/pack') return send({ minecraft: '1.20.1', forge: '47.4.29', gtModern: '7.5.3', mods: [] });
        if (url.pathname === '/players') {
            const state = sim.getState();
            return send({ name: state.body.username, op: false, permissionLevel: 0, gameMode: 'survival', position: state.body.position, inventory: state.inventory });
        }
        if (url.pathname === '/machine') return send({ machine: processor.machine() });
        if (url.pathname === '/block') {
            const p = { x: Number(url.searchParams.get('x')), y: Number(url.searchParams.get('y')), z: Number(url.searchParams.get('z')) };
            return send({ dimension: url.searchParams.get('dimension'), position: p, id: sim.debug.blockAt(p), state: {}, source: 'server' });
        }
        if (url.pathname === '/world') {
            const state = sim.getState();
            return send({ dimension: url.searchParams.get('dimension'), timeOfDay: state.world.timeOfDay, weather: state.world.weather, source: 'server' });
        }
        if (url.pathname === '/recipe') return send({ recipe });
        res.statusCode = 404;
        res.end(JSON.stringify({ schemaVersion: 'gtm.v1', fingerprint: FP, error: 'not_found' }));
    });
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

test('first machine through the real PackClient (bare payloads, authority checks)', async (t) => {
    const sim = await createSimulator({
        token: TOKEN,
        initialState: {
            username: 'DaFeiYu',
            position: { x: 0, y: 64, z: 0 },
            blocks: [{ position: POS, id: 'gtceu:lv_macerator' }],
            containers: { '1,64,0': { type: 'gtceu:lv_macerator', title: 'LV Macerator', items: [] } },
            inventory: [
                { slot: 0, item: { id: 'minecraft:iron_pickaxe', count: 1, nbtHash: null } },
                { slot: 9, item: { id: 'gtceu:raw_copper', count: 4, nbtHash: null } },
            ],
        },
    });
    t.after(() => sim.close());
    const processor = createMachineSim(sim, { position: POS, recipe });
    const server = await packServer(sim, processor);
    t.after(() => new Promise((resolve) => server.close(resolve)));

    const body = new BodyAdapter(new BodyClient({ url: sim.url, token: TOKEN }));
    const pack = new PackClient({ url: `http://127.0.0.1:${server.address().port}`, expectedFingerprint: FP });
    const q = new GTOrchestrator({ body, pack });
    q.enqueueGoal('第一台机器（PackClient）', {
        steps: [
            { skill: 'gt_open_machine', args: { position: POS }, expect: '打开磨粉机' },
            { skill: 'gt_insert', args: { position: POS, slot: 0, item: 'gtceu:raw_copper', count: 1 }, expect: '放入 1 个粗铜' },
            { skill: 'gt_wait', args: { position: POS, timeoutMs: 3000, until: 'progress_complete' }, expect: '等待加工' },
            { skill: 'gt_extract', args: { position: POS, slot: 1, count: 2 }, expect: '取出产物' },
        ],
    });
    for (let i = 0; i < 4; i++) {
        const out = await q.runOnce();
        assert.equal(out.ok, true, out.reason);
        assert.ok(out.checks.some((c) => c.source === 'pack' && c.ok), 'each step needs a passing Pack check');
    }
    assert.equal(q.queue.getActive(), null);
    const after = sim.getState();
    const crushed = after.inventory.slots.find((s) => s.item?.id === 'gtceu:crushed_copper_ore');
    assert.ok(crushed?.item.count >= 2);
});
