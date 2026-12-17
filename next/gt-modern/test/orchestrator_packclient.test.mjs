import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createSimulator } from '../body/simulator.mjs';
import { BodyClient } from '../body/client.mjs';
import { BodyAdapter } from '../body/adapter.mjs';
import { PackClient } from '../pack/client.mjs';
import { GTOrchestrator } from '../brain/gt_orchestrator.mjs';

const TOKEN = 'writer-token';
const PACK_FP = 'sha256:pack-sim';

function packServer(blocks) {
    const server = http.createServer(async (req, res) => {
        const url = new URL(req.url, 'http://127.0.0.1');
        const send = (body) => {
            res.statusCode = 200;
            res.setHeader('content-type', 'application/json');
            res.end(JSON.stringify({ schemaVersion: 'gtm.v1', fingerprint: PACK_FP, ...body }));
        };
        if (url.pathname === '/health') return send({ ok: true });
        if (url.pathname === '/pack') return send({ minecraft: '1.20.1', forge: '47.4.29', gtModern: '7.5.3', mods: [] });
        if (url.pathname === '/players') {
            return send({
                name: url.searchParams.get('name') || 'DaFeiYu',
                op: false, permissionLevel: 0, gameMode: 'survival',
                position: { x: 0, y: 64, z: 0 }, inventory: { selectedSlot: 0, slots: [] },
            });
        }
        if (url.pathname === '/block') {
            const p = { x: Number(url.searchParams.get('x')), y: Number(url.searchParams.get('y')), z: Number(url.searchParams.get('z')) };
            const id = blocks[`${p.x},${p.y},${p.z}`] || 'minecraft:air';
            return send({ dimension: url.searchParams.get('dimension'), position: p, id, state: {}, source: 'server' });
        }
        if (url.pathname === '/world') return send({ dimension: url.searchParams.get('dimension'), timeOfDay: 6000, weather: 'clear', source: 'server' });
        res.statusCode = 404;
        res.end(JSON.stringify({ error: 'not_found' }));
    });
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

test('orchestrator + real PackClient: mine is accepted only with Pack block evidence', async (t) => {
    const blocks = { '1,64,0': 'minecraft:stone' };
    const server = await packServer(blocks);
    t.after(() => new Promise((resolve) => server.close(resolve)));
    const sim = await createSimulator({
        token: TOKEN,
        initialState: {
            username: 'DaFeiYu',
            position: { x: 0, y: 64, z: 0 },
            blocks: [{ position: { x: 1, y: 64, z: 0 }, id: 'minecraft:stone' }],
            inventory: [{ slot: 0, item: { id: 'minecraft:iron_pickaxe', count: 1, nbtHash: null } }],
        },
    });
    t.after(() => sim.close());
    const body = new BodyAdapter(new BodyClient({ url: sim.url, token: TOKEN }));
    const pack = new PackClient({ url: `http://127.0.0.1:${server.address().port}`, expectedFingerprint: PACK_FP });
    const q = new GTOrchestrator({ body, pack });
    // The body simulator changes its own block, but the Pack server keeps the
    // authoritative map; update it when the body reports a successful mine.
    const originalAct = body.act.bind(body);
    body.act = async (action, options) => {
        const out = await originalAct(action, options);
        if (out.ok && action.kind === 'mine') blocks['1,64,0'] = 'minecraft:air';
        return out;
    };
    q.enqueueGoal('挖石头', { steps: [{ action: 'mine', args: { position: { x: 1, y: 64, z: 0 } }, expect: '服务端看到空气' }] });
    const out = await q.runOnce();
    assert.equal(out.ok, true, out.reason);
    assert.ok(out.checks.some((c) => c.name === 'pack_block_air' && c.source === 'pack' && c.ok));
    assert.equal(blocks['1,64,0'], 'minecraft:air');
});
