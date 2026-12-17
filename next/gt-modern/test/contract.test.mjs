import test from 'node:test';
import assert from 'node:assert/strict';
import {
    SCHEMA_VERSION, validateState, validateAction, validateJob, validateAcceptance,
    validateRecipe, validateQuest, validateCoverage, validateMachine, validatePlayerAuthority,
    validateBlock, validateWorld, assertValid,
} from '../contract/v1/types.mjs';

const item = (id, count = 1) => ({ id, count, nbtHash: null });

function state(over = {}) {
    return {
        schemaVersion: SCHEMA_VERSION,
        fingerprint: 'sha256:test',
        body: {
            username: 'DaFeiYu', connected: true, op: false,
            dimension: 'minecraft:overworld', position: { x: 0, y: 64, z: 0 },
            yaw: 0, pitch: 0, health: 20, food: 20, saturation: 5,
            oxygen: 300, gameMode: 'survival', onGround: true,
        },
        inventory: { selectedSlot: 0, slots: [{ slot: 0, empty: false, item: item('minecraft:bread', 2) }] },
        container: null,
        nearby: { blocks: [], entities: [] },
        machines: [],
        events: [],
        ...over,
    };
}

test('state accepts a minimal survival snapshot', () => {
    assert.deepEqual(validateState(state()), []);
});

test('state rejects creative mode and missing fingerprint', () => {
    const s = state();
    s.body.gameMode = 'creative';
    s.fingerprint = '';
    const errors = validateState(s);
    assert.ok(errors.some(e => e.includes('gameMode')));
    assert.ok(errors.some(e => e.includes('fingerprint')));
});

test('container slots are validated when open', () => {
    const s = state({ container: { id: 'minecraft:chest@0,64,0', session: 'menu-1', type: 'minecraft:chest', title: 'Chest', slots: [{ slot: 0, empty: false, item: item('gtceu:raw_copper', 32) }], playerSlots: [36] } });
    assert.deepEqual(validateState(s), []);
});

test('action whitelist and chat slash ban', () => {
    const ok = { schemaVersion: SCHEMA_VERSION, id: 'a1', kind: 'chat', args: { text: '来了' } };
    assert.deepEqual(validateAction(ok), []);
    assert.ok(validateAction({ ...ok, args: { text: '/give DaFeiYu diamond 64' } }).length > 0);
    assert.ok(validateAction({ ...ok, kind: 'setblock', args: {} }).length > 0);
});

test('container click validates slot/clickType/times', () => {
    const act = {
        schemaVersion: SCHEMA_VERSION, id: 'a2', kind: 'container_click',
        args: { slot: 36, session: 'menu-1', clickType: 'quick_move', times: 1 },
    };
    assert.deepEqual(validateAction(act), []);
    assert.ok(validateAction({ ...act, args: { slot: -1, clickType: 'drop_all' } }).length > 0);
});

test('done job requires evidence; failed job requires error code', () => {
    const base = { schemaVersion: SCHEMA_VERSION, id: 'j1', kind: 'mine', status: 'running' };
    assert.deepEqual(validateJob(base), []);
    assert.ok(validateJob({ ...base, status: 'done' }).length > 0);
    assert.deepEqual(validateJob({ ...base, status: 'done', evidence: { checks: [{ name: 'block_air', ok: true, source: 'pack' }] } }), []);
    // Body may report its own check; brain-level acceptance is what demands Pack.
    assert.deepEqual(validateJob({ ...base, status: 'done', evidence: { checks: [{ name: 'block_air', ok: true, source: 'body' }] } }), []);
    assert.ok(validateJob({ ...base, status: 'done', evidence: { checks: [{ name: 'ok', ok: true }] } }).length > 0);
    assert.ok(validateAcceptance({ kind: 'mine', checks: [{ name: 'block_air', ok: true, source: 'body' }] }).length > 0);
    assert.deepEqual(validateAcceptance({ kind: 'mine', checks: [{ name: 'block_air', ok: true, source: 'pack' }] }), []);
    assert.ok(validateAcceptance({ kind: 'mine', checks: [{ name: 'block_air', ok: false, source: 'pack' }] }).length > 0);
    assert.ok(validateJob({ ...base, status: 'failed' }).length > 0);
});

test('recipe requires machine, EU, duration and a fingerprint', () => {
    const r = {
        schemaVersion: SCHEMA_VERSION, id: 'gtceu:macerator/raw_copper', type: 'gtceu:macerator',
        machine: 'gtceu:lv_macerator', tier: 'LV', euPerTick: 2, durationTicks: 200,
        inputs: [{ item: 'gtceu:raw_copper', count: 1, chance: 1 }],
        outputs: [{ item: 'gtceu:crushed_copper_ore', count: 2, chance: 1 }],
        fluidInputs: [], fluidOutputs: [], fingerprint: 'sha256:test',
    };
    assert.deepEqual(validateRecipe(r), []);
    const bad = { ...r, durationTicks: 0, outputs: [] };
    assert.ok(validateRecipe(bad).length >= 2);
});

test('quest and coverage shapes', () => {
    assert.deepEqual(validateQuest({
        schemaVersion: SCHEMA_VERSION, id: 'quest:1', provider: 'ftbquests', title: '第一台机器',
        prerequisites: [], tasks: [], rewards: [], status: 'available',
    }), []);
    assert.deepEqual(validateCoverage({
        schemaVersion: SCHEMA_VERSION, fingerprint: 'sha256:test',
        providers: [{ name: 'recipes', supported: 10, referenceTotal: 12, reasons: { recipe_map_unmodeled: 2 } }],
    }), []);
});

test('machine state is validated with slots and progress', () => {
    const m = {
        schemaVersion: SCHEMA_VERSION, fingerprint: 'sha256:test', id: 'gtceu:lv_macerator',
        dimension: 'minecraft:overworld', position: { x: 1, y: 64, z: 2 }, tier: 'LV',
        euStored: 128, euCapacity: 1024, progress: 40, maxProgress: 200, recipeId: 'gtceu:macerator/raw_copper',
        inputs: [{ slot: 0, empty: false, item: item('gtceu:raw_copper', 1) }],
        outputs: [{ slot: 1, empty: true, item: null }],
        fluidInputs: [], fluidOutputs: [], source: 'gtceu',
    };
    assert.deepEqual(validateMachine(m), []);
    assert.ok(validateMachine({ ...m, position: null }).length > 0);
    assert.ok(validateMachine({ ...m, progress: -1 }).length > 0);
});

test('server-authoritative player must be non-OP survival', () => {
    const p = {
        schemaVersion: SCHEMA_VERSION, fingerprint: 'sha256:test', name: 'DaFeiYu', op: false,
        permissionLevel: 0, gameMode: 'survival', position: { x: 0, y: 64, z: 0 },
    };
    assert.deepEqual(validatePlayerAuthority(p), []);
    assert.ok(validatePlayerAuthority({ ...p, op: true, permissionLevel: 2 }).length > 0);
});

test('craft action is whitelisted for machine components', () => {
    const act = { schemaVersion: SCHEMA_VERSION, id: 'c1', kind: 'craft', args: { recipeId: 'minecraft:crafting_table', count: 1 } };
    assert.deepEqual(validateAction(act), []);
    assert.ok(validateAction({ ...act, args: { recipeId: '', count: 0 } }).length >= 2);
});

test('authoritative block and world state', () => {
    const b = {
        schemaVersion: SCHEMA_VERSION, fingerprint: 'sha256:test', dimension: 'minecraft:overworld',
        position: { x: 1, y: 64, z: 2 }, id: 'minecraft:stone', state: {}, source: 'server',
    };
    assert.deepEqual(validateBlock(b), []);
    assert.ok(validateBlock({ ...b, source: 'body' }).length > 0);
    const w = {
        schemaVersion: SCHEMA_VERSION, fingerprint: 'sha256:test', dimension: 'minecraft:overworld',
        timeOfDay: 6000, weather: 'clear', source: 'server',
    };
    assert.deepEqual(validateWorld(w), []);
    assert.ok(validateWorld({ ...w, weather: 'snow' }).length > 0);
});

test('assertValid throws with a readable message', () => {
    assert.throws(() => assertValid(validateAction, { schemaVersion: SCHEMA_VERSION, id: 'x', kind: 'chat', args: {} }, 'action'),
        /action invalid/);
});
