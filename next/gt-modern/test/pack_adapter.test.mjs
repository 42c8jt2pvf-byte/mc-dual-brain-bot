// Pack adapter tests: read-only client + snapshot/coverage math.
// Run: node --test test/pack_adapter.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';

import { PackClient, PackError, buildQuery, collectFingerprints } from '../pack/client.mjs';
import {
    buildSnapshot, validateSnapshot, computeCoverage, hashContent, stableStringify,
    SNAPSHOT_PROVIDERS, COVERAGE_REASON_CODES,
} from '../pack/snapshot.mjs';
import { SCHEMA_VERSION, validateBlock, validateCoverage, validatePlayerAuthority, validateServer, validateWorld } from '../contract/v1/types.mjs';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/pack-minimal.json', import.meta.url), 'utf8'));

// ---------------------------------------------------------------------------
// test server: a stand-in for the read-only pack mod
// ---------------------------------------------------------------------------

async function serve(handler) {
    const requests = [];
    const server = createServer((req, res) => {
        requests.push({ method: req.method, url: req.url, headers: req.headers });
        let body;
        try {
            body = handler(req, res);
        } catch (err) {
            res.writeHead(500, { 'content-type': 'text/plain' });
            res.end(String(err));
            return;
        }
        if (body === undefined) return; // handler wrote (or intentionally stalled) the response
        if (body === null) {
            res.writeHead(404, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ schemaVersion: SCHEMA_VERSION, error: 'not_found' }));
            return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    return {
        url: `http://127.0.0.1:${port}`,
        requests,
        close: () => new Promise((resolve) => {
            server.closeAllConnections?.();
            server.close(() => resolve());
        }),
    };
}

function packRoutes(data) {
    return (req) => {
        const url = new URL(req.url, 'http://pack.invalid');
        const path = url.pathname;
        const envelope = (extra = {}) => ({ schemaVersion: data.schemaVersion, fingerprint: data.fingerprint, ...extra });

        if (path === '/health') return envelope({ mod: 'gtm-pack', version: '0.1.0' });
        if (path === '/pack') return envelope({ pack: data.pack, generatedAt: data.generatedAt });
        if (path === '/server') return envelope({ ...data.server, source: 'server' });
        if (path === '/players') {
            const name = url.searchParams.get('name');
            const player = data.players.find((entry) => entry.name === name);
            return player ? envelope({ ...player }) : null;
        }
        if (path === '/registry/items') {
            const q = url.searchParams.get('q');
            const limit = Number(url.searchParams.get('limit'));
            let items = data.items.filter((item) => !q || item.id.includes(q));
            if (Number.isInteger(limit)) items = items.slice(0, limit);
            return envelope({ items });
        }
        if (path === '/registry/fluids') return envelope({ fluids: data.fluids });
        if (path === '/registry/tags') return envelope({ tags: data.tags });
        if (path === '/recipes') return envelope({ recipes: data.recipes });
        if (path.startsWith('/recipe/')) {
            const id = decodeURIComponent(path.slice('/recipe/'.length));
            const recipe = data.recipes.find((entry) => entry.id === id);
            return recipe ? envelope({ recipe }) : null;
        }
        if (path === '/machines') return envelope({ machines: data.machines });
        if (path === '/machine') {
            const x = Number(url.searchParams.get('x'));
            const y = Number(url.searchParams.get('y'));
            const z = Number(url.searchParams.get('z'));
            const machine = data.machines.find((m) => m.position.x === x && m.position.y === y && m.position.z === z);
            return machine ? envelope({ machine }) : null;
        }
        if (path === '/block') {
            const x = Number(url.searchParams.get('x'));
            const y = Number(url.searchParams.get('y'));
            const z = Number(url.searchParams.get('z'));
            const block = data.blocks.find((entry) => entry.position.x === x && entry.position.y === y && entry.position.z === z);
            return block ? envelope({ ...block, source: 'server' }) : null;
        }
        if (path === '/blocks') {
            return envelope({ blocks: data.blocks.map((block) => ({ ...block, source: 'server' })) });
        }
        if (path === '/world') {
            const dimension = url.searchParams.get('dimension');
            return dimension === data.world.dimension ? envelope({ ...data.world, source: 'server' }) : null;
        }
        if (path === '/quests') return envelope({ quests: data.quests });
        if (path.startsWith('/quest/')) {
            const id = decodeURIComponent(path.slice('/quest/'.length));
            const quest = data.quests.find((entry) => entry.id === id);
            return quest ? envelope({ quest }) : null;
        }
        if (path === '/coverage') return envelope(data.coverage);
        return null;
    };
}

// ---------------------------------------------------------------------------
// Task A: read-only client
// ---------------------------------------------------------------------------

test('client reads every contract endpoint over GET and pins the fingerprint', async (t) => {
    const server = await serve(packRoutes(fixture));
    t.after(() => server.close());
    const client = new PackClient({ url: server.url });

    const health = await client.health();
    assert.equal(health.mod, 'gtm-pack');

    const pack = await client.pack();
    assert.equal(pack.pack.minecraft, '1.20.1');
    assert.equal(pack.fingerprint, fixture.fingerprint);

    const items = await client.items({ q: 'raw', limit: 10 });
    assert.deepEqual(items.items.map((entry) => entry.id), ['gtceu:raw_copper']);

    const fluids = await client.fluids();
    assert.deepEqual(fluids.fluids.map((entry) => entry.id), ['gtceu:steam']);

    const tags = await client.tags();
    assert.equal(tags.tags.length, 2);

    const recipes = await client.recipes({ type: 'gtceu:macerator', limit: 5 });
    assert.equal(recipes.recipes.length, 1);

    const recipe = await client.recipe('gtceu:macerator/raw_copper');
    assert.equal(recipe.machine, 'gtceu:lv_macerator');

    const machines = await client.machines({ dimension: 'minecraft:overworld', radius: 32, x: 0, y: 64, z: 0 });
    assert.equal(machines.machines.length, 1);

    const machine = await client.machine({ dimension: 'minecraft:overworld', x: 12, y: 64, z: -30 });
    assert.equal(machine.id, 'gtceu:lv_macerator');
    assert.equal(machine.tier, 'LV');
    assert.equal(machine.euStored, 64000);

    const serverInfo = await client.server();
    assert.deepEqual(validateServer(serverInfo), []);
    assert.equal(serverInfo.source, 'server');
    assert.equal(serverInfo.tps[0], 20);

    const player = await client.players('DaFeiYu');
    assert.deepEqual(validatePlayerAuthority(player), []);
    assert.equal(player.op, false);
    assert.equal(player.gameMode, 'survival');
    assert.equal(player.inventory.slots[0].item.id, 'minecraft:iron_pickaxe');

    const block = await client.block({ dimension: 'minecraft:overworld', x: 1, y: 64, z: 2 });
    assert.deepEqual(validateBlock(block), []);
    assert.equal(block.id, 'minecraft:copper_ore');
    assert.equal(block.source, 'server');

    const blocks = await client.blocks({ dimension: 'minecraft:overworld', radius: 16, x: 0, y: 64, z: 0 });
    assert.equal(blocks.blocks.length, 1);
    assert.deepEqual(
        validateBlock({ schemaVersion: SCHEMA_VERSION, fingerprint: fixture.fingerprint, ...blocks.blocks[0] }),
        [],
    );

    const world = await client.world('minecraft:overworld');
    assert.deepEqual(validateWorld(world), []);
    assert.equal(world.timeOfDay, 6000);
    assert.equal(world.weather, 'clear');

    const quests = await client.quests();
    assert.equal(quests.quests[0].id, 'quest:first_machine');

    const quest = await client.quest('quest:first_machine');
    assert.equal(quest.title, '第一台机器');

    const coverage = await client.coverage();
    assert.equal(coverage.providers[0].name, 'items');

    assert.equal(client.fingerprint, fixture.fingerprint);
    assert.ok(server.requests.length >= 11);
    assert.ok(server.requests.every((request) => request.method === 'GET'), 'client must never issue a write verb');
    assert.ok(server.requests.some((request) => request.url === '/registry/items?limit=10&q=raw'));
    assert.ok(server.requests.some((request) => request.url === '/recipe/gtceu%3Amacerator%2Fraw_copper'));
    assert.ok(server.requests.some((request) => request.url === '/players?name=DaFeiYu'));
    assert.ok(server.requests.some((request) => request.url === '/server'));
});

test('client rejects a foreign fingerprint as stale_pack, with no approximate fallback', async (t) => {
    const server = await serve(() => ({ schemaVersion: SCHEMA_VERSION, fingerprint: 'sha256:other', items: [] }));
    t.after(() => server.close());
    const client = new PackClient({ url: server.url, expectedFingerprint: 'sha256:fixture-min' });

    await assert.rejects(client.items(), (err) => {
        assert.ok(err instanceof PackError);
        assert.equal(err.code, 'stale_pack');
        assert.equal(err.expected, 'sha256:fixture-min');
        assert.equal(err.actual, 'sha256:other');
        return true;
    });
    assert.equal(client.fingerprint, 'sha256:fixture-min');
});

test('client rejects mixed fingerprints inside one reply', async (t) => {
    const server = await serve(() => ({
        schemaVersion: SCHEMA_VERSION,
        fingerprint: 'sha256:a',
        recipes: [{ id: 'gtceu:macerator/stale', fingerprint: 'sha256:b' }],
    }));
    t.after(() => server.close());
    const client = new PackClient({ url: server.url, expectedFingerprint: 'sha256:a' });

    await assert.rejects(client.recipes(), (err) => {
        assert.equal(err.code, 'stale_pack');
        assert.equal(err.actual, 'sha256:b');
        return true;
    });
    assert.equal(collectFingerprints({ fingerprint: 'sha256:a', nested: [{ fingerprint: 'sha256:a' }] }).length, 2);
});

test('client rejects replies without a fingerprint or with a foreign schemaVersion', async (t) => {
    const modes = {
        noFingerprint: { schemaVersion: SCHEMA_VERSION, items: [] },
        noSchema: { fingerprint: 'sha256:a', items: [] },
        oldSchema: { schemaVersion: 'gtm.v0', fingerprint: 'sha256:a', items: [] },
        arrayBody: [],
    };
    let mode = 'noFingerprint';
    const server = await serve(() => modes[mode]);
    t.after(() => server.close());
    const client = new PackClient({ url: server.url });

    await assert.rejects(client.items(), { code: 'missing_fingerprint' });
    mode = 'noSchema';
    await assert.rejects(client.items(), { code: 'schema_mismatch' });
    mode = 'oldSchema';
    await assert.rejects(client.items(), { code: 'schema_mismatch' });
    mode = 'arrayBody';
    await assert.rejects(client.items(), { code: 'bad_response' });
});

test('client surfaces http, method, body and transport failures', async (t) => {
    let mode = 'error';
    const server = await serve((req, res) => {
        if (mode === 'error') {
            res.writeHead(500, { 'content-type': 'application/json' });
            res.end('{"error":"boom"}');
            return undefined;
        }
        if (mode === 'method') {
            res.writeHead(405, { 'content-type': 'application/json' });
            res.end('{"error":"method_not_allowed"}');
            return undefined;
        }
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<html>not json</html>');
        return undefined;
    });
    t.after(() => server.close());

    const client = new PackClient({ url: server.url });
    await assert.rejects(client.items(), { code: 'http_error', status: 500 });
    mode = 'method';
    await assert.rejects(client.items(), { code: 'read_only', status: 405 });
    mode = 'html';
    await assert.rejects(client.items(), { code: 'bad_response' });

    const dead = new PackClient({ url: 'http://127.0.0.1:1', timeoutMs: 500 });
    await assert.rejects(dead.items(), { code: 'network_error' });
});

test('client times out instead of hanging', async (t) => {
    const server = await serve(() => undefined); // never answers
    t.after(() => server.close());
    const client = new PackClient({ url: server.url, timeoutMs: 50 });
    await assert.rejects(client.pack(), { code: 'timeout' });
    assert.equal(client.fingerprint, null);
});

test('client pins the first fingerprint when none was configured', async (t) => {
    let fingerprint = 'sha256:one';
    const server = await serve(() => ({ schemaVersion: SCHEMA_VERSION, fingerprint, items: [] }));
    t.after(() => server.close());
    const client = new PackClient({ url: server.url });

    await client.items();
    assert.equal(client.fingerprint, 'sha256:one');
    fingerprint = 'sha256:two';
    await assert.rejects(client.fluids(), { code: 'stale_pack' });
});

test('client sends the token only in the x-pack-token header', async (t) => {
    const server = await serve(packRoutes(fixture));
    t.after(() => server.close());

    const withToken = new PackClient({ url: server.url, token: 'local-token' });
    await withToken.pack();
    assert.equal(server.requests.at(-1).headers['x-pack-token'], 'local-token');
    assert.ok(!server.requests.some((request) => request.url.includes('local-token')));

    const anonymous = new PackClient({ url: server.url });
    await anonymous.pack();
    assert.equal(server.requests.at(-1).headers['x-pack-token'], undefined);
});

test('machine replies must satisfy validateMachine, bare or wrapped', async (t) => {
    const thin = {
        schemaVersion: SCHEMA_VERSION, fingerprint: 'sha256:m', id: 'gtceu:lv_macerator',
        dimension: 'minecraft:overworld', position: { x: 1, y: 64, z: 2 },
    };
    let mode = 'bare';
    const server = await serve(() => (mode === 'bare'
        ? thin
        : { schemaVersion: SCHEMA_VERSION, fingerprint: 'sha256:m', machines: [thin] }));
    t.after(() => server.close());
    const client = new PackClient({ url: server.url, expectedFingerprint: 'sha256:m' });

    await assert.rejects(client.machine({ x: 1, y: 64, z: 2 }), (err) => {
        assert.equal(err.code, 'bad_response');
        assert.match(err.message, /tier is required/);
        return true;
    });
    mode = 'list';
    await assert.rejects(client.machines({ dimension: 'minecraft:overworld' }), { code: 'bad_response' });
});

test('server TPS and player authority come from the server, never from the body', async (t) => {
    const badServer = {
        schemaVersion: SCHEMA_VERSION, fingerprint: 'sha256:a',
        tps: [20, 19.9, 19.8], mspt: [12, 13, 14], onlinePlayers: 2, maxPlayers: 8, source: 'body',
    };
    const opPlayer = {
        schemaVersion: SCHEMA_VERSION, fingerprint: 'sha256:a', name: 'DaFeiYu',
        op: true, permissionLevel: 4, gameMode: 'creative', position: { x: 0, y: 64, z: 0 },
    };
    let mode = 'badServer';
    const server = await serve(() => (mode === 'badServer' ? badServer : opPlayer));
    t.after(() => server.close());
    const client = new PackClient({ url: server.url, expectedFingerprint: 'sha256:a' });

    await assert.rejects(client.server(), (err) => {
        assert.equal(err.code, 'bad_response');
        assert.match(err.message, /server\.source must be server/);
        return true;
    });

    mode = 'opPlayer';
    await assert.rejects(client.players('DaFeiYu'), (err) => {
        assert.equal(err.code, 'authority_violation');
        assert.match(err.message, /gameMode must be survival/);
        assert.match(err.message, /non-OP/);
        return true;
    });
    await assert.rejects(client.players('  '), { code: 'invalid_args' });
});

test('block and world evidence must come from the server', async (t) => {
    const base = { schemaVersion: SCHEMA_VERSION, fingerprint: 'sha256:s', dimension: 'minecraft:overworld' };
    const badBlock = { ...base, position: { x: 1, y: 64, z: 2 }, id: 'minecraft:copper_ore', source: 'server' };
    const badWorld = { ...base, timeOfDay: 6000, weather: 'clear', source: 'body' };
    let mode = 'block';
    const server = await serve(() => {
        if (mode === 'block') return badBlock;
        if (mode === 'blocks') return { schemaVersion: SCHEMA_VERSION, fingerprint: 'sha256:s', blocks: [badBlock] };
        return badWorld;
    });
    t.after(() => server.close());
    const client = new PackClient({ url: server.url, expectedFingerprint: 'sha256:s' });

    await assert.rejects(client.block({ x: 1, y: 64, z: 2 }), (err) => {
        assert.equal(err.code, 'bad_response');
        assert.match(err.message, /block\.state must be an object/);
        return true;
    });
    mode = 'blocks';
    await assert.rejects(client.blocks({ dimension: 'minecraft:overworld' }), { code: 'bad_response' });
    mode = 'world';
    await assert.rejects(client.world('minecraft:overworld'), (err) => {
        assert.equal(err.code, 'bad_response');
        assert.match(err.message, /world\.source must be server/);
        return true;
    });
    await assert.rejects(client.world(''), { code: 'invalid_args' });
});

test('client validates its own inputs', async () => {
    assert.throws(() => new PackClient({}), { code: 'invalid_args' });
    assert.throws(() => new PackClient({ url: 'ftp://127.0.0.1' }), { code: 'invalid_args' });
    assert.throws(() => new PackClient({ url: 'http://127.0.0.1:1', timeoutMs: 0 }), { code: 'invalid_args' });
    assert.throws(() => new PackClient({ url: 'http://127.0.0.1:1', expectedFingerprint: '' }), { code: 'invalid_args' });
    assert.throws(() => new PackClient({ url: 'http://192.168.1.10:38781' }), { code: 'invalid_args' }, 'contract §0.1: pack is reached through the local tunnel');
    assert.doesNotThrow(() => new PackClient({ url: 'http://192.168.1.10:38781', allowNonLoopback: true }));
    assert.doesNotThrow(() => new PackClient({ url: 'http://localhost:38781' }));
    assert.doesNotThrow(() => new PackClient({ url: 'http://127.0.0.1:38781' }));

    const client = new PackClient({ url: 'http://127.0.0.1:1' });
    await assert.rejects(client.machine({ x: 1, y: 2 }), { code: 'invalid_args' });
    await assert.rejects(client.machine({ x: 1, y: 2, z: Number.NaN }), { code: 'invalid_args' });
    await assert.rejects(client.block({ x: 1, y: 2 }), { code: 'invalid_args' });
    await assert.rejects(client.recipe(''), { code: 'invalid_args' });
    await assert.rejects(client.quest('   '), { code: 'invalid_args' });
    assert.throws(() => buildQuery({ q: { nested: true } }), { code: 'invalid_args' });
    assert.throws(() => buildQuery([1, 2]), { code: 'invalid_args' });
    assert.equal(buildQuery({ b: 2, a: 1, skip: undefined, empty: '' }), '?a=1&b=2');
});

// ---------------------------------------------------------------------------
// Task B: snapshot
// ---------------------------------------------------------------------------

test('players reply for a different name is rejected, not applied to the requested player', async (t) => {
    const server = await serve((req) => {
        const url = new URL(req.url, 'http://127.0.0.1');
        if (url.pathname === '/players') {
            return { schemaVersion: SCHEMA_VERSION, fingerprint: fixture.fingerprint, ...fixture.players[0], name: 'SomeoneElse' };
        }
        return null;
    });
    t.after(() => server.close());
    const client = new PackClient({ url: server.url });
    await assert.rejects(client.players('DaFeiYu'), (err) => {
        assert.equal(err.code, 'authority_violation');
        assert.match(err.message, /requested DaFeiYu/);
        return true;
    });
});

test('snapshot normalizes and sorts the fixture pack', (t) => {
    const snapshot = buildSnapshot(fixture);
    t.diagnostic(`contentHash ${snapshot.contentHash}`);

    assert.deepEqual(snapshot.counts, { items: 3, fluids: 1, tags: 2, recipes: 1, machines: 1, quests: 1 });
    assert.deepEqual(snapshot.items.map((entry) => entry.id), [
        'gtceu:crushed_copper_ore', 'gtceu:raw_copper', 'minecraft:copper_ingot',
    ]);
    assert.deepEqual(snapshot.tags.map((entry) => entry.id), ['forge:ores/copper', 'forge:raw_materials/copper']);
    assert.equal(snapshot.machines[0].id, 'gtceu:lv_macerator');
    assert.deepEqual(snapshot.machines[0].position, { x: 12, y: 64, z: -30 });
    assert.equal(snapshot.recipes[0].fingerprint, undefined, 'per-entry fingerprint is stripped from content');
    assert.deepEqual(validateSnapshot(snapshot), []);
    assert.ok(Object.isFrozen(snapshot));
    assert.ok(Object.isFrozen(snapshot.items));
    assert.throws(() => { snapshot.items.push({ id: 'ghost:item' }); }, TypeError);
});

test('contentHash is stable across ordering and key order', () => {
    const a = buildSnapshot({
        fingerprint: 'sha256:stable',
        items: [{ id: 'z', name: 'Z' }, { id: 'a', name: 'A' }],
        tags: [{ tag: 't:1', items: ['z', 'a'] }],
    });
    const b = buildSnapshot({
        fingerprint: 'sha256:stable',
        tags: [{ items: ['a', 'z'], tag: 't:1' }],
        items: [{ name: 'A', id: 'a' }, { name: 'Z', id: 'z' }],
    });
    assert.equal(a.contentHash, b.contentHash);
    assert.deepEqual(a.providerHashes, b.providerHashes);
    assert.deepEqual(a.items, b.items);
    assert.deepEqual(a.tags[0].items, ['a', 'z']);

    const changed = buildSnapshot({
        fingerprint: 'sha256:stable',
        items: [{ id: 'z', name: 'Z2' }, { id: 'a', name: 'A' }],
        tags: [{ tag: 't:1', items: ['a', 'z'] }],
    });
    assert.notEqual(changed.contentHash, a.contentHash);
    assert.equal(hashContent({ b: 1, a: 2 }), hashContent({ a: 2, b: 1 }));
    assert.notEqual(stableStringify({ a: 1 }), stableStringify({ a: 2 }));
});

test('validateSnapshot detects tampering and unsorted providers', () => {
    const snapshot = buildSnapshot(fixture);

    const renamed = structuredClone(snapshot);
    renamed.items[0].name = 'Fabricated Name';
    const renamedErrors = validateSnapshot(renamed);
    assert.ok(renamedErrors.some((error) => error.includes('providerHashes.items')));
    assert.ok(renamedErrors.some((error) => error.includes('contentHash')));

    const shuffled = structuredClone(snapshot);
    shuffled.items = [shuffled.items[1], shuffled.items[0], shuffled.items[2]];
    assert.ok(validateSnapshot(shuffled).some((error) => error.includes('must be sorted by id')));
});

test('duplicate and empty ids are rejected, never merged', () => {
    assert.throws(
        () => buildSnapshot({ fingerprint: 'sha256:dup', items: [{ id: 'a' }, { id: 'a' }] }),
        /duplicate id a/,
    );
    assert.throws(() => buildSnapshot({ fingerprint: 'sha256:blank', items: [{ id: '  ' }] }), /items\[0\]\.id is required/);
    assert.throws(() => buildSnapshot({ fingerprint: 'sha256:nameless', items: [{ name: 'no identity' }] }), /id is required/);
    assert.throws(() => buildSnapshot({}), /fingerprint is required/);

    const duplicated = {
        schemaVersion: SCHEMA_VERSION,
        fingerprint: 'sha256:hand',
        items: [{ id: 'a' }, { id: 'a' }],
        fluids: [], tags: [], recipes: [], machines: [], quests: [],
    };
    assert.ok(validateSnapshot(duplicated).some((error) => error.includes('duplicated')));
    assert.ok(validateSnapshot(duplicated).some((error) => error.includes('items[1].id a is duplicated')));
});

test('machines are keyed by position, so one machine type can appear many times', () => {
    const machine = (x) => ({
        id: 'gtceu:lv_macerator', dimension: 'minecraft:overworld', position: { x, y: 64, z: 0 },
        tier: 'LV', euStored: 0, euCapacity: 1000, progress: 0, maxProgress: 200, recipeId: null,
        inputs: [], outputs: [], fluidInputs: [], fluidOutputs: [],
        maintenance: { ok: true, problems: [] }, structure: { formed: true, errors: [] }, source: 'gtceu',
    });

    const snapshot = buildSnapshot({ fingerprint: 'sha256:machines', machines: [machine(2), machine(1)] });
    assert.equal(snapshot.counts.machines, 2);
    assert.deepEqual(snapshot.machines.map((entry) => entry.position.x), [1, 2]);
    assert.deepEqual(validateSnapshot(snapshot), []);

    assert.throws(
        () => buildSnapshot({ fingerprint: 'sha256:machines', machines: [machine(1), machine(1)] }),
        /duplicate dimension\/position/,
    );

    const unsorted = { ...snapshot, machines: [snapshot.machines[1], snapshot.machines[0]] };
    assert.ok(validateSnapshot(unsorted).some((error) => error.includes('sorted by dimension/position')));

    const thin = buildSnapshot({
        fingerprint: 'sha256:machines',
        machines: [{ id: 'gtceu:lv_macerator', dimension: 'minecraft:overworld', position: { x: 1, y: 64, z: 2 } }],
    });
    assert.ok(validateSnapshot(thin).some((error) => error.includes('tier is required')));
});

test('recipe outputs and inputs are validated in snapshots', () => {
    const broken = {
        schemaVersion: SCHEMA_VERSION,
        fingerprint: 'sha256:recipe',
        items: [], fluids: [], tags: [], machines: [], quests: [],
        recipes: [{ id: 'r1', inputs: [], outputs: [{ item: 'gtceu:crushed_copper_ore', count: 0, chance: 1.5 }] }],
    };
    const errors = validateSnapshot(broken);
    assert.ok(errors.some((error) => error.includes('recipes[0].inputs must be a non-empty array')));
    assert.ok(errors.some((error) => error.includes('recipes[0].outputs[0].count must be a positive integer')));
    assert.ok(errors.some((error) => error.includes('recipes[0].outputs[0].chance must be 0..1')));

    assert.throws(
        () => buildSnapshot({ fingerprint: 'sha256:recipe', recipes: [{ id: 'r1', type: 'gtceu:macerator' }] }),
        /inputs must be a non-empty array/,
    );
});

// ---------------------------------------------------------------------------
// Task B: coverage
// ---------------------------------------------------------------------------

test('coverage math: declared vs reference, per provider and in total', () => {
    const snapshot = buildSnapshot(fixture);
    const coverage = computeCoverage(snapshot, {
        items: 500, fluids: 4, tags: 900, recipes: 10000, machines: 5, quests: 200,
    });
    const byName = Object.fromEntries(coverage.providers.map((provider) => [provider.name, provider]));

    assert.equal(coverage.fingerprint, fixture.fingerprint);
    assert.equal(coverage.contentHash, snapshot.contentHash);
    assert.deepEqual(coverage.providers.map((provider) => provider.name), [...SNAPSHOT_PROVIDERS]);
    assert.deepEqual(validateCoverage(coverage), []);

    assert.equal(byName.items.supported, 3);
    assert.equal(byName.items.unsupported, 0);
    assert.equal(byName.items.missing, 497);
    assert.equal(byName.items.declaredCoverage, 1);
    assert.equal(byName.items.referenceCoverage, 0.006);

    assert.equal(byName.fluids.referenceCoverage, 0.25);
    assert.equal(byName.recipes.declaredCoverage, 1);
    assert.equal(byName.recipes.referenceCoverage, 0.0001);
    assert.equal(byName.machines.referenceCoverage, 0.2);
    assert.equal(byName.quests.referenceCoverage, 0.005);

    assert.equal(coverage.totals.present, 9);
    assert.equal(coverage.totals.supported, 8);
    assert.equal(coverage.totals.unsupported, 1);
    assert.equal(coverage.totals.referenceTotal, 11609);
    assert.equal(coverage.totals.missing, 11600);
    assert.equal(coverage.totals.declaredCoverage, 0.8889);
    assert.equal(coverage.totals.referenceCoverage, 0.0007);
    assert.equal(coverage.totals.complete, false);
    assert.equal(byName.items.complete, false, '497 of 500 items are absent from the snapshot');
});

test('tag members missing from the registry count as unresolved, never fabricated', () => {
    const snapshot = buildSnapshot(fixture);
    assert.equal(snapshot.counts.items, 3, 'a dangling tag member must not be invented as an item');

    const coverage = computeCoverage(snapshot, { tags: 2 });
    const tags = coverage.providers.find((provider) => provider.name === 'tags');
    assert.equal(tags.present, 2);
    assert.equal(tags.supported, 1);
    assert.equal(tags.unsupported, 1);
    assert.equal(tags.unresolved, 1);
    assert.deepEqual(tags.reasons, { tag_unresolved: 1 });
    assert.equal(tags.declaredCoverage, 0.5);
    assert.equal(tags.referenceCoverage, 0.5);

    const dangling = buildSnapshot({
        fingerprint: 'sha256:tags',
        items: [{ id: 'gtceu:raw_copper' }],
        tags: [
            { tag: 'forge:raw_materials/copper', items: ['gtceu:raw_copper', 'gtceu:raw_tin'] },
            { tag: 'forge:empty' },
        ],
    });
    const danglingTags = computeCoverage(dangling, { tags: 2 }).providers.find((provider) => provider.name === 'tags');
    assert.equal(danglingTags.unresolved, 2);
    assert.equal(danglingTags.unsupported, 2);
    assert.deepEqual(danglingTags.reasons, { tag_unresolved: 2 });
    assert.equal(danglingTags.declaredCoverage, 0);
    assert.equal(danglingTags.referenceCoverage, 0);
});

test('reason codes form a histogram and are mandatory for unsupported entries', () => {
    const snapshot = buildSnapshot({
        fingerprint: 'sha256:reasons',
        items: [
            { id: 'a', supported: false, reason: 'client_only' },
            { id: 'b', reason: 'unsupported_class' },
            { id: 'c', supported: false, reason: 'nbt_unrepresentable' },
            { id: 'd', supported: false, reason: 'client_only' },
            { id: 'e' },
        ],
        fluids: [{ id: 'gtceu:steam', reason: 'mod_opaque' }],
    });
    const coverage = computeCoverage(snapshot, { items: 10, fluids: 2 });
    const items = coverage.providers.find((provider) => provider.name === 'items');

    assert.equal(items.supported, 1);
    assert.equal(items.unsupported, 4);
    assert.deepEqual(items.reasons, { client_only: 2, nbt_unrepresentable: 1, unsupported_class: 1 });
    assert.equal(items.declaredCoverage, 0.2);
    assert.equal(items.referenceCoverage, 0.1);
    assert.deepEqual(coverage.totals.reasons, {
        client_only: 2, nbt_unrepresentable: 1, unsupported_class: 1, mod_opaque: 1,
    });

    const missingReason = buildSnapshot({ fingerprint: 'sha256:reasons', items: [{ id: 'x', supported: false }] });
    assert.throws(() => computeCoverage(missingReason), /unsupported without a reason code/);

    const bogusReason = buildSnapshot({ fingerprint: 'sha256:reasons', items: [{ id: 'y', reason: 'because_i_said_so' }] });
    assert.throws(() => computeCoverage(bogusReason), /is not a CONTRACT §6 reason code/);
    assert.ok(COVERAGE_REASON_CODES.includes('tag_unresolved'));
});

test('empty snapshot is valid and reports unknown coverage instead of 100%', () => {
    const empty = buildSnapshot({ fingerprint: 'sha256:empty' });
    assert.deepEqual(empty.counts, { items: 0, fluids: 0, tags: 0, recipes: 0, machines: 0, quests: 0 });
    assert.equal(empty.contentHash, hashContent({ fingerprint: 'sha256:empty', providerHashes: empty.providerHashes }));
    assert.deepEqual(validateSnapshot(empty), []);

    const coverage = computeCoverage(empty);
    assert.deepEqual(validateCoverage(coverage), [], 'an empty report must still be wire-valid');
    for (const provider of coverage.providers) {
        assert.equal(provider.present, 0);
        assert.equal(provider.supported, 0);
        assert.equal(provider.declaredCoverage, undefined, 'unknown ratio stays absent, never 1.0 or 0');
        assert.equal(provider.referenceCoverage, undefined);
        assert.equal(provider.referenceKnown, false);
        assert.equal(provider.complete, false);
        assert.deepEqual(provider.reasons, {});
    }
    assert.equal(coverage.totals.declaredCoverage, undefined);
    assert.equal(coverage.totals.referenceCoverage, undefined);
    assert.equal(coverage.totals.complete, false);

    const emptyWithTotals = computeCoverage(empty, { items: 500 });
    const items = emptyWithTotals.providers.find((provider) => provider.name === 'items');
    assert.equal(items.missing, 500);
    assert.equal(items.referenceCoverage, 0);
    assert.equal(items.complete, false);
});

test('reference totals accept plain numbers and {total} objects, and flag over-reference', () => {
    const snapshot = buildSnapshot({ fingerprint: 'sha256:totals', items: [{ id: 'a' }, { id: 'b' }] });
    const coverage = computeCoverage(snapshot, { items: { total: 1 }, fluids: { referenceTotal: 3 } });
    const items = coverage.providers.find((provider) => provider.name === 'items');
    const fluids = coverage.providers.find((provider) => provider.name === 'fluids');

    assert.equal(items.referenceTotal, 1);
    assert.equal(items.missing, 0);
    assert.equal(items.overReference, true);
    assert.equal(fluids.referenceTotal, 3);
    assert.equal(fluids.missing, 3);
    assert.equal(fluids.referenceCoverage, 0);
    assert.equal(coverage.totals.referenceTotal, 4);
});
