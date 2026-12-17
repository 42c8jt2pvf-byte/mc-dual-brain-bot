// Body bridge tests: BodyClient against body/simulator.mjs.
// Covers the contract requirements the brain depends on:
// writer token, action whitelist, idempotent jobs, container sessions,
// world evidence sources, job persistence/restart reconciliation, unknown
// result reconciliation without replay, and SSE replay via Last-Event-ID.

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createSimulator } from '../body/simulator.mjs';
import { BodyClient, BodyClientError } from '../body/client.mjs';
import {
    SCHEMA_VERSION,
    CHECK_SOURCES,
    WORLD_ACTION_KINDS,
    validateState,
    validateJob,
    validateCheck,
    validateAcceptance,
} from '../contract/v1/types.mjs';

const TOKEN = 'sim-writer-token-for-tests';

function tmpJobFile() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtm-body-test-'));
    return path.join(dir, 'jobs.json');
}

async function boot(t, options = {}) {
    const persistPath = options.persistPath ?? tmpJobFile();
    const sim = await createSimulator({ token: TOKEN, persistPath, ...options });
    const client = new BodyClient({ url: sim.url, token: TOKEN, timeoutMs: 3000, pollIntervalMs: 10 });
    if (t?.after) t.after(async () => { await sim.close(); });
    return { sim, client, persistPath };
}

function jsonRes(res, status, payload) {
    const body = JSON.stringify(payload);
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
    res.end(body);
}

async function rawPost(sim, pathname, body, token = TOKEN) {
    const headers = { 'content-type': 'application/json' };
    if (token !== null) headers['x-writer-token'] = token;
    const res = await fetch(new URL(pathname, sim.url), { method: 'POST', headers, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
}

async function rawGet(sim, pathname) {
    const res = await fetch(new URL(pathname, sim.url));
    return { status: res.status, body: await res.json() };
}

const itemAt = (state, slot) => {
    const found = state.inventory.slots.find((entry) => entry.slot === slot);
    return found && !found.empty ? found.item : null;
};

const countOf = (state, id) => state.inventory.slots
    .reduce((total, entry) => total + (!entry.empty && entry.item.id === id ? entry.item.count : 0), 0);

const blockAt = (state, position) => state.nearby.blocks
    .find((block) => block.position.x === position.x && block.position.y === position.y && block.position.z === position.z);

const action = (id, kind, args = {}) => ({ schemaVersion: SCHEMA_VERSION, id, kind, args });

async function collectEvents(client, options) {
    const seen = [];
    const waiters = [];
    const handle = await client.events((message) => {
        seen.push(message);
        for (const waiter of [...waiters]) {
            if (waiter.match(message)) {
                const index = waiters.indexOf(waiter);
                if (index >= 0) waiters.splice(index, 1);
                waiter.resolve(message);
            }
        }
    }, options);

    const waitFor = (match, timeoutMs = 3000) => new Promise((resolve, reject) => {
        const found = seen.find(match);
        if (found) return resolve(found);
        const waiter = { match, resolve: null };
        const timer = setTimeout(() => {
            const index = waiters.indexOf(waiter);
            if (index >= 0) waiters.splice(index, 1);
            reject(new Error('timed out waiting for an SSE event'));
        }, timeoutMs);
        waiter.resolve = (message) => {
            clearTimeout(timer);
            resolve(message);
        };
        waiters.push(waiter);
        return undefined;
    });

    return { seen, waitFor, handle };
}

test('health and state are served and pass the v1 contract', async (t) => {
    const { sim, client } = await boot(t);

    const health = await client.health();
    assert.equal(health.ok, true);
    assert.equal(health.body.op, false);
    assert.equal(health.body.permissionLevel, 0);
    assert.equal(health.body.gameMode, 'survival');
    assert.match(health.fingerprint, /^sha256:/);
    assert.equal(health.containerSession, null);

    const state = await client.state();
    assert.deepEqual(validateState(state), []);
    assert.equal(state.body.gameMode, 'survival');
    assert.equal(state.body.op, false);
    assert.equal(state.container, null);
    assert.ok(Number.isInteger(state.world.timeOfDay));
    assert.ok(Array.isArray(state.events));
    assert.ok(itemAt(state, 0).id === 'minecraft:iron_pickaxe');

    const raw = await rawGet(sim, '/state');
    assert.equal(raw.status, 200);
    assert.equal(raw.body.schemaVersion, SCHEMA_VERSION);
});

test('writes require the writer token and return 403 writer_token', async (t) => {
    const { sim, client } = await boot(t);
    const mine = action('act_token_1', 'mine', { position: { x: 1, y: 64, z: 0 } });

    const without = await rawPost(sim, '/act', mine, null);
    assert.equal(without.status, 403);
    assert.equal(without.body.ok, false);
    assert.equal(without.body.error.code, 'writer_token');

    const wrong = await rawPost(sim, '/act', mine, 'not-the-token');
    assert.equal(wrong.status, 403);
    assert.equal(wrong.body.error.code, 'writer_token');

    const chat = await rawPost(sim, '/chat', { text: 'hi' }, 'not-the-token');
    assert.equal(chat.status, 403);
    assert.equal(chat.body.error.code, 'writer_token');

    const cancel = await rawPost(sim, '/cancel', { id: 'act_token_1' }, null);
    assert.equal(cancel.status, 403);
    assert.equal(cancel.body.error.code, 'writer_token');

    // Reads stay open on loopback (no token), writes never do.
    assert.equal((await rawGet(sim, '/health')).status, 200);
    assert.equal((await rawGet(sim, '/state')).status, 200);

    const badClient = new BodyClient({ url: sim.url, token: 'wrong', timeoutMs: 1000 });
    await assert.rejects(badClient.act(mine), (err) => {
        assert.ok(err instanceof BodyClientError);
        assert.equal(err.code, 'writer_token');
        assert.equal(err.status, 403);
        return true;
    });
});

test('action whitelist is enforced on both sides', async (t) => {
    const { sim, client } = await boot(t);

    const setblock = await rawPost(sim, '/act', action('act_wl_1', 'setblock', { position: { x: 0, y: 0, z: 0 } }));
    assert.equal(setblock.status, 400);
    assert.equal(setblock.body.ok, false);
    assert.equal(setblock.body.error.code, 'unsupported');

    const gui = await rawPost(sim, '/act', action('act_wl_2', 'gui_click', { label: 'Start' }));
    assert.equal(gui.status, 400);
    assert.equal(gui.body.error.code, 'unsupported');

    await assert.rejects(client.act(action('act_wl_3', 'setblock', {})), (err) => {
        assert.equal(err.code, 'invalid_action');
        return true;
    });
    assert.equal((await rawGet(sim, '/job/act_wl_3')).status, 404);

    const bracketed = await rawPost(sim, '/chat', { text: '/give SimBot diamond 64' });
    assert.equal(bracketed.status, 400);
    assert.equal(bracketed.body.error.code, 'invalid_args');
});

test('mine turns the block into air and grows the inventory with sourced evidence', async (t) => {
    const { sim, client } = await boot(t);
    const before = await client.state();
    assert.equal(blockAt(before, { x: 1, y: 64, z: 0 }).id, 'minecraft:stone');
    assert.equal(countOf(before, 'minecraft:cobblestone'), 0);

    const job = await client.act(action('act_mine_1', 'mine', { position: { x: 1, y: 64, z: 0 } }));
    assert.equal(job.status, 'done');
    assert.deepEqual(validateJob(job), []);
    assert.ok(job.evidence.checks.length > 0);
    for (const entry of job.evidence.checks) {
        assert.deepEqual(validateCheck(entry, 'check'), []);
        assert.ok(CHECK_SOURCES.includes(entry.source));
    }
    assert.ok(WORLD_ACTION_KINDS.includes('mine'));
    // The body reports its own checks only; it must not fabricate pack/server evidence.
    assert.ok(job.evidence.checks.every((entry) => entry.source === 'body'));
    // Authoritative acceptance is the Brain's job, layered on top of the body job.
    assert.ok(validateAcceptance({ kind: 'mine', checks: job.evidence.checks }).length > 0);
    assert.deepEqual(
        validateAcceptance({ kind: 'mine', checks: [...job.evidence.checks, { name: 'server_readback', ok: true, source: 'server' }] }),
        [],
    );
    assert.ok(job.evidence.before && job.evidence.after);

    const after = await client.state();
    assert.equal(blockAt(after, { x: 1, y: 64, z: 0 }), undefined);
    assert.equal(countOf(after, 'minecraft:cobblestone'), 1);
    assert.equal(sim.debug.blockAt({ x: 1, y: 64, z: 0 }), 'minecraft:air');

    const far = await client.act(action('act_mine_far', 'mine', { position: { x: 100, y: 64, z: 0 } }));
    assert.equal(far.status, 'failed');
    assert.equal(far.error.code, 'out_of_reach');
});

test('place consumes one item, and a missing stack fails the job', async (t) => {
    const { sim, client } = await boot(t);
    const before = await client.state();
    assert.equal(countOf(before, 'minecraft:stone'), 16);

    const job = await client.act(action('act_place_1', 'place', { position: { x: 0, y: 64, z: 1 }, item: 'minecraft:stone' }));
    assert.equal(job.status, 'done');
    assert.ok(job.evidence.checks.every((entry) => entry.source === 'body'));

    const after = await client.state();
    assert.equal(countOf(after, 'minecraft:stone'), 15);
    assert.equal(blockAt(after, { x: 0, y: 64, z: 1 }).id, 'minecraft:stone');
    assert.equal(sim.debug.blockAt({ x: 0, y: 64, z: 1 }), 'minecraft:stone');

    const missing = await client.act(action('act_place_2', 'place', { position: { x: 0, y: 64, z: 2 }, item: 'minecraft:diamond' }));
    assert.equal(missing.status, 'failed');
    assert.equal(missing.error.code, 'missing_item');
    assert.equal(sim.debug.blockAt({ x: 0, y: 64, z: 2 }), 'minecraft:air');
});

test('craft consumes recipe inputs and adds outputs', async (t) => {
    const { client } = await boot(t);
    const before = await client.state();
    assert.equal(countOf(before, 'minecraft:oak_planks'), 8);
    assert.equal(countOf(before, 'minecraft:stick'), 0);

    const job = await client.act(action('act_craft_1', 'craft', { recipeId: 'minecraft:stick', count: 2 }));
    assert.equal(job.status, 'done');
    assert.deepEqual(validateJob(job), []);
    assert.ok(WORLD_ACTION_KINDS.includes('craft'));
    assert.ok(job.evidence.checks.length > 0);
    assert.ok(job.evidence.checks.every((entry) => entry.source === 'body'));

    const after = await client.state();
    assert.equal(countOf(after, 'minecraft:oak_planks'), 4);
    assert.equal(countOf(after, 'minecraft:stick'), 8);

    const missing = await client.act(action('act_craft_2', 'craft', { recipeId: 'minecraft:chest', count: 2 }));
    assert.equal(missing.status, 'failed');
    assert.equal(missing.error.code, 'missing_item');
    assert.equal(countOf(await client.state(), 'minecraft:oak_planks'), 4);

    const unknown = await client.act(action('act_craft_3', 'craft', { recipeId: 'gtceu:no_such_recipe', count: 1 }));
    assert.equal(unknown.status, 'failed');
    assert.equal(unknown.error.code, 'unsupported');
});

test('container sessions gate container_click and survive reopen as stale', async (t) => {
    const { sim, client } = await boot(t);

    // No container open: rejected before any job exists.
    await assert.rejects(
        client.act(action('act_click_0', 'container_click', { slot: 0, session: 'menu-none', clickType: 'quick_move' })),
        (err) => {
            assert.equal(err.code, 'no_container');
            return true;
        },
    );

    const opened = await client.act(action('act_open_1', 'use_block', { position: { x: 2, y: 64, z: 0 } }));
    assert.equal(opened.status, 'done');
    let state = await client.state();
    assert.deepEqual(validateState(state), []);
    assert.equal(typeof state.container.session, 'string');
    const firstSession = state.container.session;
    assert.equal(state.container.slots[0].item.id, 'gtceu:raw_copper');
    assert.equal(sim.debug.containerSession(), firstSession);

    const moved = await client.act(action('act_click_1', 'container_click', {
        slot: 0, session: firstSession, clickType: 'quick_move', times: 1,
    }));
    assert.equal(moved.status, 'done');
    state = await client.state();
    assert.equal(state.container.slots[0].empty, true);
    assert.ok(countOf(state, 'gtceu:raw_copper') >= 32);
    assert.ok(moved.evidence.checks.every((entry) => entry.source === 'body'));

    const closed = await client.act(action('act_close_1', 'container_close', { session: firstSession }));
    assert.equal(closed.status, 'done');
    state = await client.state();
    assert.equal(state.container, null);

    const reopened = await client.act(action('act_open_2', 'use_block', { position: { x: 2, y: 64, z: 0 } }));
    assert.equal(reopened.status, 'done');
    state = await client.state();
    const secondSession = state.container.session;
    assert.notEqual(secondSession, firstSession);

    await assert.rejects(
        client.act(action('act_click_2', 'container_click', { slot: 0, session: firstSession, clickType: 'quick_move' })),
        (err) => {
            assert.equal(err.code, 'stale_container');
            assert.equal(err.status, 409);
            return true;
        },
    );

    const fresh = await client.act(action('act_click_3', 'container_click', {
        slot: 27, session: secondSession, clickType: 'quick_move', times: 1,
    }));
    assert.equal(fresh.status, 'done');
    state = await client.state();
    assert.equal(state.container.slots[0].item.id, 'gtceu:raw_copper');
});

test('repeating an action id returns the same job without a second physical action', async (t) => {
    const { sim, client } = await boot(t);
    const mine = action('act_idem_1', 'mine', { position: { x: 1, y: 64, z: 0 } });

    const first = await client.act(mine);
    assert.equal(first.status, 'done');
    const second = await client.act(mine);
    assert.equal(second.id, first.id);
    assert.equal(second.status, 'done');
    assert.equal(countOf(await client.state(), 'minecraft:cobblestone'), 1);

    const jobs = sim.debug.jobs();
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].attempts, 1);
    // The client cache absorbed the repeat: the server never saw a second POST.
    assert.equal(jobs[0].duplicates, 0);

    // Server-side idempotency as well: a raw duplicate POST must not re-mine.
    const raw = await rawPost(sim, '/act', mine);
    assert.equal(raw.status, 200);
    assert.equal(raw.body.ok, true);
    assert.equal(raw.body.job.status, 'done');
    assert.equal(countOf(await client.state(), 'minecraft:cobblestone'), 1);
    assert.equal(sim.debug.jobs()[0].attempts, 1);
    assert.equal(sim.debug.jobs()[0].duplicates, 1);

    // Same id with different arguments is a client-side conflict.
    await assert.rejects(client.act(action('act_idem_1', 'mine', { position: { x: 3, y: 64, z: 0 } })), (err) => {
        assert.equal(err.code, 'id_conflict');
        return true;
    });
});

test('an unknown job result is reconciled without replay', async (t) => {
    const { sim, client } = await boot(t, {
        faults: { unknownJobIds: ['act_unknown_1'], slowActMs: 50 },
    });
    const mine = action('act_unknown_1', 'mine', { position: { x: 3, y: 64, z: 0 } });

    const job = await client.act(mine);
    assert.equal(job.status, 'unknown');
    assert.deepEqual(validateJob(job), []);
    assert.ok(job.evidence);

    // The physical effect happened; the caller must reconcile with /state.
    const state = await client.state();
    assert.equal(countOf(state, 'minecraft:dirt'), 1);
    assert.equal(sim.debug.blockAt({ x: 3, y: 64, z: 0 }), 'minecraft:air');

    // Repeating the same id must not replay the action.
    const again = await client.act(mine);
    assert.equal(again.status, 'unknown');
    assert.equal(countOf(await client.state(), 'minecraft:dirt'), 1);
    assert.equal(sim.debug.jobs()[0].attempts, 1);

    const raw = await rawPost(sim, '/act', mine);
    assert.equal(raw.status, 200);
    assert.equal(raw.body.job.status, 'unknown');
    assert.equal(sim.debug.jobs()[0].attempts, 1);
    assert.equal(countOf(await client.state(), 'minecraft:dirt'), 1);
});

test('a transport timeout reconciles through GET /job and never re-POSTs', async (t) => {
    let posts = 0;
    const server = http.createServer((req, res) => {
        if (req.method === 'POST' && req.url === '/act') {
            posts += 1;
            req.resume(); // hang: the body never answers
            return;
        }
        if (req.method === 'GET' && req.url.startsWith('/job/')) {
            const id = decodeURIComponent(req.url.slice('/job/'.length));
            return jsonRes(res, 200, { schemaVersion: SCHEMA_VERSION, id, kind: 'mine', status: 'unknown' });
        }
        return jsonRes(res, 404, { ok: false, error: { code: 'not_found', message: 'stub' } });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(async () => {
        await new Promise((resolve) => {
            server.close(() => resolve());
            server.closeAllConnections?.();
        });
    });

    const client = new BodyClient({
        url: `http://127.0.0.1:${server.address().port}`,
        token: 'stub',
        timeoutMs: 120,
        pollIntervalMs: 10,
    });
    const mine = action('act_timeout_1', 'mine', { position: { x: 1, y: 64, z: 0 } });

    const job = await client.act(mine);
    assert.equal(job.status, 'unknown');
    assert.equal(posts, 1);

    const again = await client.act(mine);
    assert.equal(again.status, 'unknown');
    assert.equal(posts, 1);
});

test('the job table persists and reconciles by id after a restart', async (t) => {
    const persistPath = tmpJobFile();
    const first = await createSimulator({ token: TOKEN, persistPath });
    t.after(async () => {
        await first.close().catch(() => {});
    });
    const client = new BodyClient({ url: first.url, token: TOKEN, timeoutMs: 3000, pollIntervalMs: 10 });
    const mine = action('act_persist_1', 'mine', { position: { x: 1, y: 64, z: 0 } });
    const done = await client.act(mine);
    assert.equal(done.status, 'done');
    await first.close();

    const onDisk = JSON.parse(fs.readFileSync(persistPath, 'utf8'));
    assert.equal(onDisk.schemaVersion, SCHEMA_VERSION);
    assert.ok(onDisk.jobs.some((job) => job.id === 'act_persist_1' && job.status === 'done'));

    const second = await createSimulator({ token: TOKEN, persistPath });
    t.after(async () => {
        await second.close().catch(() => {});
    });
    const restoredClient = new BodyClient({ url: second.url, token: TOKEN, timeoutMs: 3000, pollIntervalMs: 10 });
    const restored = await restoredClient.job('act_persist_1');
    assert.equal(restored.status, 'done');
    assert.deepEqual(validateJob(restored), []);
    assert.ok(restored.evidence.checks.length > 0);

    const resubmitted = await restoredClient.act(mine);
    assert.equal(resubmitted.status, 'done');
    // Fresh world: the old action must not be replayed on restart.
    const freshState = await restoredClient.state();
    assert.ok(blockAt(freshState, { x: 1, y: 64, z: 0 }));
    assert.equal(countOf(freshState, 'minecraft:cobblestone'), 0);
});

test('a job that was running at shutdown reloads as unknown, not replayed', async (t) => {
    const persistPath = tmpJobFile();
    const first = await createSimulator({ token: TOKEN, persistPath });
    const client = new BodyClient({ url: first.url, token: TOKEN, timeoutMs: 3000, pollIntervalMs: 10 });
    const waiting = await client.act(action('act_restart_1', 'wait', { ms: 5000 }), { wait: false });
    assert.ok(['accepted', 'running'].includes(waiting.status));
    await new Promise((resolve) => setTimeout(resolve, 30));
    await first.close();

    const second = await createSimulator({ token: TOKEN, persistPath });
    t.after(async () => {
        await second.close().catch(() => {});
    });
    const restoredClient = new BodyClient({ url: second.url, token: TOKEN, timeoutMs: 3000, pollIntervalMs: 10 });
    const restored = await restoredClient.job('act_restart_1');
    assert.equal(restored.status, 'unknown');
    assert.equal(restored.error.code, 'result_unknown');
    assert.deepEqual(validateJob(restored), []);

    const resubmitted = await restoredClient.act(action('act_restart_1', 'wait', { ms: 5000 }), { wait: false });
    assert.equal(resubmitted.status, 'unknown');
});

test('chat works, slash commands are rejected and chat events are recorded', async (t) => {
    const { client } = await boot(t);

    const job = await client.chat('大家好，我是陪玩');
    assert.equal(job.status, 'done');
    assert.equal(job.kind, 'chat');
    assert.deepEqual(validateJob(job), []);

    const state = await client.state();
    assert.ok(state.events.some((event) => event.type === 'chat' && event.text === '大家好，我是陪玩'));

    await assert.rejects(client.chat('/give SimBot diamond 64'), (err) => {
        assert.equal(err.code, 'invalid_action');
        assert.match(err.message, /start with \//);
        return true;
    });
    await assert.rejects(client.chat('  /op SimBot'), (err) => {
        assert.equal(err.code, 'invalid_action');
        return true;
    });
});

test('cancel stops a waiting job and keeps the id terminal', async (t) => {
    const { client } = await boot(t);
    const waiting = action('act_wait_1', 'wait', { ms: 5000 });

    const accepted = await client.act(waiting, { wait: false });
    assert.ok(['accepted', 'running'].includes(accepted.status));

    const cancelled = await client.cancel('act_wait_1');
    assert.equal(cancelled.status, 'cancelled');
    assert.deepEqual(validateJob(cancelled), []);

    const again = await client.act(waiting);
    assert.equal(again.status, 'cancelled');
});

test('equip, drop, baritone stop and goto behave as typed actions', async (t) => {
    const { client } = await boot(t);

    const equipped = await client.act(action('act_equip_1', 'equip', { item: 'minecraft:stone' }));
    assert.equal(equipped.status, 'done');
    let state = await client.state();
    assert.equal(state.inventory.selectedSlot, 1);

    const dropped = await client.act(action('act_drop_1', 'drop', { item: 'minecraft:stone', count: 2 }));
    assert.equal(dropped.status, 'done');
    state = await client.state();
    assert.equal(countOf(state, 'minecraft:stone'), 14);

    const stopped = await client.act(action('act_baritone_1', 'baritone', { command: 'stop' }));
    assert.equal(stopped.status, 'done');
    assert.ok(stopped.evidence.checks.every((entry) => entry.source === 'body'));

    const moved = await client.act(action('act_goto_1', 'goto', { position: { x: 5, y: 64, z: 5 } }));
    assert.equal(moved.status, 'done');
    state = await client.state();
    assert.deepEqual(state.body.position, { x: 5, y: 64, z: 5 });
});

test('SSE sends hello with id/seq and replays after Last-Event-ID', async (t) => {
    const { client } = await boot(t);
    const first = await collectEvents(client);
    t.after(async () => first.handle.close());

    const hello = await first.waitFor((message) => message.event === 'hello');
    assert.equal(hello.data.schemaVersion, SCHEMA_VERSION);
    assert.ok(hello.data.id);
    assert.ok(hello.data.seq >= 1);
    assert.equal(hello.id, String(hello.data.seq));

    const chat = await client.chat('SSE 回放测试');
    const chatEvent = await first.waitFor((message) => message.event === 'chat' && message.data.text === 'SSE 回放测试');
    assert.ok(chatEvent.data.seq > hello.data.seq);
    await first.waitFor((message) => message.event === 'job' && message.data.job?.id === chat.id);
    first.handle.close();
    await first.handle.done;

    const second = await collectEvents(client, { lastEventId: String(hello.data.seq) });
    t.after(async () => second.handle.close());
    const replayed = await second.waitFor((message) => message.event === 'chat' && message.data.text === 'SSE 回放测试');
    assert.ok(replayed.data.seq > hello.data.seq);
    assert.equal(replayed.data.id, `evt_${replayed.data.seq}`);
    const helloAgain = await second.waitFor((message) => message.event === 'hello');
    assert.ok(helloAgain.data.seq > replayed.data.seq);
    second.handle.close();
    await second.handle.done;
});

test('a malformed body response raises a readable contract error', async (t) => {
    const server = http.createServer((req, res) => {
        if (req.url === '/state') {
            return jsonRes(res, 200, {
                schemaVersion: SCHEMA_VERSION,
                fingerprint: 'sha256:x',
                body: {},
                inventory: {},
                machines: [],
                events: [],
            });
        }
        if (req.url.startsWith('/job/')) {
            return jsonRes(res, 200, { schemaVersion: SCHEMA_VERSION, id: 'j_bad', kind: 'mine', status: 'done' });
        }
        return jsonRes(res, 404, { ok: false, error: { code: 'not_found', message: 'stub' } });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(async () => {
        await new Promise((resolve) => {
            server.close(() => resolve());
            server.closeAllConnections?.();
        });
    });

    const client = new BodyClient({ url: `http://127.0.0.1:${server.address().port}`, token: 'stub', timeoutMs: 1000 });
    await assert.rejects(client.state(), (err) => {
        assert.equal(err.code, 'contract');
        assert.match(err.message, /invalid state/);
        return true;
    });
    await assert.rejects(client.job('j_bad'), (err) => {
        assert.equal(err.code, 'contract');
        assert.match(err.message, /invalid job/);
        return true;
    });
});

test('the simulator refuses non-loopback binds and OP players', async () => {
    await assert.rejects(createSimulator({ token: TOKEN, host: '0.0.0.0' }), /loopback/);
    await assert.rejects(createSimulator({ token: TOKEN, initialState: { op: true } }), /non-OP/);
    await assert.rejects(createSimulator({ token: '' }), /token/);
});
