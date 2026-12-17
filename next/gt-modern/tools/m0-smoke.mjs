// M0 smoke gate: prove the topology before any world action.
// Usage (client host, after `ssh -N -L 38781:127.0.0.1:38781 user@server`):
//   BODY_WRITER_TOKEN=... PACK_FINGERPRINT=sha256:... node tools/m0-smoke.mjs
// It is read-only: no /act, no chat, no POST.

import { BodyClient } from '../body/client.mjs';
import { PackClient } from '../pack/client.mjs';

const bodyUrl = process.env.BODY_URL || 'http://127.0.0.1:38780';
const packUrl = process.env.PACK_URL || 'http://127.0.0.1:38781';
const token = process.env.BODY_WRITER_TOKEN || '';
const fingerprint = process.env.PACK_FINGERPRINT || '';

function fail(message) {
    console.error(`M0 FAIL: ${message}`);
    process.exit(1);
}

if (!token) fail('BODY_WRITER_TOKEN is required (do not commit it)');
if (!fingerprint) fail('PACK_FINGERPRINT is required (read it from Pack /pack)');

const body = new BodyClient({ url: bodyUrl, token, timeoutMs: 15000 });
const pack = new PackClient({ url: packUrl, expectedFingerprint: fingerprint, timeoutMs: 15000 });

try {
    const health = await body.health();
    console.log('body.health', { ok: health?.ok, username: health?.username, fingerprint: health?.fingerprint });

    const state = await body.state();
    const b = state.body;
    console.log('body.state', {
        username: b.username, connected: b.connected, op: b.op,
        permissionLevel: b.permissionLevel ?? null, gameMode: b.gameMode,
        position: b.position, dimension: b.dimension,
    });
    if (b.connected !== true) fail('body is not connected');
    if (b.op === true || Number(b.permissionLevel ?? 0) >= 2) fail('body player is OP; M1 requires a non-OP account');
    if (b.gameMode !== 'survival') fail(`body gameMode is ${b.gameMode}; M1 requires survival`);

    const packInfo = await pack.pack();
    console.log('pack', { fingerprint: packInfo.fingerprint, minecraft: packInfo.minecraft, forge: packInfo.forge, gtModern: packInfo.gtModern });

    const authority = await pack.players(b.username);
    console.log('pack.players', {
        name: authority.name, op: authority.op, permissionLevel: authority.permissionLevel,
        gameMode: authority.gameMode, hasInventory: Boolean(authority.inventory),
    });
    if (authority.name !== b.username) fail('Pack /players returned a different player');
    if (authority.op !== false || Number(authority.permissionLevel) >= 2) fail('server authority says the bot is OP');
    if (authority.gameMode !== 'survival') fail('server authority says the bot is not in survival');

    const server = await pack.server();
    console.log('pack.server', { tps: server.tps, mspt: server.mspt, onlinePlayers: server.onlinePlayers });
    const tps = Number(server.tps?.[0] ?? 0);
    if (!(tps >= 19.5)) fail(`TPS ${tps} is below the M1 gate 19.5`);

    const block = await pack.block({ ...b.position, dimension: b.dimension });
    console.log('pack.block', { id: block.id, source: block.source, position: block.position });

    console.log('M0 PASS: topology, token, fingerprint, non-OP survival, server authority and TPS are readable.');
} catch (err) {
    fail(err?.stack || err?.message || String(err));
}
