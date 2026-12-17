// In-memory fake GTM body (loopback HTTP + SSE) for offline contract and e2e tests.
//
// This models only the contract-visible surface from contract/CONTRACT.md:
// player identity, inventory, position, world time, one open container menu with a
// menu session, a tiny block map, job lifecycle + evidence, idempotency by action id,
// a persisted job table and a writer token.
//
// It is NOT Minecraft and does not drive a real client:
// - no ticks, no mining time, no GUI screens; goto/baritone goto teleport;
// - reach/tool checks are geometric/id-suffix approximations;
// - every evidence check is `source: 'body'`. A body cannot see the Pack or the
//   server, and must never fabricate a `pack`/`server` check; authoritative
//   acceptance is added by the Brain (`validateAcceptance` in contract/v1).
//
// Topology (contract §0.1): bind loopback only. Body/Brain live on the client host;
// Pack is reached through `ssh -L 38781:127.0.0.1:38781 user@server`. Nothing here
// should ever be exposed on a public interface.

import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { SCHEMA_VERSION, ACTION_KINDS, validateAction } from '../contract/v1/types.mjs';

export const SIMULATOR_VERSION = '0.2.0';
export const LOOPBACK_HOSTS = Object.freeze(['127.0.0.1', 'localhost', '::1']);

const INVENTORY_SLOTS = 36;
const HOTBAR_SLOTS = 9;
const CHEST_SLOTS = 27;
const MENU_PLAYER_START = CHEST_SLOTS; // first player menu slot after the chest slots
const MENU_SLOT_COUNT = CHEST_SLOTS + 36; // 63 slots, same shape as a 9x3 chest menu
const STACK_LIMIT = 64;
const REACH = 6;
const MAX_BODY_BYTES = 1 << 20;
const MAX_EVENT_LOG = 100;
const MAX_RECENT_EVENTS = 10;
const TERMINAL = new Set(['done', 'failed', 'cancelled', 'unknown']);

const IMPLEMENTED_KINDS = new Set([
    'chat', 'goto', 'mine', 'place', 'use_block', 'equip', 'drop', 'pickup',
    'sleep', 'craft', 'container_click', 'container_close', 'baritone', 'wait', 'screenshot',
]);

// Tiny deterministic recipe table: enough to exercise `craft` without a Pack.
// A real body resolves recipe ids from the real crafting menu / recipe book.
const DEFAULT_RECIPES = Object.freeze({
    'minecraft:stick': {
        inputs: [{ id: 'minecraft:oak_planks', count: 2 }],
        output: { id: 'minecraft:stick', count: 4 },
    },
    'minecraft:crafting_table': {
        inputs: [{ id: 'minecraft:oak_planks', count: 4 }],
        output: { id: 'minecraft:crafting_table', count: 1 },
    },
    'minecraft:chest': {
        inputs: [{ id: 'minecraft:oak_planks', count: 8 }],
        output: { id: 'minecraft:chest', count: 1 },
    },
});

const DEFAULT_DROPS = Object.freeze({
    'minecraft:stone': 'minecraft:cobblestone',
    'minecraft:cobblestone': 'minecraft:cobblestone',
    'minecraft:dirt': 'minecraft:dirt',
    'minecraft:grass_block': 'minecraft:dirt',
    'minecraft:oak_log': 'minecraft:oak_log',
    'minecraft:chest': 'minecraft:chest',
    'gtceu:tin_ore': 'gtceu:raw_tin',
    'gtceu:copper_ore': 'gtceu:raw_copper',
});

const TOOL_PATTERN = Object.freeze({ minecraft: 'pickaxe' });

const range = (n) => Array.from({ length: n }, (_, i) => i);
const cloneItem = (item) => (item ? { id: item.id, count: item.count, nbtHash: item.nbtHash ?? null } : null);
const stackOf = (id, count = 1) => ({ id, count, nbtHash: null });
const keyOf = (position) => `${Math.floor(position.x)},${Math.floor(position.y)},${Math.floor(position.z)}`;
const distance = (a, b) => Math.sqrt((a.x - b.x) ** 2 + (a.y - b.y) ** 2 + (a.z - b.z) ** 2);

class SimError extends Error {
    constructor(code, message) {
        super(message);
        this.name = 'SimError';
        this.code = code;
    }
}

class HttpError extends Error {
    constructor(status, code, message) {
        super(message);
        this.name = 'HttpError';
        this.status = status;
        this.code = code;
    }
}

function check(name, ok, source, expected, actual) {
    const out = { name, ok, source };
    if (expected !== undefined) out.expected = expected;
    if (actual !== undefined) out.actual = actual;
    return out;
}

function blockDropFor(id) {
    return DEFAULT_DROPS[id] ?? id;
}

function toolFor(id) {
    if (id.includes('stone') || id.includes('ore') || id.includes('deepslate')) return TOOL_PATTERN.minecraft;
    return null;
}

/**
 * Start an in-memory body.
 * @param {object} options
 * @param {string} options.token required writer token (`x-writer-token`)
 * @param {number} [options.port=0] 0 picks an ephemeral port; use 38780 for a local stand-in
 * @param {string} [options.host='127.0.0.1'] loopback only
 * @param {object} [options.initialState] username/dimension/position/health/food/inventory/blocks/containers
 * @param {object} [options.faults] test hooks: { unknownAfterCommit(action), slowActMs }
 * @param {string} [options.persistPath] job table JSON file; defaults to a unique temp file
 * @returns {Promise<{url: string, close: () => Promise<void>, getState: () => object, persistPath: string, debug: object}>}
 */
export async function createSimulator(options = {}) {
    const {
        token,
        port = 0,
        host = '127.0.0.1',
        initialState = {},
        faults = {},
        persistPath = path.join(os.tmpdir(), `gtm-body-jobs-${process.pid}-${randomUUID().slice(0, 8)}.json`),
    } = options || {};

    if (typeof token !== 'string' || token.trim() === '') {
        throw new TypeError('createSimulator: token must be a non-empty string');
    }
    if (!LOOPBACK_HOSTS.includes(host)) {
        throw new TypeError(`createSimulator: host must be loopback (${LOOPBACK_HOSTS.join(', ')}), got ${host}`);
    }
    if (typeof persistPath !== 'string' || persistPath === '') {
        throw new TypeError('createSimulator: persistPath must be a file path');
    }
    if (initialState.op === true) {
        throw new TypeError('createSimulator: the simulated body is a non-OP survival player only');
    }
    if (initialState.permissionLevel !== undefined && initialState.permissionLevel >= 2) {
        throw new TypeError('createSimulator: permissionLevel must be < 2 (non-OP)');
    }
    if (initialState.gameMode !== undefined && initialState.gameMode !== 'survival') {
        throw new TypeError('createSimulator: gameMode must be survival');
    }

    const unknownJobIds = new Set(faults.unknownJobIds ?? []);
    const slowActMs = Number.isInteger(faults.slowActMs) ? faults.slowActMs : 0;
    const unknownAfterCommit = typeof faults.unknownAfterCommit === 'function' ? faults.unknownAfterCommit : null;

    const player = {
        username: initialState.username ?? 'SimBot',
        dimension: initialState.dimension ?? 'minecraft:overworld',
        position: { x: 0, y: 64, z: 0 },
        yaw: 0,
        pitch: 0,
        health: initialState.health ?? 20,
        food: initialState.food ?? 20,
        saturation: 5,
        oxygen: 300,
        permissionLevel: 0,
        connected: initialState.connected ?? true,
        op: false,
        gameMode: 'survival',
        onGround: true,
    };
    if (initialState.position) {
        player.position = {
            x: Number(initialState.position.x) || 0,
            y: Number(initialState.position.y) || 0,
            z: Number(initialState.position.z) || 0,
        };
    }

    const worldState = {
        timeOfDay: Number.isInteger(initialState.timeOfDay) ? initialState.timeOfDay : 6000,
        weather: ['clear', 'rain', 'thunder'].includes(initialState.weather) ? initialState.weather : 'clear',
    };

    const inventory = new Map(); // player inventory slot 0..35 -> item
    let selectedSlot = 0;

    const seedInventory = initialState.inventory ?? [
        { slot: 0, item: { id: 'minecraft:iron_pickaxe', count: 1 } },
        { slot: 1, item: { id: 'minecraft:stone', count: 16 } },
        { slot: 9, item: { id: 'gtceu:raw_copper', count: 32 } },
        { slot: 10, item: { id: 'minecraft:bread', count: 4 } },
        { slot: 11, item: { id: 'minecraft:oak_planks', count: 8 } },
    ];
    for (const entry of seedInventory) {
        const slot = entry.slot;
        if (!Number.isInteger(slot) || slot < 0 || slot >= INVENTORY_SLOTS) {
            throw new RangeError(`createSimulator: inventory slot out of range: ${entry.slot}`);
        }
        inventory.set(slot, cloneItem(entry.item));
    }

    const blocks = new Map(); // "x,y,z" -> { id, tool, drop }
    const seedBlocks = initialState.blocks ?? [
        { position: { x: 1, y: 64, z: 0 }, id: 'minecraft:stone' },
        { position: { x: 2, y: 64, z: 0 }, id: 'minecraft:chest' },
        { position: { x: 3, y: 64, z: 0 }, id: 'minecraft:dirt' },
    ];
    for (const block of seedBlocks) {
        const key = keyOf(block.position);
        blocks.set(key, { id: block.id, tool: toolFor(block.id), drop: blockDropFor(block.id) });
    }

    const containers = new Map(); // key -> { type, title, items: Map(slot -> item) }
    const seedContainers = initialState.containers ?? {
        '2,64,0': {
            type: 'minecraft:chest',
            title: 'Chest',
            items: [{ slot: 0, item: { id: 'gtceu:raw_copper', count: 32 } }],
        },
    };
    for (const [key, def] of Object.entries(seedContainers)) {
        const items = new Map();
        for (const entry of def.items ?? []) {
            if (!Number.isInteger(entry.slot) || entry.slot < 0 || entry.slot >= CHEST_SLOTS) {
                throw new RangeError(`createSimulator: container slot out of range: ${entry.slot}`);
            }
            items.set(entry.slot, cloneItem(entry.item));
        }
        containers.set(key, {
            type: def.type ?? 'minecraft:chest',
            title: def.title ?? 'Chest',
            items,
        });
    }

    const recipes = new Map(); // recipe id -> { inputs, output }
    for (const [id, def] of Object.entries(initialState.recipes ?? DEFAULT_RECIPES)) {
        recipes.set(id, {
            inputs: (def.inputs ?? []).map((input) => ({ id: input.id, count: input.count ?? 1 })),
            output: { id: def.output.id, count: def.output.count ?? 1 },
        });
    }

    const dropped = [];
    const jobs = new Map();
    const listeners = new Set();
    const eventLog = [];
    let eventSeq = 0;
    let menuSeq = 0;
    let container = null; // { key, session }
    let cursor = null; // stack held by the menu cursor
    let baritoneActive = false;
    let closed = false;
    let listening = false;

    const fingerprint = 'sha256:' + createHash('sha256')
        .update(JSON.stringify({
            username: player.username,
            dimension: player.dimension,
            blocks: [...blocks.keys()].sort(),
            inventory: seedInventory,
            simulator: SIMULATOR_VERSION,
        }))
        .digest('hex')
        .slice(0, 40);

    // ---------------------------------------------------------------- persistence

    function serializeJob(job) {
        return {
            id: job.id,
            kind: job.kind,
            args: job.args,
            expect: job.expect ?? null,
            status: job.status,
            createdAt: job.createdAt,
            updatedAt: job.updatedAt,
            startedAt: job.startedAt ?? null,
            finishedAt: job.finishedAt ?? null,
            attempts: job.attempts ?? 1,
            duplicates: job.duplicates ?? 0,
            evidence: job.evidence ?? null,
            error: job.error ?? null,
        };
    }

    function persistNow() {
        const payload = {
            schemaVersion: SCHEMA_VERSION,
            fingerprint,
            savedAt: new Date().toISOString(),
            jobs: [...jobs.values()].map(serializeJob),
        };
        const dir = path.dirname(persistPath);
        fs.mkdirSync(dir, { recursive: true });
        const tmp = `${persistPath}.tmp`;
        fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
        fs.renameSync(tmp, persistPath);
    }

    function loadJobs() {
        if (!fs.existsSync(persistPath)) return;
        let raw;
        try {
            raw = JSON.parse(fs.readFileSync(persistPath, 'utf8'));
        } catch (err) {
            throw new TypeError(`createSimulator: cannot read job table ${persistPath}: ${err.message}`);
        }
        if (!raw || !Array.isArray(raw.jobs)) {
            throw new TypeError(`createSimulator: job table ${persistPath} has no jobs array`);
        }
        let normalized = false;
        for (const record of raw.jobs) {
            if (!record || typeof record.id !== 'string') continue;
            const job = { ...record };
            if (!TERMINAL.has(job.status)) {
                // A restart cannot know whether the physical action happened.
                // Keep it for id reconciliation and refuse to replay it.
                job.status = 'unknown';
                job.updatedAt = Date.now();
                job.finishedAt = job.updatedAt;
                job.error = { code: 'result_unknown', message: 'body restarted before the job reached a terminal state' };
                normalized = true;
            }
            jobs.set(job.id, job);
        }
        if (normalized) persistNow();
    }

    function saveOrFail(job) {
        try {
            persistNow();
            return null;
        } catch (err) {
            job.status = 'failed';
            job.error = { code: 'persist_failed', message: `cannot persist job table: ${err.message}` };
            job.updatedAt = Date.now();
            job.finishedAt = job.updatedAt;
            emitJob(job);
            return err;
        }
    }

    // ---------------------------------------------------------------- events / SSE

    function nextEvent(type, payload = {}) {
        if (closed) return null;
        eventSeq += 1;
        const event = {
            schemaVersion: SCHEMA_VERSION,
            id: `evt_${eventSeq}`,
            type,
            seq: eventSeq,
            at: new Date().toISOString(),
            ...payload,
        };
        eventLog.push(event);
        if (eventLog.length > MAX_EVENT_LOG) eventLog.shift();
        return event;
    }

    function frameOf(event) {
        return `id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
    }

    function emit(type, payload = {}) {
        const event = nextEvent(type, payload);
        if (!event) return null;
        const frame = frameOf(event);
        for (const res of listeners) {
            try {
                res.write(frame);
            } catch {
                listeners.delete(res);
            }
        }
        return event;
    }

    function emitJob(job) {
        emit('job', { job: { id: job.id, kind: job.kind, status: job.status } });
    }

    // ---------------------------------------------------------------- state shapes

    function slotEntry(slot, item) {
        return { slot, empty: !item, item: item ? cloneItem(item) : null };
    }

    function inventorySlots() {
        return range(INVENTORY_SLOTS).map((slot) => slotEntry(slot, inventory.get(slot) ?? null));
    }

    function containerPayload() {
        if (!container) return null;
        const def = containers.get(container.key);
        return {
            id: `${def.type}@${container.key}`,
            session: container.session,
            type: def.type,
            title: def.title,
            slots: range(CHEST_SLOTS).map((i) => slotEntry(i, def.items.get(i) ?? null)),
            playerSlots: range(36).map((i) => MENU_PLAYER_START + i),
        };
    }

    function nearbyBlocks(radius = 16) {
        const out = [];
        for (const [key, entry] of blocks) {
            const [x, y, z] = key.split(',').map(Number);
            const d = distance(player.position, { x, y, z });
            if (d <= radius) out.push({ position: { x, y, z }, id: entry.id, distance: Math.round(d * 100) / 100 });
        }
        out.sort((a, b) => a.distance - b.distance || a.position.x - b.position.x || a.position.z - b.position.z);
        return out.slice(0, 64);
    }

    function buildState() {
        return {
            schemaVersion: SCHEMA_VERSION,
            fingerprint,
            body: {
                username: player.username,
                connected: player.connected,
                op: player.op,
                permissionLevel: player.permissionLevel,
                dimension: player.dimension,
                position: { ...player.position },
                yaw: player.yaw,
                pitch: player.pitch,
                health: player.health,
                food: player.food,
                saturation: player.saturation,
                oxygen: player.oxygen,
                gameMode: player.gameMode,
                onGround: player.onGround,
            },
            world: { timeOfDay: worldState.timeOfDay, weather: worldState.weather },
            inventory: {
                selectedSlot,
                slots: inventorySlots(),
            },
            container: containerPayload(),
            nearby: { blocks: nearbyBlocks(), entities: [] },
            machines: [],
            events: eventLog.slice(-MAX_RECENT_EVENTS).map((event) => ({ ...event })),
        };
    }

    function snapshot() {
        return {
            position: { ...player.position },
            selectedSlot,
            heldItem: cloneItem(inventory.get(selectedSlot) ?? null),
            cursor: cloneItem(cursor),
            inventory: [...inventory.entries()]
                .sort((a, b) => a[0] - b[0])
                .map(([slot, item]) => ({ slot, item: cloneItem(item) })),
            container: container
                ? {
                    id: `${containers.get(container.key).type}@${container.key}`,
                    session: container.session,
                    slots: [...containers.get(container.key).items.entries()]
                        .sort((a, b) => a[0] - b[0])
                        .map(([slot, item]) => ({ slot, item: cloneItem(item) })),
                }
                : null,
            world: { ...worldState },
            bars: { baritoneActive },
        };
    }

    // ---------------------------------------------------------------- inventory helpers

    function countItem(id) {
        let total = 0;
        for (const item of inventory.values()) {
            if (item && item.id === id) total += item.count;
        }
        return total;
    }

    function findSlot(id) {
        for (let slot = 0; slot < INVENTORY_SLOTS; slot += 1) {
            const item = inventory.get(slot);
            if (item && item.id === id) return slot;
        }
        return -1;
    }

    function hasTool(tool) {
        for (const item of inventory.values()) {
            if (item && item.id.endsWith(tool)) return true;
        }
        return false;
    }

    function takeItem(id, count) {
        let left = count;
        for (let slot = 0; slot < INVENTORY_SLOTS && left > 0; slot += 1) {
            const item = inventory.get(slot);
            if (!item || item.id !== id) continue;
            const taken = Math.min(item.count, left);
            left -= taken;
            if (item.count - taken > 0) inventory.set(slot, { ...item, count: item.count - taken });
            else inventory.delete(slot);
        }
        return count - left;
    }

    // Main inventory first, hotbar last (same order as a real PlayerInventory add).
    const PLAYER_INSERT_ORDER = [
        ...Array.from({ length: INVENTORY_SLOTS - HOTBAR_SLOTS }, (_, i) => i + HOTBAR_SLOTS),
        ...range(HOTBAR_SLOTS),
    ];

    function insertStack(region, item) {
        const order = region === 'container'
            ? range(CHEST_SLOTS)
            : PLAYER_INSERT_ORDER;
        const get = (index) => (region === 'container'
            ? containers.get(container.key).items.get(index) ?? null
            : inventory.get(index) ?? null);
        const set = (index, value) => {
            if (region === 'container') {
                if (value) containers.get(container.key).items.set(index, value);
                else containers.get(container.key).items.delete(index);
            } else if (value) inventory.set(index, value);
            else inventory.delete(index);
        };

        let remaining = item.count;
        for (const index of order) {
            if (remaining === 0) break;
            const current = get(index);
            if (!current || current.id !== item.id || (current.nbtHash ?? null) !== (item.nbtHash ?? null)) continue;
            const space = STACK_LIMIT - current.count;
            if (space <= 0) continue;
            const moved = Math.min(space, remaining);
            set(index, { ...current, count: current.count + moved });
            remaining -= moved;
        }
        for (const index of order) {
            if (remaining === 0) break;
            if (get(index)) continue;
            const moved = Math.min(STACK_LIMIT, remaining);
            set(index, { id: item.id, count: moved, nbtHash: item.nbtHash ?? null });
            remaining -= moved;
        }
        return remaining;
    }

    function dropToGround(id, count) {
        dropped.push({ id, count, position: { ...player.position }, at: Date.now() });
    }

    // ---------------------------------------------------------------- container menu

    function menuStore(menuSlot) {
        if (menuSlot < CHEST_SLOTS) return { kind: 'container', index: menuSlot };
        const rel = menuSlot - MENU_PLAYER_START; // 0..35
        return { kind: 'player', index: rel < 27 ? rel + HOTBAR_SLOTS : rel - 27 };
    }

    function getMenuStack(store) {
        if (store.kind === 'container') return containers.get(container.key).items.get(store.index) ?? null;
        return inventory.get(store.index) ?? null;
    }

    function setMenuStack(store, item) {
        if (store.kind === 'container') {
            const items = containers.get(container.key).items;
            if (item) items.set(store.index, item);
            else items.delete(store.index);
            return;
        }
        if (item) inventory.set(store.index, item);
        else inventory.delete(store.index);
    }

    function openContainer(key) {
        const def = containers.get(key);
        if (!def) throw new SimError('unsupported', `block ${blocks.get(key)?.id ?? key} has no container GUI in the simulator`);
        menuSeq += 1;
        container = { key, session: `menu-${menuSeq}` };
        cursor = null;
        emit('container_open', { id: `${def.type}@${key}`, session: container.session, title: def.title });
        return container.session;
    }

    function closeContainer() {
        const session = container?.session ?? null;
        if (cursor) {
            const leftover = insertStack('player', cursor);
            if (leftover > 0) dropToGround(cursor.id, leftover);
            cursor = null;
        }
        container = null;
        if (session) emit('container_close', { session });
        return session;
    }

    function quickMove(store) {
        const item = getMenuStack(store);
        if (!item) throw new SimError('invalid_args', 'slot is empty');
        const targetRegion = store.kind === 'container' ? 'player' : 'container';
        const leftover = insertStack(targetRegion, item);
        setMenuStack(store, leftover > 0 ? { ...item, count: leftover } : null);
    }

    function pickup(store, button = 0) {
        const item = getMenuStack(store);
        if (!cursor) {
            if (!item) return;
            cursor = cloneItem(item);
            setMenuStack(store, null);
            return;
        }
        if (button === 1) {
            // Right click with a held stack places exactly one item.
            if (!item) {
                setMenuStack(store, { ...cursor, count: 1 });
                cursor = cursor.count > 1 ? { ...cursor, count: cursor.count - 1 } : null;
                return;
            }
            const same = item.id === cursor.id && (item.nbtHash ?? null) === (cursor.nbtHash ?? null);
            if (!same) throw new SimError('invalid_args', 'right click with a held stack needs an empty or matching slot');
            if (item.count >= STACK_LIMIT) throw new SimError('invalid_args', 'target slot is full');
            setMenuStack(store, { ...item, count: item.count + 1 });
            cursor = cursor.count > 1 ? { ...cursor, count: cursor.count - 1 } : null;
            return;
        }
        if (!item) {
            setMenuStack(store, cloneItem(cursor));
            cursor = null;
            return;
        }
        const same = item.id === cursor.id && (item.nbtHash ?? null) === (cursor.nbtHash ?? null);
        if (same) {
            const space = STACK_LIMIT - item.count;
            const moved = Math.min(space, cursor.count);
            if (moved > 0) {
                setMenuStack(store, { ...item, count: item.count + moved });
                cursor = cursor.count - moved > 0 ? { ...cursor, count: cursor.count - moved } : null;
            }
            return;
        }
        setMenuStack(store, cloneItem(cursor));
        cursor = cloneItem(item);
    }

    function throwFrom(store, count) {
        if (cursor) {
            const taken = Math.min(count, cursor.count);
            dropToGround(cursor.id, taken);
            cursor = cursor.count - taken > 0 ? { ...cursor, count: cursor.count - taken } : null;
            return;
        }
        const item = getMenuStack(store);
        if (!item) throw new SimError('invalid_args', 'slot is empty');
        const taken = Math.min(count, item.count);
        dropToGround(item.id, taken);
        setMenuStack(store, item.count - taken > 0 ? { ...item, count: item.count - taken } : null);
    }

    function swapHotbar(store, hotbarIndex) {
        if (store.kind !== 'player') throw new SimError('unsupported', 'swap only supports player-side menu slots in the simulator');
        const target = Math.max(0, Math.min(HOTBAR_SLOTS - 1, hotbarIndex ?? selectedSlot));
        if (target === store.index) return;
        const a = inventory.get(store.index) ?? null;
        const b = inventory.get(target) ?? null;
        if (b) inventory.set(store.index, b);
        else inventory.delete(store.index);
        if (a) inventory.set(target, a);
        else inventory.delete(target);
    }

    function pickupAll(store) {
        const item = getMenuStack(store) ?? cursor;
        if (!item) throw new SimError('invalid_args', 'nothing to collect');
        const source = store.kind === 'container' ? 'container' : 'player';
        const target = source === 'container' ? 'player' : 'container';
        const indexes = source === 'container' ? range(CHEST_SLOTS) : range(INVENTORY_SLOTS);
        let moved = 0;
        for (const index of indexes) {
            const other = source === 'container'
                ? { kind: 'container', index }
                : { kind: 'player', index };
            const stack = getMenuStack(other);
            if (!stack || stack.id !== item.id) continue;
            const leftover = insertStack(target, stack);
            if (leftover === stack.count) continue;
            moved += stack.count - leftover;
            setMenuStack(other, leftover > 0 ? { ...stack, count: leftover } : null);
        }
        if (moved === 0) throw new SimError('invalid_args', `nothing moved for ${item.id}`);
    }

    function applyClick(store, clickType, args) {
        switch (clickType) {
            case 'pickup':
                return pickup(store, args.button ?? 0);
            case 'quick_move':
                return quickMove(store);
            case 'swap':
                return swapHotbar(store, args.hotbarIndex);
            case 'throw':
                return throwFrom(store, 1);
            case 'pickup_all':
                return pickupAll(store);
            case 'quick_craft':
                throw new SimError('unsupported', 'quick_craft needs a crafting grid the simulator does not model');
            default:
                throw new SimError('invalid_args', `unknown clickType ${clickType}`);
        }
    }

    // ---------------------------------------------------------------- actions

    function actChat(job) {
        const text = job.args.text;
        if (typeof text !== 'string' || text.length === 0 || text.startsWith('/')) {
            throw new SimError('invalid_args', 'chat text must be non-empty and must not start with /');
        }
        emit('chat', { username: player.username, text });
        return { checks: [check('chat_emitted', true, 'body', text, text)] };
    }

    function actGoto(job) {
        const target = job.args.position;
        const from = { ...player.position };
        player.position = { x: target.x, y: target.y, z: target.z };
        return {
            checks: [check('arrived', true, 'body', target, { ...player.position })],
            result: { from, to: { ...player.position } },
        };
    }

    function actMine(job) {
        const position = job.args.position;
        const key = keyOf(position);
        if (distance(player.position, position) > REACH) {
            throw new SimError('out_of_reach', `mine target ${key} is farther than ${REACH} blocks`);
        }
        const entry = blocks.get(key);
        if (!entry || entry.id === 'minecraft:air') throw new SimError('invalid_args', `no block at ${key}`);
        if (entry.tool && !hasTool(entry.tool)) throw new SimError('missing_item', `mining ${entry.id} needs a ${entry.tool}`);
        const before = countItem(entry.drop);
        blocks.delete(key);
        const leftover = insertStack('player', stackOf(entry.drop, 1));
        if (leftover > 0) dropToGround(entry.drop, leftover);
        const after = countItem(entry.drop);
        return {
            checks: [
                check('block_air', true, 'body', 'minecraft:air', { position: key, was: entry.id }),
                check('inventory_delta', after > before || leftover > 0, 'body', before, after),
            ],
            result: { block: entry.id, drop: entry.drop },
        };
    }

    function actPlace(job) {
        const { position, item } = job.args;
        const key = keyOf(position);
        if (distance(player.position, position) > REACH) {
            throw new SimError('out_of_reach', `place target ${key} is farther than ${REACH} blocks`);
        }
        if (blocks.has(key)) throw new SimError('invalid_args', `target ${key} is occupied by ${blocks.get(key).id}`);
        if (countItem(item) < 1) throw new SimError('missing_item', `no ${item} in inventory`);
        takeItem(item, 1);
        blocks.set(key, { id: item, tool: toolFor(item), drop: blockDropFor(item) });
        if (item === 'minecraft:chest' && !containers.has(key)) {
            containers.set(key, { type: item, title: 'Chest', items: new Map() });
        }
        return {
            checks: [
                check('block_present', true, 'body', item, blocks.get(key).id),
                check('item_consumed', true, 'body', 1, { item, remaining: countItem(item) }),
            ],
            result: { position: key, item },
        };
    }

    function actUseBlock(job) {
        const position = job.args.position;
        const key = keyOf(position);
        if (distance(player.position, position) > REACH) {
            throw new SimError('out_of_reach', `use_block target ${key} is farther than ${REACH} blocks`);
        }
        const entry = blocks.get(key);
        if (!entry) throw new SimError('invalid_args', `no block at ${key}`);
        const session = openContainer(key);
        return {
            checks: [
                check('menu_session', true, 'body', { block: entry.id }, { session }),
                check('container_visible', true, 'body', session, session),
            ],
            result: { session, block: entry.id },
        };
    }

    function actContainerClick(job) {
        if (!container) throw new SimError('no_container', 'no container is open');
        const { slot, session, clickType = 'pickup', times = 1 } = job.args;
        if (session !== container.session) {
            throw new SimError('stale_container', `session ${session} is not the open menu (${container.session})`);
        }
        if (!Number.isInteger(slot) || slot < 0 || slot >= MENU_SLOT_COUNT) {
            throw new SimError('invalid_args', `slot ${slot} is not part of an 9x3 chest menu`);
        }
        const store = menuStore(slot);
        const before = cloneItem(getMenuStack(store));
        let applied = 0;
        for (let i = 0; i < times; i += 1) {
            try {
                applyClick(store, clickType, job.args);
                applied += 1;
            } catch (err) {
                if (applied > 0 && err instanceof SimError) break;
                throw err;
            }
        }
        const after = cloneItem(getMenuStack(store));
        return {
            checks: [
                check('session_current', true, 'body', container.session, session),
                check('clicks_applied', applied > 0, 'body', times, applied),
                check('slot_state', true, 'body', before ?? 'empty', { after: after ?? 'empty', index: slot, clickType }),
            ],
            result: { slot, clickType, applied, before, after },
        };
    }

    function actContainerClose(job) {
        if (!container) throw new SimError('no_container', 'no container is open');
        if (job.args.session !== undefined && job.args.session !== container.session) {
            throw new SimError('stale_container', `session ${job.args.session} is not the open menu (${container.session})`);
        }
        const session = closeContainer();
        return {
            checks: [
                check('menu_closed', true, 'body', 'open', 'closed'),
                check('session_retired', true, 'body', session, 'retired'),
            ],
            result: { session },
        };
    }

    function actEquip(job) {
        const { item } = job.args;
        const slot = findSlot(item);
        if (slot < 0) throw new SimError('missing_item', `no ${item} in inventory`);
        if (slot >= HOTBAR_SLOTS) {
            const held = inventory.get(selectedSlot) ?? null;
            const picked = inventory.get(slot) ?? null;
            if (held) inventory.set(slot, held);
            else inventory.delete(slot);
            if (picked) inventory.set(selectedSlot, picked);
            else inventory.delete(selectedSlot);
        } else {
            selectedSlot = slot;
        }
        const held = inventory.get(selectedSlot) ?? null;
        return {
            checks: [
                check('held_item', held?.id === item, 'body', item, held?.id ?? 'air'),
                check('selected_slot', true, 'body', selectedSlot, selectedSlot),
            ],
            result: { item, slot: selectedSlot },
        };
    }

    function actDrop(job) {
        const { item, count = 1 } = job.args;
        const available = countItem(item);
        if (available < count) throw new SimError('missing_item', `wanted to drop ${count} ${item}, have ${available}`);
        takeItem(item, count);
        dropToGround(item, count);
        return {
            checks: [
                check('inventory_after_drop', true, 'body', available - count, countItem(item)),
                check('dropped_entity', true, 'body', count, { item, at: { ...player.position } }),
            ],
            result: { item, count },
        };
    }

    function actPickup(job) {
        const radius = job.args.radius ?? REACH;
        let best = -1;
        let bestDistance = Infinity;
        dropped.forEach((entry, index) => {
            const d = distance(player.position, entry.position);
            if (d <= radius && d < bestDistance) {
                best = index;
                bestDistance = d;
            }
        });
        if (best < 0) throw new SimError('missing_item', 'no dropped item in range');
        const entry = dropped[best];
        const leftover = insertStack('player', stackOf(entry.id, entry.count));
        if (leftover === entry.count) throw new SimError('invalid_args', 'inventory has no room for the pickup');
        if (leftover > 0) dropped[best] = { ...entry, count: leftover };
        else dropped.splice(best, 1);
        return {
            checks: [
                check('picked_up', true, 'body', entry.count, { item: entry.id, added: entry.count - leftover }),
                check('inventory_count', true, 'body', countItem(entry.id), countItem(entry.id)),
            ],
            result: { item: entry.id, count: entry.count - leftover },
        };
    }

    function actCraft(job) {
        const { recipeId, count } = job.args;
        const recipe = recipes.get(recipeId);
        if (!recipe) throw new SimError('unsupported', `recipe ${recipeId} is not in the simulator recipe table`);
        const times = count;
        const required = new Map();
        for (const input of recipe.inputs) {
            required.set(input.id, (required.get(input.id) ?? 0) + input.count * times);
        }
        for (const [id, need] of required) {
            if (countItem(id) < need) {
                throw new SimError('missing_item', `crafting ${recipeId} needs ${need} ${id}, have ${countItem(id)}`);
            }
        }
        for (const [id, need] of required) takeItem(id, need);
        const produced = recipe.output.count * times;
        const leftover = insertStack('player', stackOf(recipe.output.id, produced));
        if (leftover > 0) dropToGround(recipe.output.id, leftover);
        return {
            checks: [
                check('recipe_known', true, 'body', recipeId, recipeId),
                check('inputs_consumed', true, 'body',
                    Object.fromEntries(required),
                    Object.fromEntries([...required.keys()].map((id) => [id, countItem(id)]))),
                check('outputs_added', produced > leftover, 'body',
                    { item: recipe.output.id, count: produced },
                    { item: recipe.output.id, count: produced - leftover, inventory: countItem(recipe.output.id) }),
            ],
            result: { recipeId, times, output: { id: recipe.output.id, count: produced - leftover } },
        };
    }

    function actSleep(job) {
        worldState.timeOfDay = 0;
        return {
            checks: [
                check('time_of_day', true, 'body', 'night', worldState.timeOfDay),
                check('slept', true, 'body', 'sleep', 'done'),
            ],
            result: { position: { ...player.position } },
        };
    }

    function actBaritone(job) {
        const { command, position } = job.args;
        if (command === 'stop' || command === 'cancel') {
            baritoneActive = false;
            return {
                checks: [
                    check('baritone_stopped', true, 'body', command, 'stopped'),
                    check('position_after_stop', true, 'body', { ...player.position }, { ...player.position }),
                ],
                result: { command },
            };
        }
        if (command === 'goto') {
            player.position = { x: position.x, y: position.y, z: position.z };
            baritoneActive = true;
            return {
                checks: [check('baritone_goto', true, 'body', position, { ...player.position })],
                result: { command, to: { ...player.position } },
            };
        }
        throw new SimError('unsupported', `baritone ${command} is not modelled by the simulator`);
    }

    function actWait(job) {
        const ms = job.args.ms ?? 0;
        return (async () => {
            if (ms > 0) await waitCancellable(ms, job);
            return {
                checks: [check(job.cancelled ? 'wait_cancelled' : 'waited', true, 'body', ms, ms)],
                result: { ms },
            };
        })();
    }

    function actScreenshot(job) {
        const label = job.args.label ?? 'screenshot';
        const file = path.join(os.tmpdir(), 'gtm-sim', `${label}-${job.id}.png`);
        return {
            checks: [check('screenshot_path', true, 'body', 'local file only', file)],
            result: { path: file },
        };
    }

    const EXECUTORS = {
        chat: actChat,
        goto: actGoto,
        mine: actMine,
        place: actPlace,
        use_block: actUseBlock,
        equip: actEquip,
        drop: actDrop,
        pickup: actPickup,
        craft: actCraft,
        sleep: actSleep,
        baritone: actBaritone,
        container_click: actContainerClick,
        container_close: actContainerClose,
        wait: actWait,
        screenshot: actScreenshot,
    };

    // ---------------------------------------------------------------- job lifecycle

    function waitCancellable(ms, job) {
        return new Promise((resolve) => {
            const timer = setTimeout(done, ms);
            function done() {
                clearTimeout(timer);
                if (job.wake === done) job.wake = null;
                resolve();
            }
            job.wake = done;
        });
    }

    function jobPayload(job) {
        const out = {
            schemaVersion: SCHEMA_VERSION,
            id: job.id,
            kind: job.kind,
            status: job.status,
            args: job.args,
            expect: job.expect ?? null,
            createdAt: job.createdAt,
            updatedAt: job.updatedAt,
            attempts: job.attempts ?? 1,
            evidence: job.evidence ?? null,
            error: job.error ?? null,
        };
        if (job.result !== undefined) out.result = job.result;
        return out;
    }

    function createJob(action) {
        const now = Date.now();
        return {
            id: action.id,
            kind: action.kind,
            args: action.args,
            expect: action.expect ?? null,
            status: 'accepted',
            createdAt: now,
            updatedAt: now,
            startedAt: null,
            finishedAt: null,
            attempts: 0,
            duplicates: 0,
            evidence: null,
            error: null,
            cancelled: false,
            wake: null,
            result: undefined,
        };
    }

    function canonicalJson(value) {
        if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
        if (value && typeof value === 'object') {
            const keys = Object.keys(value).sort();
            return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
        }
        return JSON.stringify(value ?? null);
    }

    // Contract §7.2: the idempotency key is the id, but a reused id with a
    // different kind/args is a conflict, not a replay. Comparing argsHash stops
    // a resumed step from silently receiving the result of a different click.
    function argsHashOf(record) {
        return 'sha256:' + createHash('sha256')
            .update(canonicalJson({ kind: record.kind, args: record.args ?? null }))
            .digest('hex');
    }

    function submit(action) {
        const existing = jobs.get(action.id);
        if (existing) {
            if (argsHashOf(existing) !== argsHashOf(action)) {
                throw new HttpError(400, 'invalid_args', `job ${action.id} already exists with different kind/args; refusing to replay`);
            }
            existing.duplicates = (existing.duplicates ?? 0) + 1;
            emitJob(existing);
            try {
                persistNow();
            } catch {
                // Duplicate accounting only; the job itself is already persisted.
            }
            return { duplicate: true, job: existing };
        }
        const job = createJob(action);
        jobs.set(job.id, job);
        try {
            persistNow();
        } catch (err) {
            jobs.delete(job.id);
            throw new HttpError(500, 'persist_failed', `cannot persist the job table: ${err.message}`);
        }
        emitJob(job);
        setImmediate(() => {
            void runJob(job).catch((err) => {
                job.status = 'failed';
                job.error = { code: 'internal', message: String(err?.message ?? err) };
                job.updatedAt = Date.now();
                job.finishedAt = job.updatedAt;
                emitJob(job);
            });
        });
        return { duplicate: false, job };
    }

    async function runJob(job) {
        if (closed || job.status !== 'accepted') return;
        job.status = 'running';
        job.startedAt = Date.now();
        job.updatedAt = job.startedAt;
        job.attempts = (job.attempts ?? 0) + 1;
        if (saveOrFail(job)) return;
        emitJob(job);

        const before = snapshot();
        let outcome;
        try {
            outcome = await EXECUTORS[job.kind](job);
        } catch (err) {
            outcome = {
                ok: false,
                error: {
                    code: err instanceof SimError ? err.code : 'internal',
                    message: String(err?.message ?? err),
                },
                checks: [check('rejected', false, 'body', job.kind, String(err?.message ?? err))],
            };
        }
        // A closed body must not finalize: the persisted record stays non-terminal
        // and is reconciled as `unknown` on the next start.
        if (closed) return;
        if (job.status === 'cancelled') {
            job.evidence = { before, after: snapshot(), checks: outcome?.checks ?? [check('cancelled', true, 'body', 'cancel', 'cancelled')] };
            job.finishedAt = Date.now();
            job.updatedAt = job.finishedAt;
            saveOrFail(job);
            return;
        }

        const after = snapshot();
        const checks = Array.isArray(outcome?.checks) && outcome.checks.length
            ? outcome.checks
            : [check('executed', true, 'body', job.kind, job.kind)];

        if (outcome?.ok === false) {
            job.status = 'failed';
            job.error = outcome?.error ?? { code: 'failed', message: 'action failed' };
            job.evidence = { before, after, checks };
        } else if (unknownJobIds.has(job.id) || (unknownAfterCommit && unknownAfterCommit(job))) {
            job.status = 'unknown';
            job.error = { code: 'result_unknown', message: 'fault injected: the result was lost after the action may have been applied' };
            job.evidence = { before, after, checks };
        } else {
            job.status = 'done';
            job.error = null;
            job.evidence = { before, after, checks };
        }
        if (outcome?.result !== undefined) job.result = outcome.result;
        job.finishedAt = Date.now();
        job.updatedAt = job.finishedAt;
        saveOrFail(job);
        emitJob(job);
    }

    function cancelJob(id) {
        const job = jobs.get(id);
        if (!job) throw new HttpError(404, 'unknown_job', `no job ${id}`);
        if (!TERMINAL.has(job.status)) {
            job.cancelled = true;
            job.status = 'cancelled';
            job.updatedAt = Date.now();
            job.finishedAt = job.updatedAt;
            job.wake?.();
            emitJob(job);
            saveOrFail(job);
        }
        return job;
    }

    // ---------------------------------------------------------------- http helpers

    function sendJson(res, status, payload) {
        if (res.writableEnded) return;
        const body = JSON.stringify(payload);
        res.writeHead(status, {
            'content-type': 'application/json; charset=utf-8',
            'content-length': Buffer.byteLength(body),
            'cache-control': 'no-store',
        });
        res.end(body);
    }

    function reject(res, status, code, message) {
        return sendJson(res, status, { ok: false, error: { code, message } });
    }

    async function readJson(req) {
        const chunks = [];
        let size = 0;
        for await (const chunk of req) {
            size += chunk.length;
            if (size > MAX_BODY_BYTES) throw new HttpError(413, 'invalid_args', 'request body too large');
            chunks.push(chunk);
        }
        const text = Buffer.concat(chunks).toString('utf8');
        if (!text.trim()) return {};
        try {
            return JSON.parse(text);
        } catch {
            throw new HttpError(400, 'invalid_args', 'request body is not valid JSON');
        }
    }

    function requireToken(req) {
        const got = req.headers['x-writer-token'];
        if (typeof got !== 'string' || got.length !== token.length) {
            throw new HttpError(403, 'writer_token', 'missing or invalid x-writer-token');
        }
        let diff = 0;
        for (let i = 0; i < got.length; i += 1) diff |= got.charCodeAt(i) ^ token.charCodeAt(i);
        if (diff !== 0) throw new HttpError(403, 'writer_token', 'missing or invalid x-writer-token');
    }

    function healthPayload() {
        return {
            schemaVersion: SCHEMA_VERSION,
            ok: true,
            mod: 'gtm-body-simulator',
            modVersion: SIMULATOR_VERSION,
            minecraft: '1.20.1',
            forge: '47.2.0',
            fingerprint,
            body: {
                username: player.username,
                connected: player.connected,
                op: player.op,
                permissionLevel: player.permissionLevel,
                gameMode: player.gameMode,
                dimension: player.dimension,
            },
            containerSession: container?.session ?? null,
            jobs: jobs.size,
            uptimeMs: Date.now() - startedAt,
        };
    }

    function acceptPreconditions(action) {
        if (!player.connected) return { code: 'not_connected', message: `${player.username} is not connected` };
        if (!IMPLEMENTED_KINDS.has(action.kind)) {
            return { code: 'unsupported', message: `kind ${action.kind} is not implemented by the simulator` };
        }
        if (action.kind === 'container_click') {
            if (!container) return { code: 'no_container', message: 'no container is open' };
            if (action.args.session !== container.session) {
                return { code: 'stale_container', message: `session ${action.args.session} is stale; the open menu is ${container.session}` };
            }
        }
        if (action.kind === 'container_close' && action.args.session !== undefined && container && action.args.session !== container.session) {
            return { code: 'stale_container', message: `session ${action.args.session} is stale; the open menu is ${container.session}` };
        }
        return null;
    }

    async function handleAct(req, res) {
        requireToken(req);
        const action = await readJson(req);
        if (!action || typeof action !== 'object' || Array.isArray(action)) {
            return reject(res, 400, 'invalid_args', 'action must be a JSON object');
        }
        if (!ACTION_KINDS.includes(action.kind)) {
            return reject(res, 400, 'unsupported', `kind ${String(action.kind)} is not in the v1 whitelist`);
        }
        const errors = validateAction(action);
        if (errors.length) return reject(res, 400, 'invalid_args', errors.join('; '));

        const existing = jobs.get(action.id);
        if (existing) {
            submit(action);
            if (slowActMs > 0) await delay(slowActMs);
            return sendJson(res, 200, { ok: true, job: jobPayload(existing), duplicate: true });
        }

        const precondition = acceptPreconditions(action);
        if (precondition) {
            const status = precondition.code === 'stale_container' ? 409 : precondition.code === 'writer_token' ? 403 : 400;
            return reject(res, status, precondition.code, precondition.message);
        }

        const { job } = submit(action);
        const queued = jobPayload(job);
        if (slowActMs > 0) await delay(slowActMs);
        return sendJson(res, 200, { ok: true, job: queued });
    }

    async function handleChat(req, res) {
        requireToken(req);
        const payload = await readJson(req);
        const text = payload?.text;
        const id = typeof payload?.id === 'string' && payload.id.length > 0 ? payload.id : `chat_${randomUUID()}`;
        const action = { schemaVersion: SCHEMA_VERSION, id, kind: 'chat', args: { text } };
        const errors = validateAction(action);
        if (errors.length) return reject(res, 400, 'invalid_args', errors.join('; '));

        const existing = jobs.get(id);
        if (existing) {
            submit(action);
            return sendJson(res, 200, { ok: true, job: jobPayload(existing), duplicate: true });
        }
        const precondition = acceptPreconditions(action);
        if (precondition) return reject(res, 400, precondition.code, precondition.message);

        const { job } = submit(action);
        // Chat is cheap and synchronous in the simulator, so wait for the terminal state.
        while (!TERMINAL.has(job.status) && !closed) await delay(2);
        return sendJson(res, 200, { ok: true, job: jobPayload(job) });
    }

    async function handleCancel(req, res) {
        requireToken(req);
        const payload = await readJson(req);
        const id = payload?.id;
        if (typeof id !== 'string' || id.length === 0) {
            return reject(res, 400, 'invalid_args', 'cancel.args.id is required');
        }
        const job = cancelJob(id);
        return sendJson(res, 200, { ok: true, job: jobPayload(job) });
    }

    function handleEvents(req, res) {
        res.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-cache, no-transform',
            connection: 'keep-alive',
            'x-accel-buffering': 'no',
        });
        res.write(': gtm-body-simulator\n\n');

        const lastEventId = Number.parseInt(String(req.headers['last-event-id'] ?? ''), 10);
        if (Number.isInteger(lastEventId) && lastEventId > 0) {
            for (const event of eventLog) {
                if (event.seq <= lastEventId) continue;
                try {
                    res.write(frameOf(event));
                } catch {
                    break;
                }
            }
        }
        // `hello` is addressed to this client only; emitting it would also fan it
        // out to every other subscriber and duplicate their hello frames.
        const hello = nextEvent('hello', {
            username: player.username,
            fingerprint,
            containerSession: container?.session ?? null,
        });
        if (hello) {
            try {
                res.write(frameOf(hello));
            } catch {
                // client vanished between replay and hello
            }
        }
        listeners.add(res);
        const cleanup = () => listeners.delete(res);
        req.on('close', cleanup);
        req.on('error', cleanup);
        res.on('close', cleanup);
    }

    async function route(req, res) {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        const pathname = url.pathname;

        if (req.method === 'GET' && pathname === '/health') return sendJson(res, 200, healthPayload());
        if (req.method === 'GET' && pathname === '/state') return sendJson(res, 200, buildState());
        if (req.method === 'GET' && pathname === '/events') return handleEvents(req, res);
        if (req.method === 'POST' && pathname === '/act') return handleAct(req, res);
        if (req.method === 'POST' && pathname === '/chat') return handleChat(req, res);
        if (req.method === 'POST' && pathname === '/cancel') return handleCancel(req, res);
        if (req.method === 'GET' && pathname.startsWith('/job/')) {
            const id = decodeURIComponent(pathname.slice('/job/'.length));
            const job = jobs.get(id);
            if (!job) return reject(res, 404, 'unknown_job', `no job ${id}`);
            return sendJson(res, 200, { ok: true, job: jobPayload(job) });
        }
        return reject(res, 404, 'not_found', `no route ${req.method} ${pathname}`);
    }

    function delay(ms) {
        return new Promise((resolve) => setTimeout(resolve, ms));
    }

    // ---------------------------------------------------------------- boot

    const startedAt = Date.now();
    loadJobs();

    const server = http.createServer((req, res) => {
        route(req, res).catch((err) => {
            if (err instanceof HttpError) {
                reject(res, err.status, err.code, err.message);
                return;
            }
            reject(res, 500, 'internal', String(err?.message ?? err));
        });
    });

    await new Promise((resolve, rejectListen) => {
        const onError = (err) => rejectListen(err);
        server.once('error', onError);
        server.listen(port, host, () => {
            server.removeListener('error', onError);
            listening = true;
            resolve();
        });
    });

    const address = server.address();
    const url = `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${address.port}`;
    const heartbeat = setInterval(() => {
        for (const res of listeners) {
            try {
                res.write(': ping\n\n');
            } catch {
                listeners.delete(res);
            }
        }
    }, 15000);
    heartbeat.unref?.();

    async function close() {
        if (closed) return;
        closed = true;
        clearInterval(heartbeat);
        for (const job of jobs.values()) {
            job.wake?.();
            job.cancelled = true;
        }
        for (const res of listeners) {
            try {
                res.end();
            } catch {
                // already gone
            }
        }
        listeners.clear();
        await new Promise((resolve) => {
            server.close(() => resolve());
            server.closeAllConnections?.();
        });
        listening = false;
    }

    return {
        url,
        close,
        getState: buildState,
        persistPath,
        debug: {
            jobs: () => [...jobs.values()].map((job) => ({
                id: job.id,
                kind: job.kind,
                status: job.status,
                attempts: job.attempts ?? 0,
                duplicates: job.duplicates ?? 0,
            })),
            blockAt: (position) => blocks.get(keyOf(position))?.id ?? 'minecraft:air',
            containerItems: (key) => {
                const def = containers.get(key);
                return def ? [...def.items.entries()].map(([slot, item]) => ({ slot, item: cloneItem(item) })) : null;
            },
            setContainerItem: (key, slot, item) => {
                const def = containers.get(key);
                if (!def) throw new RangeError(`no container at ${key}`);
                if (!Number.isInteger(slot) || slot < 0 || slot >= CHEST_SLOTS) throw new RangeError(`container slot out of range: ${slot}`);
                if (item) def.items.set(slot, cloneItem(item));
                else def.items.delete(slot);
            },
            containerSession: () => container?.session ?? null,
            dropped: () => dropped.map((entry) => ({ id: entry.id, count: entry.count })),
            listening: () => listening,
            events: () => eventLog.map((event) => ({ id: event.id, type: event.type, seq: event.seq })),
        },
    };
}
