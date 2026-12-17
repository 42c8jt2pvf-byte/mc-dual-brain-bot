// GT Modern typed skills (M1).
//
// Rules taken from contract/CONTRACT.md:
//   1. Writes go through the real player entry points (block use + container
//      clicks carrying the current menu `session`). No /give, no creative, no
//      direct BlockEntity writes.
//   2. Every body action carries a job id; an `unknown` job must be reconciled
//      by the caller instead of replayed; a stale menu session must be refused.
//   3. verify() reads the real inventory / container slots / machine state
//      (Pack first) and every check is `{name, ok, source: 'body'|'pack'|'server'}`.
//      A text "ok" from the body is never enough.
//
// ctx contract (injected by the runtime, never built here):
//   ctx.state()                 -> gtm.v1 state snapshot (body/inventory/container/machines)
//   ctx.body.act(action)        -> { ok:true, job:{id,status} } | { ok:false, error:{code,message} }
//   ctx.body.job(id)            -> { id, status, evidence?, error? }
//   ctx.pack.machine(position)  -> machine snapshot (validateMachine shape, authoritative)
//   ctx.pack.recipe(id)         -> recipe snapshot (validateRecipe shape)
//   ctx.pack.quest(id)          -> quest snapshot (optional, falls back to ctx.pack.quests())
//   ctx.sleep(ms)               -> promise
//
// Authoritative reads: Pack `/machine` is preferred for verify; state.machines
// is used only when the Pack adapter cannot answer (per contract it is the
// same Pack data the Body happened to cache). `/server` and `/players` are not
// consumed by M1 skills yet; the runtime may attach them to event evidence.
//
// Slot numbering: `args.slot` is an AbstractContainerMenu slot index (the same
// numbering container_click accepts). Machine `inputs`/`outputs` slot numbers
// are assumed to line up with the machine menu's slots, which GT machine menus
// satisfy by listing machine slots first; this is a M1 assumption to pin down
// against a real GTCEu GUI.

import { validateMachine, validateRecipe, validateQuest } from '../contract/v1/types.mjs';
import { isFurnaceRecipe } from './recipe_kinds.mjs';

export const SCHEMA_VERSION = 'gtm.v1';

/** GTCEu voltage tiers in EU/t. Tier names are the ones used by recipes. */
export const VOLTAGE_TIERS = Object.freeze({
    ULV: 8, LV: 32, MV: 128, HV: 512, EV: 2048,
    IV: 8192, LUV: 32768, ZPM: 131072, UV: 524288, UHV: 2097152,
});

/** Max block distance for a real player to click a machine GUI. */
export const MAX_REACH = 5;
/** gt_open_machine may first walk to the machine, but not across the map. */
export const MAX_APPROACH = 32;
/** Machine/quest polling interval; never drives the LLM loop. */
export const POLL_MS = 500;
/** Job status polling interval. */
export const JOB_POLL_MS = 200;

/** container_click mouse buttons as ints (contract: button 0..2). */
export const CLICK_LEFT = 0;
export const CLICK_RIGHT = 1;

const UNTIL_KINDS = Object.freeze(['progress_complete', 'output_ready', 'idle']);
const QUEST_STATUSES = Object.freeze(['locked', 'available', 'active', 'completed']);

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isStr = (v, min = 1, max = 256) => typeof v === 'string' && v.length >= min && v.length <= max;
const isInt = (v) => Number.isInteger(v);
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const firstNum = (...values) => {
    for (const v of values) {
        const n = num(v);
        if (n !== null) return n;
    }
    return null;
};

/** Normalize {x,y,z} to integers, or null when it is not a block position. */
export function pos(value) {
    if (!isObj(value)) return null;
    const { x, y, z } = value;
    if (!isInt(x) || !isInt(y) || !isInt(z)) return null;
    return { x, y, z };
}

export function samePos(a, b) {
    return isObj(a) && isObj(b) && a.x === b.x && a.y === b.y && a.z === b.z;
}

export function distance(a, b) {
    if (!isObj(a) || !isObj(b)) return Infinity;
    return Math.hypot((a.x || 0) - (b.x || 0), (a.y || 0) - (b.y || 0), (a.z || 0) - (b.z || 0));
}

export function fmtPos(p) {
    const v = pos(p);
    return v ? `${v.x},${v.y},${v.z}` : '未知坐标';
}

/** Item identity is id + optional nbtHash (count never participates). */
export function itemRef(value) {
    if (typeof value === 'string' && value.trim()) return { id: value.trim(), nbtHash: null };
    if (isObj(value) && isStr(value.id, 1, 160)) {
        const nbtHash = typeof value.nbtHash === 'string' && value.nbtHash ? value.nbtHash : null;
        return { id: value.id, nbtHash };
    }
    return null;
}

/** True when `have` satisfies `wanted`. A wanted nbtHash must match exactly. */
export function sameItem(wanted, have) {
    if (!wanted || !have) return false;
    if (wanted.id !== have.id) return false;
    if (!wanted.nbtHash) return true;
    return have.nbtHash === wanted.nbtHash;
}

/** Tier name or numeric GT tier index (0 = ULV) to EU/t. */
export function tierVoltage(tier) {
    if (typeof tier === 'string') {
        const key = tier.trim().toUpperCase();
        if (VOLTAGE_TIERS[key] !== undefined) return VOLTAGE_TIERS[key];
        const asNum = Number(key);
        if (isInt(asNum)) return tierVoltage(asNum);
        return null;
    }
    if (isInt(tier) && tier >= 0 && tier <= 14) return 8 * (2 ** tier);
    return null;
}

// ---------------------------------------------------------------------------
// Simplified JSON-schema validation (type/properties/required/enum/min/max).
// ---------------------------------------------------------------------------

export function validateArgs(schema, value, path = 'args') {
    const errors = [];
    const type = schema?.type;
    const matches = (t) => {
        if (t === 'object') return isObj(value);
        if (t === 'array') return Array.isArray(value);
        if (t === 'integer') return isInt(value);
        if (t === 'number') return typeof value === 'number' && Number.isFinite(value);
        if (t === 'string') return typeof value === 'string';
        if (t === 'boolean') return typeof value === 'boolean';
        return true;
    };
    if (type && !matches(type)) {
        errors.push(`${path} 必须是 ${type}`);
        return errors;
    }
    if (type === 'object') {
        for (const key of schema.required || []) {
            if (value[key] === undefined || value[key] === null || value[key] === '') {
                errors.push(`${path}.${key} 必填`);
            }
        }
        for (const [key, child] of Object.entries(schema.properties || {})) {
            if (value[key] !== undefined && value[key] !== null) {
                errors.push(...validateArgs(child, value[key], `${path}.${key}`));
            }
        }
        if (schema.additionalProperties === false) {
            for (const key of Object.keys(value)) {
                if (!(key in (schema.properties || {}))) errors.push(`${path}.${key} 不允许`);
            }
        }
    }
    if (type === 'array') {
        if (schema.minItems !== undefined && value.length < schema.minItems) {
            errors.push(`${path} 至少 ${schema.minItems} 项`);
        }
        if (schema.maxItems !== undefined && value.length > schema.maxItems) {
            errors.push(`${path} 最多 ${schema.maxItems} 项`);
        }
        const items = schema.items;
        if (Array.isArray(value) && items) {
            value.forEach((v, i) => errors.push(...validateArgs(items, v, `${path}[${i}]`)));
        }
    }
    if (schema.enum && !schema.enum.includes(value)) {
        errors.push(`${path} 必须是 ${schema.enum.join('/')} 之一`);
    }
    if (typeof value === 'number') {
        if (schema.minimum !== undefined && value < schema.minimum) errors.push(`${path} 不能小于 ${schema.minimum}`);
        if (schema.maximum !== undefined && value > schema.maximum) errors.push(`${path} 不能大于 ${schema.maximum}`);
    }
    if (typeof value === 'string' && schema.maxLength && value.length > schema.maxLength) {
        errors.push(`${path} 太长`);
    }
    return errors;
}

export function firstError(schema, value, path = 'args') {
    const errors = validateArgs(schema, value, path);
    return errors.length ? errors[0] : null;
}

// ---------------------------------------------------------------------------
// State readers. Everything below only reads snapshots; nothing mutates a
// BlockEntity or world state directly.
// ---------------------------------------------------------------------------

function checkStateShape(state) {
    if (!isObj(state)) return '没有 state 快照，无法执行';
    if (state.schemaVersion !== SCHEMA_VERSION) return `state.schemaVersion 不是 ${SCHEMA_VERSION}，拒绝使用`;
    return null;
}

function checkBody(state) {
    const shape = checkStateShape(state);
    if (shape) return shape;
    if (!isObj(state.body)) return 'state 里没有 body 段';
    if (state.body.connected !== true) return '身体未连接';
    if (state.body.op === true || (isInt(state.body.permissionLevel) && state.body.permissionLevel >= 2)) {
        return '玩家是 OP/权限等级过高，拒绝执行（不做 OP/创造动作）';
    }
    if (state.body.gameMode !== 'survival') return `当前游戏模式是 ${state.body.gameMode || '未知'}，拒绝执行（不做创造/OP 动作）`;
    if (!pos(state.body.position)) return '读不到玩家当前位置';
    return null;
}

function checkReach(state, position, limit = MAX_REACH) {
    const me = pos(state?.body?.position);
    const target = pos(position);
    if (!me || !target) return '坐标无效，无法计算距离';
    const d = distance(me, target);
    if (d > limit) return `距离目标 ${d.toFixed(1)} 格，超过交互上限 ${limit} 格`;
    return null;
}

export function inventoryCount(state, item) {
    const ref = itemRef(item);
    if (!ref) return 0;
    let total = 0;
    for (const slot of state?.inventory?.slots || []) {
        if (!slot || slot.empty === true || !slot.item) continue;
        if (sameItem(ref, slot.item)) total += Number(slot.item.count) || 0;
    }
    return total;
}

/**
 * Count an item on the player side. With a container open the menu slots are
 * the only clickable truth, so prefer container.playerSlots over raw inventory
 * slot numbers.
 */
export function playerItemCount(state, item) {
    const ref = itemRef(item);
    if (!ref) return 0;
    const playerSlots = state?.container?.playerSlots;
    const slots = state?.container?.slots;
    if (Array.isArray(playerSlots) && playerSlots.length && Array.isArray(slots)) {
        let total = 0;
        let matched = 0;
        for (const slot of slots) {
            if (!slot || !playerSlots.includes(slot.slot)) continue;
            matched++;
            if (slot.empty === true || !slot.item) continue;
            if (sameItem(ref, slot.item)) total += Number(slot.item.count) || 0;
        }
        // A partial adapter (e.g. the simulator) may expose only container
        // slots while keeping the player inventory separate. Fall back to the
        // inventory shape rather than pretending the player has nothing.
        if (matched > 0) return total;
    }
    return inventoryCount(state, ref);
}

export function containerSlot(state, index) {
    const slots = state?.container?.slots;
    if (!Array.isArray(slots) || !isInt(index)) return null;
    return slots.find((s) => isObj(s) && s.slot === index) || null;
}

export function isPlayerSideSlot(state, index) {
    const playerSlots = state?.container?.playerSlots;
    return Array.isArray(playerSlots) && playerSlots.includes(index);
}

/** Clickable player-side slots (menu indices) that hold the wanted item. */
export function playerSlotsWithItem(state, item) {
    const ref = itemRef(item);
    const out = [];
    if (!ref) return out;
    const playerSlots = state?.container?.playerSlots;
    const slots = state?.container?.slots;
    const filtered = Array.isArray(playerSlots) && playerSlots.length && Array.isArray(slots)
        ? slots.filter((s) => playerSlots.includes(s?.slot))
        : [];
    const list = filtered.length
        ? filtered
        : (state?.inventory?.slots || []).map((s) => ({ ...s, slot: menuSlotForInventorySlot(state, s?.slot) }));
    for (const slot of list) {
        if (!slot || slot.empty === true || !slot.item) continue;
        if (sameItem(ref, slot.item)) out.push({ slot: slot.slot, item: slot.item });
    }
    return out;
}

/** Map an inventory slot (0..35) onto the open menu's player-slot index. */
function menuSlotForInventorySlot(state, inventorySlot) {
    const playerSlots = state?.container?.playerSlots;
    if (!Array.isArray(playerSlots) || playerSlots.length !== 36) return inventorySlot;
    if (!isInt(inventorySlot) || inventorySlot < 0 || inventorySlot > 35) return inventorySlot;
    const index = inventorySlot <= 8 ? 27 + inventorySlot : inventorySlot - 9;
    return playerSlots[index] ?? inventorySlot;
}

/** First empty player-side slot (menu index) or null when the bag is full. */
export function firstEmptyPlayerSlot(state) {
    const playerSlots = state?.container?.playerSlots;
    if (Array.isArray(playerSlots) && playerSlots.length) {
        let found = false;
        for (const index of playerSlots) {
            const entry = containerSlot(state, index);
            if (entry) {
                found = true;
                if (entry.empty === true) return index;
            }
        }
        if (found) return null;
    }
    const empty = (state?.inventory?.slots || []).find((s) => s?.empty === true);
    return empty ? menuSlotForInventorySlot(state, empty.slot) : null;
}

/** Match a container id like `gtceu:lv_macerator@10,64,5` to a block position. */
export function containerMatchesPosition(container, position) {
    if (!isObj(container)) return false;
    const target = pos(position);
    if (!target) return false;
    if (samePos(container.position, target)) return true;
    const id = typeof container.id === 'string' ? container.id : '';
    const at = id.lastIndexOf('@');
    if (at < 0) return false;
    const coords = id.slice(at + 1).split(',').map((s) => Number(s.trim()));
    if (coords.length !== 3 || coords.some((n) => !Number.isFinite(n))) return false;
    return samePos({ x: coords[0], y: coords[1], z: coords[2] }, target);
}

/** Current menu session id; clicks without it must be refused. */
export function containerSession(state) {
    const session = state?.container?.session;
    return isStr(session, 1, 64) ? session : null;
}

function requireOpenContainer(state, position) {
    if (!isObj(state?.container)) return '机器容器未打开：请先执行 gt_open_machine';
    if (!containerMatchesPosition(state.container, position)) {
        return `当前打开的是另一个容器（${state.container.id || state.container.title || '未知'}），不是目标机器`;
    }
    if (!containerSession(state)) return '容器缺少 session（菜单会话号），拒绝点击';
    return null;
}

export function findMachineInState(state, position) {
    const target = pos(position);
    if (!target) return null;
    for (const machine of state?.machines || []) {
        if (samePos(machine?.position, target)) return machine;
    }
    return null;
}

/** First contract error of a machine snapshot, or null. */
export function machineShapeError(machine) {
    const errors = validateMachine(machine);
    return errors.length ? errors[0] : null;
}

/**
 * M1 has no machine-ownership field in the Pack schema. Refuse to start on a
 * machine that is visibly busy or already holds items: otherwise another
 * player's input/output can be mistaken for ours.
 */
export function machineIdleError(machine) {
    if (!isObj(machine)) return '机器不可读';
    const status = String(machine.status ?? '').toLowerCase();
    if (status && !['idle', 'off', 'ready', 'none'].includes(status)) {
        return `机器状态 "${machine.status}" 不是空闲，M1 拒绝与其它任务共用机器`;
    }
    const progress = Number(machine.progress);
    const max = Number(machine.maxProgress);
    if (Number.isFinite(progress) && progress > 0
        && (!Number.isFinite(max) || max <= 0 || progress < max)) {
        return `机器仍在加工（progress ${progress}/${machine.maxProgress}），M1 拒绝开工`;
    }
    const occupied = [...(machine.inputs || []), ...(machine.outputs || [])]
        .filter((slot) => slot && slot.empty !== true && slot.item);
    if (occupied.length > 0) {
        return `机器输入/输出槽已有 ${occupied.length} 个物品，M1 拒绝与其它任务共用机器`;
    }
    return null;
}

/**
 * Authoritative machine read: Pack `/machine` only. The body's `state.machines`
 * is a hint and must never be relabeled as Pack evidence (CONTRACT §3.1).
 */
export async function machineProof(ctx, position, dimension = null) {
    if (typeof ctx?.pack?.machine !== 'function') {
        return { machine: null, source: null, error: 'pack_unavailable' };
    }
    try {
        const query = dimension ? { ...position, dimension } : position;
        const machine = await ctx.pack.machine(query);
        if (isObj(machine) && samePos(machine.position, position)) {
            if (dimension && machine.dimension && machine.dimension !== dimension) {
                return { machine: null, source: 'pack', error: `dimension_mismatch:${machine.dimension}!=${dimension}` };
            }
            return { machine, source: 'pack' };
        }
        return { machine: null, source: 'pack', error: 'machine_not_found' };
    } catch (err) {
        return { machine: null, source: 'pack', error: `pack_error:${err?.message || err}` };
    }
}

/** Machine snapshot or null (alias kept small for readability in skills). */
export async function readMachine(ctx, position, dimension = null) {
    const proof = await machineProof(ctx, position, dimension);
    return proof.machine;
}

/** Normalize power fields from validateMachine shape (top-level euStored). */
export function machinePower(machine) {
    const power = isObj(machine?.power) ? machine.power : {};
    const energy = isObj(machine?.energy) ? machine.energy : {};
    const steam = isObj(machine?.steam) ? machine.steam : {};
    return {
        voltage: firstNum(power.voltage, power.maxVoltage, machine?.voltage, machine?.maxVoltage),
        amperage: firstNum(power.amperage, machine?.amperage),
        energyStored: firstNum(machine?.euStored, power.energyStored, power.euStored, energy.stored),
        energyCapacity: firstNum(machine?.euCapacity, power.energyCapacity, power.euCapacity, energy.capacity),
        steamStored: firstNum(machine?.steamStored, power.steamStored, steam.stored),
        steamCapacity: firstNum(machine?.steamCapacity, power.steamCapacity, steam.capacity),
        exploded: caseFlag(machine?.exploded) || power.exploded === true,
    };
}

function caseFlag(value) {
    return value === true || value === 'exploded';
}

/** Normalize progress from validateMachine shape (`progress`/`maxProgress`). */
export function machineProgress(machine) {
    const current = firstNum(machine?.progress, machine?.progressCurrent);
    const total = firstNum(machine?.maxProgress, machine?.progressTotal, machine?.durationTicks);
    const percent = current !== null && total !== null && total > 0
        ? Math.max(0, Math.min(1, current / total))
        : firstNum(machine?.percent);
    const active = typeof machine?.active === 'boolean'
        ? machine.active
        : machine?.status === 'running' || (current !== null && total !== null && total > 0 && current > 0 && current < total);
    return { current, total, percent, active, status: machine?.status ?? null };
}

export function machineOutputItems(machine) {
    const out = [];
    for (const entry of machine?.outputs || []) {
        if (!entry || entry.empty === true || !entry.item) continue;
        out.push({ slot: entry.slot, item: entry.item });
    }
    return out;
}

/** Total count of one item inside a machine slot list. */
export function machineItemCount(machine, section, item) {
    const ref = itemRef(item);
    if (!ref) return 0;
    let total = 0;
    for (const entry of machine?.[section] || []) {
        if (!entry || entry.empty === true || !entry.item) continue;
        if (sameItem(ref, entry.item)) total += Number(entry.item.count) || 0;
    }
    return total;
}

// ---------------------------------------------------------------------------
// Job plumbing: every action gets an id, and results are polled to a terminal
// status. `unknown` is reported as a failure so callers reconcile first.
// ---------------------------------------------------------------------------

let jobSeq = 0;

export function createJobId(kind = 'act') {
    jobSeq += 1;
    return `gt_${kind}_${Date.now().toString(36)}_${jobSeq}`;
}

async function awaitJob(ctx, action, { jobTimeoutMs, signal, pollMs } = {}) {
    const timeout = Math.max(1, Number(jobTimeoutMs) || 30000);
    const step = Math.max(1, Number(pollMs) || JOB_POLL_MS);
    if (typeof ctx?.body?.job !== 'function') {
        return {
            ok: false,
            job: { id: action.id, status: 'unknown' },
            code: 'no_job_endpoint',
            reason: 'body 没有 job()，无法确认动作是否结束（不接受 accepted 冒充 done）',
        };
    }
    let waited = 0;
    let last = null;
    while (waited <= timeout) {
        if (signal?.aborted) return { ok: false, job: last, code: 'cancelled', reason: '动作等待被取消' };
        try {
            last = await ctx.body.job(action.id);
        } catch (err) {
            return { ok: false, job: last, code: 'job_query', reason: `查询 job 失败：${err?.message || err}` };
        }
        const status = last?.status;
        if (status === 'done') return { ok: true, job: last };
        if (status === 'failed') {
            const code = last?.error?.code || 'failed';
            return { ok: false, job: last, code, reason: `job 失败（${code}）：${last?.error?.message || '没有原因'}` };
        }
        if (status === 'cancelled') return { ok: false, job: last, code: 'cancelled', reason: 'job 已取消（已发生的动作不回滚）' };
        if (status === 'unknown') return { ok: false, job: last, code: 'unknown', reason: 'job 结果未知，需先读 state 对账，不能重放' };
        await ctx.sleep(step);
        waited += step;
    }
    return {
        ok: false,
        job: last,
        code: 'timeout',
        reason: `job 在 ${timeout}ms 内没有结束（最后状态 ${last?.status || 'unknown'}）`,
    };
}

/**
 * Submit one whitelisted body action with a fresh job id and wait for its
 * terminal job state. Returns a normalized result, never throws for body
 * rejections.
 */
export async function submitAction(ctx, kind, args, opts = {}) {
    if (opts.signal?.aborted) {
        return { ok: false, action: null, code: 'cancelled', reason: '已取消，未提交动作' };
    }
    // The orchestrator injects a stable id per (mission, cursor, step, sequence)
    // so a pause/resume retry hits the body's idempotency table instead of
    // replaying clicks. Standalone skill use keeps the time-based id.
    const id = typeof ctx?.nextJobId === 'function' ? ctx.nextJobId(kind) : createJobId(kind);
    const action = {
        schemaVersion: SCHEMA_VERSION,
        id,
        kind,
        args,
        timeoutMs: opts.timeoutMs ?? 30000,
    };
    if (opts.expect) action.expect = opts.expect;
    let res;
    try {
        res = await ctx.body.act(action);
    } catch (err) {
        return { ok: false, action, code: 'body_error', reason: `body 调用失败：${err?.message || err}` };
    }
    if (!res || res.ok !== true) {
        const code = res?.error?.code || 'rejected';
        const message = res?.error?.message || res?.error?.detail || '没有返回原因';
        return { ok: false, action, code, reason: `动作被拒绝（${code}）：${message}` };
    }
    const returnedId = res?.job?.id;
    if (returnedId && returnedId !== action.id) {
        return {
            ok: false,
            action,
            code: 'id_mismatch',
            reason: `body 返回的 job id 与提交不一致（${returnedId} != ${action.id}），拒绝采信`,
        };
    }
    const job = await awaitJob(ctx, action, {
        jobTimeoutMs: opts.jobTimeoutMs ?? opts.timeoutMs,
        signal: opts.signal,
        pollMs: opts.pollMs,
    });
    return {
        ok: job.ok,
        action,
        job: job.job,
        status: job.job?.status,
        code: job.code,
        reason: job.reason,
    };
}

/**
 * Submit one container click bound to the current menu session. A missing or
 * stale session is an explicit failure, never a silent retry with old slots.
 */
export async function submitClick(ctx, click, session, opts = {}) {
    if (!isStr(session, 1, 64)) {
        return { ok: false, action: null, code: 'no_session', reason: '缺少容器 session，拒绝点击（可能不是当前菜单）' };
    }
    const act = await submitAction(ctx, 'container_click', { ...click, session }, opts);
    if (!act.ok && act.code === 'stale_container') {
        act.reason = `容器会话已失效（stale_container），旧槽位不能再用，请重新打开机器 GUI：${act.reason}`;
    }
    return act;
}

function pushJob(result, act) {
    if (act?.action?.id) result.jobIds.push(act.action.id);
    result.jobs.push({
        id: act?.action?.id || null,
        kind: act?.action?.kind || null,
        status: act?.status || (act?.ok ? 'accepted' : 'failed'),
        code: act?.code || null,
    });
}

function mergeJobs(target, source) {
    target.jobIds.push(...(source?.jobIds || []));
    target.jobs.push(...(source?.jobs || []));
}

function mkCheck(name, ok, source, detail) {
    return { name, ok, source, detail };
}

function collectChecks(checks, okReason) {
    const failed = checks.filter((c) => !c.ok);
    return {
        ok: failed.length === 0,
        reason: failed.length ? failed.map((c) => c.detail).join('；') : okReason,
        checks,
    };
}

function emptyResult(reason, extra = {}) {
    return { ok: false, reason, jobIds: [], jobs: [], ...extra };
}

// ---------------------------------------------------------------------------
// Shared skill helpers.
// ---------------------------------------------------------------------------

function positionSchema() {
    return {
        type: 'object',
        properties: {
            x: { type: 'integer' },
            y: { type: 'integer' },
            z: { type: 'integer' },
        },
        required: ['x', 'y', 'z'],
        additionalProperties: false,
    };
}

// ---------------------------------------------------------------------------
// gt_open_machine
// ---------------------------------------------------------------------------

function openMachinePrecheck(state, args) {
    const position = pos(args?.position);
    if (!position) return 'position 必须是整数坐标 {x,y,z}';
    const bodyErr = checkBody(state);
    if (bodyErr) return bodyErr;
    const me = pos(state.body.position);
    if (!me) return '读不到玩家当前位置';
    const d = distance(me, position);
    if (d > MAX_APPROACH) {
        return `距离机器 ${d.toFixed(1)} 格，超过允许接近距离 ${MAX_APPROACH} 格，请先靠近`;
    }
    if (isObj(state.container)) {
        if (containerMatchesPosition(state.container, position)) return null;
        return `当前已打开另一个容器（${state.container.id || state.container.title || '未知'}），请先关闭再打开机器`;
    }
    return null;
}

async function runOpenMachine(ctx, args, { signal } = {}) {
    const position = pos(args?.position);
    const result = emptyResult('', { path: 'open_machine', position });
    const state = await ctx.state();
    const pre = openMachinePrecheck(state, args);
    if (pre) {
        result.reason = pre;
        return result;
    }
    if (containerMatchesPosition(state.container, position)) {
        result.ok = true;
        result.alreadyOpen = true;
        result.containerId = state.container.id || null;
        result.session = containerSession(state);
        result.proof = await machineProof(ctx, position, state?.body?.dimension);
        result.reason = `容器已经打开：${state.container.id || state.container.title || fmtPos(position)}`;
        return result;
    }

    let current = state;
    const me = pos(current.body.position);
    if (!me || distance(me, position) > MAX_REACH) {
        const move = await submitAction(ctx, 'goto', { position, range: 2 }, {
            signal,
            expect: `走到机器 ${fmtPos(position)} 旁`,
            timeoutMs: 60000,
        });
        pushJob(result, move);
        if (!move.ok) {
            result.reason = `走到机器旁失败：${move.reason}`;
            return result;
        }
        current = await ctx.state();
        const now = pos(current?.body?.position);
        if (!now || distance(now, position) > MAX_REACH + 1) {
            result.reason = `走到机器旁后距离仍为 ${now ? distance(now, position).toFixed(1) : '未知'} 格，无法打开 GUI`;
            return result;
        }
    }

    const open = await submitAction(ctx, 'use_block', { position }, {
        signal,
        expect: `打开机器 ${fmtPos(position)} 的 GUI`,
        timeoutMs: 30000,
    });
    pushJob(result, open);
    if (!open.ok) {
        result.reason = `打开机器失败：${open.reason}`;
        return result;
    }

    const waitMs = 5000;
    let waited = 0;
    for (;;) {
        const snapshot = await ctx.state();
        if (containerMatchesPosition(snapshot?.container, position)) {
            result.ok = true;
            result.containerId = snapshot.container.id || null;
            result.session = containerSession(snapshot);
            result.proof = await machineProof(ctx, position, snapshot?.body?.dimension);
            result.reason = `已打开机器容器 ${snapshot.container.id || snapshot.container.title || fmtPos(position)}`;
            return result;
        }
        if (waited >= waitMs) break;
        const step = Math.min(POLL_MS, waitMs - waited);
        await ctx.sleep(step);
        waited += step;
    }
    result.reason = `打开机器后 ${waitMs}ms 内没有读到目标容器（body 没有 container_open 证据）`;
    return result;
}

function openMachineVerify(before, after, args, result) {
    const position = pos(args?.position);
    const checks = [];
    const containerOk = containerMatchesPosition(after?.container, position);
    checks.push(mkCheck(
        'container_open',
        containerOk,
        'body',
        containerOk
            ? `body 已打开目标容器 ${after.container.id || after.container.title || fmtPos(position)}，session=${after.container.session || '缺失'}`
            : `body 没有读到 ${fmtPos(position)} 的容器（container=${after?.container ? after.container.id || 'other' : 'null'}）`,
    ));
    if (containerOk) {
        checks.push(mkCheck(
            'container_session',
            isStr(after.container.session, 1, 64),
            'body',
            isStr(after.container.session, 1, 64) ? `session=${after.container.session}` : '容器缺少 session，后续点击不可用',
        ));
    }

    const proof = result?.proof || null;
    const machine = proof?.source === 'pack' ? proof.machine : null;
    checks.push(mkCheck(
        'machine_authority',
        !!machine && !machineShapeError(machine),
        'pack',
        machine
            ? (machineShapeError(machine) || `Pack 机器 ${machine.id} tier=${machine.tier} @${fmtPos(machine.position)}`)
            : 'Pack 没有返回该机器，无法做权威验收',
    ));

    const jobs = Array.isArray(result?.jobIds) ? result.jobIds : [];
    const jobsOk = jobs.length >= 1 || result?.alreadyOpen === true;
    checks.push(mkCheck(
        'job_recorded',
        jobsOk,
        'body',
        jobsOk ? `动作带 job id：${jobs.join(',') || '已打开（无新动作）'}` : '没有任何带 job id 的动作',
    ));
    checks.push(mkCheck(
        'jobs_done',
        (result?.jobs || []).every((j) => j.status === 'done'),
        'body',
        (result?.jobs || []).every((j) => j.status === 'done') ? '所有 job 都是 done' : '存在未完成的 job',
    ));
    return collectChecks(checks, '机器容器已真实打开');
}

// ---------------------------------------------------------------------------
// gt_insert
// ---------------------------------------------------------------------------

function insertPrecheck(state, args) {
    const position = pos(args?.position);
    if (!position) return 'position 必须是整数坐标 {x,y,z}';
    const ref = itemRef(args?.item);
    if (!ref) return 'item 必须是非空物品 id';
    const count = args?.count;
    if (!isInt(count) || count < 1 || count > 64) return 'count 必须是 1..64 的整数';
    if (!isInt(args?.slot) || args.slot < 0 || args.slot > 399) return 'slot 必须是 0..399 的容器槽位号';
    const bodyErr = checkBody(state);
    if (bodyErr) return bodyErr;
    const reachErr = checkReach(state, position);
    if (reachErr) return reachErr;
    const containerErr = requireOpenContainer(state, position);
    if (containerErr) return containerErr;

    const target = containerSlot(state, args.slot);
    if (!target) return `容器里没有槽位 ${args.slot}（机器 GUI 未刷新或不是该机器的菜单）`;
    if (isPlayerSideSlot(state, args.slot)) return `槽位 ${args.slot} 是玩家背包槽，不是机器输入槽`;
    if (target.empty === false && target.item && !sameItem(ref, target.item)) {
        return `目标槽位 ${args.slot} 已有 ${target.item.id}，与要放入的 ${ref.id} 不同，拒绝混放`;
    }
    const existing = target.empty === false && target.item ? Number(target.item.count) || 0 : 0;
    if (existing + count > 64) {
        return `目标槽位 ${args.slot} 现有 ${existing} 个，放不下 ${count} 个 ${ref.id}（单槽上限 64）`;
    }
    const have = playerItemCount(state, ref);
    if (have < count) return `背包里 ${ref.id} 只有 ${have} 个，不足 ${count}`;
    return null;
}

function planInsertClicks(state, args) {
    const ref = itemRef(args.item);
    const sources = playerSlotsWithItem(state, ref);
    const clicks = [];
    let remaining = Number(args.count);
    let planned = 0;
    for (const source of sources) {
        if (remaining <= 0) break;
        const stack = Number(source.item.count) || 0;
        const take = Math.min(remaining, stack);
        if (take <= 0) continue;
        if (take === stack) {
            clicks.push({ slot: source.slot, clickType: 'pickup', button: CLICK_LEFT });
            clicks.push({ slot: args.slot, clickType: 'pickup', button: CLICK_LEFT });
        } else {
            // Pick the whole stack, right-click the target `take` times (one
            // item per click), then put the remainder back in the source slot.
            clicks.push({ slot: source.slot, clickType: 'pickup', button: CLICK_LEFT });
            clicks.push({ slot: args.slot, clickType: 'pickup', button: CLICK_RIGHT, times: take });
            clicks.push({ slot: source.slot, clickType: 'pickup', button: CLICK_LEFT });
        }
        remaining -= take;
        planned += take;
    }
    return { clicks, remaining, ref, planned };
}

async function runInsert(ctx, args, { signal } = {}) {
    const position = pos(args?.position);
    const result = emptyResult('', { path: 'insert', position, slot: args?.slot });
    const state = await ctx.state();
    const pre = insertPrecheck(state, args);
    if (pre) {
        result.reason = pre;
        return result;
    }
    const session = containerSession(state);
    const plan = planInsertClicks(state, args);
    if (plan.remaining > 0 || !plan.clicks.length) {
        result.reason = `背包里凑不出 ${plan.ref.id} ×${args.count}（还差 ${plan.remaining}）`;
        return result;
    }
    result.clicks = plan.clicks;
    result.item = plan.ref;
    result.session = session;
    result.planned = plan.planned;
    result.proofBefore = await machineProof(ctx, position, state?.body?.dimension);

    for (const [index, click] of plan.clicks.entries()) {
        const act = await submitClick(ctx, click, session, {
            signal,
            expect: `插入 ${plan.ref.id} ×${args.count}（第 ${index + 1}/${plan.clicks.length} 次点击）`,
            timeoutMs: 30000,
        });
        pushJob(result, act);
        if (!act.ok) {
            result.reason = `插入第 ${index + 1} 次点击失败：${act.reason}`;
            return result;
        }
    }

    result.proofAfter = await machineProof(ctx, position, state?.body?.dimension);
    result.ok = true;
    result.reason = `已提交 ${plan.clicks.length} 次真实槽位点击，插入 ${plan.ref.id} ×${args.count}`;
    return result;
}

function insertVerify(before, after, args, result) {
    const position = pos(args?.position);
    const ref = itemRef(args?.item);
    const count = Number(args?.count) || 0;
    const checks = [];

    // Authoritative: Pack machine input slots (or Pack-sourced state.machines).
    const proofAfter = result?.proofAfter?.source === 'pack' ? result.proofAfter.machine : null;
    const proofBefore = result?.proofBefore?.source === 'pack' ? result.proofBefore.machine : null;
    const shape = proofAfter ? machineShapeError(proofAfter) : 'Pack 没有返回该机器';
    if (!proofAfter || machineShapeError(proofAfter)) {
        checks.push(mkCheck('machine_input_slots', false, 'pack', `机器输入槽不可验收：${shape}`));
    } else if (!proofBefore || machineShapeError(proofBefore)) {
        checks.push(mkCheck('machine_input_slots', false, 'pack', '动作前没有 Pack 机器快照，无法计算输入增量'));
    } else {
        const beforeTotal = machineItemCount(proofBefore, 'inputs', ref);
        const afterTotal = machineItemCount(proofAfter, 'inputs', ref);
        checks.push(mkCheck(
            'machine_input_slots',
            afterTotal === beforeTotal + count,
            'pack',
            `Pack 机器输入槽 ${ref.id} ${beforeTotal}->${afterTotal}（期望 +${count}）`,
        ));
    }

    // Body view of the exact target slot (skipped when the GUI already closed).
    const afterTarget = containerSlot(after, args?.slot);
    if (afterTarget) {
        const beforeTarget = containerSlot(before, args?.slot);
        const beforeCount = beforeTarget && beforeTarget.empty === false && beforeTarget.item
            ? Number(beforeTarget.item.count) || 0
            : 0;
        const itemOk = afterTarget.empty === false && sameItem(ref, afterTarget.item);
        const afterCount = itemOk ? Number(afterTarget.item.count) || 0 : 0;
        checks.push(mkCheck(
            'container_slot',
            itemOk && afterCount === beforeCount + count,
            'body',
            itemOk
                ? `body 槽位 ${args.slot} ${afterTarget.item.id} ${beforeCount}->${afterCount}（期望 +${count}）`
                : `body 槽位 ${args.slot} 现在是 ${afterTarget.empty === false ? afterTarget.item?.id : '空'}，没有 ${ref.id}`,
        ));
    }

    const invDelta = playerItemCount(after, ref) - playerItemCount(before, ref);
    checks.push(mkCheck(
        'inventory_delta',
        invDelta === -count,
        'body',
        `body 背包 ${ref.id} 变化 ${invDelta}（期望 -${count}）`,
    ));

    const jobs = Array.isArray(result?.jobIds) ? result.jobIds : [];
    checks.push(mkCheck(
        'job_recorded',
        jobs.length >= 1,
        'body',
        jobs.length ? `动作带 job id：${jobs.join(',')}` : '没有任何带 job id 的动作',
    ));
    return collectChecks(checks, `插入 ${ref.id} ×${count} 已在 Pack 机器槽位与 body 背包中体现`);
}

// ---------------------------------------------------------------------------
// gt_extract
// ---------------------------------------------------------------------------

function extractPrecheck(state, args) {
    const position = pos(args?.position);
    if (!position) return 'position 必须是整数坐标 {x,y,z}';
    const count = args?.count;
    if (!isInt(count) || count < 1 || count > 64) return 'count 必须是 1..64 的整数';
    if (!isInt(args?.slot) || args.slot < 0 || args.slot > 399) return 'slot 必须是 0..399 的容器槽位号';
    const bodyErr = checkBody(state);
    if (bodyErr) return bodyErr;
    const reachErr = checkReach(state, position);
    if (reachErr) return reachErr;
    const containerErr = requireOpenContainer(state, position);
    if (containerErr) return containerErr;

    const target = containerSlot(state, args.slot);
    if (!target || target.empty !== false || !target.item) {
        return `槽位 ${args.slot} 没有可取出的物品`;
    }
    if (isPlayerSideSlot(state, args.slot)) return `槽位 ${args.slot} 是玩家背包槽，不是机器输出槽`;
    const available = Number(target.item.count) || 0;
    if (available < count) return `槽位 ${args.slot} 只有 ${available} 个 ${target.item.id}，不足 ${count}`;
    if (firstEmptyPlayerSlot(state) === null) return '玩家背包没有空槽接住产物';
    return null;
}

async function runExtract(ctx, args, { signal } = {}) {
    const position = pos(args?.position);
    const result = emptyResult('', { path: 'extract', position, slot: args?.slot });
    const state = await ctx.state();
    const pre = extractPrecheck(state, args);
    if (pre) {
        result.reason = pre;
        return result;
    }
    const session = containerSession(state);
    const target = containerSlot(state, args.slot);
    const destination = firstEmptyPlayerSlot(state);
    const stack = Number(target.item.count) || 0;
    const clicks = [];
    if (Number(args.count) === stack) {
        clicks.push({ slot: args.slot, clickType: 'pickup', button: CLICK_LEFT });
        clicks.push({ slot: destination, clickType: 'pickup', button: CLICK_LEFT });
    } else {
        // Take the whole stack, right-click `count` items into the destination,
        // then put the remainder back into the source slot.
        clicks.push({ slot: args.slot, clickType: 'pickup', button: CLICK_LEFT });
        clicks.push({ slot: destination, clickType: 'pickup', button: CLICK_RIGHT, times: Number(args.count) });
        clicks.push({ slot: args.slot, clickType: 'pickup', button: CLICK_LEFT });
    }

    const ref = { id: target.item.id, nbtHash: target.item.nbtHash ?? null };
    result.clicks = clicks;
    result.item = ref;
    result.destination = destination;
    result.session = session;
    result.proofBefore = await machineProof(ctx, position, state?.body?.dimension);

    for (const [index, click] of clicks.entries()) {
        const act = await submitClick(ctx, click, session, {
            signal,
            expect: `取出槽位 ${args.slot} 的 ${ref.id} ×${args.count}（第 ${index + 1}/${clicks.length} 次点击）`,
            timeoutMs: 30000,
        });
        pushJob(result, act);
        if (!act.ok) {
            result.reason = `取出第 ${index + 1} 次点击失败：${act.reason}`;
            return result;
        }
    }

    result.proofAfter = await machineProof(ctx, position, state?.body?.dimension);
    result.ok = true;
    result.reason = `已提交 ${clicks.length} 次真实槽位点击，从槽位 ${args.slot} 取出 ${ref.id} ×${args.count}`;
    return result;
}

function extractVerify(before, after, args, result) {
    const position = pos(args?.position);
    const count = Number(args?.count) || 0;
    const checks = [];

    const proofAfter = result?.proofAfter?.source === 'pack' ? result.proofAfter.machine : null;
    const proofBefore = result?.proofBefore?.source === 'pack' ? result.proofBefore.machine : null;
    const ref = itemRef(result?.item)
        || (() => {
            const slot = containerSlot(before, args?.slot);
            return slot && slot.empty === false && slot.item ? slot.item : null;
        })();
    const shape = proofAfter ? machineShapeError(proofAfter) : 'Pack 没有返回该机器';
    if (!proofAfter || machineShapeError(proofAfter)) {
        checks.push(mkCheck('machine_output_slots', false, 'pack', `机器输出槽不可验收：${shape}`));
    } else if (!proofBefore || machineShapeError(proofBefore) || !ref) {
        checks.push(mkCheck('machine_output_slots', false, 'pack', '动作前缺少 Pack 机器快照或产物身份，无法计算输出增量'));
    } else {
        const beforeTotal = machineItemCount(proofBefore, 'outputs', ref);
        const afterTotal = machineItemCount(proofAfter, 'outputs', ref);
        checks.push(mkCheck(
            'machine_output_slots',
            afterTotal === beforeTotal - count,
            'pack',
            `Pack 机器输出槽 ${ref.id} ${beforeTotal}->${afterTotal}（期望 -${count}）`,
        ));
    }

    const afterTarget = containerSlot(after, args?.slot);
    if (afterTarget) {
        const beforeTarget = containerSlot(before, args?.slot);
        const beforeCount = beforeTarget && beforeTarget.empty === false && beforeTarget.item
            ? Number(beforeTarget.item.count) || 0
            : 0;
        const afterCount = afterTarget.empty === false && afterTarget.item
            ? Number(afterTarget.item.count) || 0
            : 0;
        const itemOk = !ref || afterTarget.empty === true || sameItem(ref, afterTarget.item);
        checks.push(mkCheck(
            'container_slot',
            itemOk && afterCount === beforeCount - count,
            'body',
            `body 输出槽 ${args.slot} ${beforeCount}->${afterCount}（期望 -${count}）`,
        ));
    }

    if (ref) {
        const invDelta = playerItemCount(after, ref) - playerItemCount(before, ref);
        checks.push(mkCheck(
            'inventory_delta',
            invDelta === count,
            'body',
            `body 背包 ${ref.id} 变化 ${invDelta}（期望 +${count}）`,
        ));
    } else {
        checks.push(mkCheck('inventory_delta', false, 'body', '没有产物身份，无法核对背包'));
    }

    const jobs = Array.isArray(result?.jobIds) ? result.jobIds : [];
    checks.push(mkCheck(
        'job_recorded',
        jobs.length >= 1,
        'body',
        jobs.length ? `动作带 job id：${jobs.join(',')}` : '没有任何带 job id 的动作',
    ));
    return collectChecks(checks, `取出 ${ref?.id || '产物'} ×${count} 已在 Pack 机器槽位与 body 背包中体现`);
}

// ---------------------------------------------------------------------------
// gt_wait
// ---------------------------------------------------------------------------

/**
 * Machine predicate used by gt_wait and its verifier.
 * `decidable:false` means the snapshot lacks the field the predicate needs, so
 * waiting longer cannot help and the skill must fail with that reason.
 */
export function waitSatisfied(machine, until) {
    if (!machine) return { ok: false, decidable: false, detail: '没有机器状态' };
    const progress = machineProgress(machine);
    if (until === 'progress_complete') {
        if (progress.current === null || progress.total === null) {
            return { ok: false, decidable: false, detail: '机器没有 progress/maxProgress 字段' };
        }
        if (!(progress.total > 0)) {
            return { ok: false, decidable: false, detail: `机器 maxProgress=${progress.total}，永远无法完成` };
        }
        return {
            ok: progress.current >= progress.total,
            decidable: true,
            detail: `进度 ${progress.current}/${progress.total}`,
        };
    }
    if (until === 'output_ready') {
        const items = machineOutputItems(machine);
        return {
            ok: items.length > 0,
            decidable: true,
            detail: items.length
                ? `输出槽有 ${items.map((i) => `${i.item.id}×${i.item.count}`).join(',')}`
                : '输出槽为空',
        };
    }
    if (until === 'idle') {
        if (!isStr(machine.status, 1, 40)) {
            return { ok: false, decidable: false, detail: '机器没有 status 字段，无法等待 idle' };
        }
        return { ok: machine.status === 'idle', decidable: true, detail: `status=${machine.status}` };
    }
    return { ok: false, decidable: false, detail: `未知 until=${until}` };
}

function waitPrecheck(state, args) {
    const position = pos(args?.position);
    if (!position) return 'position 必须是整数坐标 {x,y,z}';
    const timeoutMs = args?.timeoutMs;
    if (!isInt(timeoutMs) || timeoutMs < 1000 || timeoutMs > 600000) {
        return 'timeoutMs 必须是 1000..600000 的整数';
    }
    if (!UNTIL_KINDS.includes(args?.until)) return `until 必须是 ${UNTIL_KINDS.join('/')} 之一`;
    const bodyErr = checkBody(state);
    if (bodyErr) return bodyErr;
    const machines = state?.machines;
    const known = findMachineInState(state, position);
    if (Array.isArray(machines) && machines.length && !known) {
        return `state.machines 里没有 ${fmtPos(position)} 的机器`;
    }
    if (known) {
        const shape = machineShapeError(known);
        if (shape) return `机器数据不符合 gtm.v1（${shape}），拒绝使用`;
        if (args.until === 'progress_complete' && !(known.maxProgress > 0)) {
            return `机器 maxProgress=${known.maxProgress}，无法等待进度完成`;
        }
        if (args.until === 'idle' && !isStr(known.status, 1, 40)) {
            return '机器没有 status 字段，无法等待 idle';
        }
    }
    return null;
}

async function runWait(ctx, args, { signal } = {}) {
    const position = pos(args?.position);
    const timeoutMs = Number(args?.timeoutMs);
    const until = args?.until;
    const result = emptyResult('', { path: 'wait', position, until });

    const initial = await ctx.state();
    const pre = waitPrecheck(initial, args);
    if (pre) {
        result.reason = pre;
        return result;
    }
    const dimension = initial?.body?.dimension || null;

    let waited = 0;
    let polls = 0;
    let last = null;
    let lastSource = null;
    let sawBelowMax = false;
    for (;;) {
        if (signal?.aborted) {
            result.reason = '等待被取消';
            break;
        }
        const proof = await machineProof(ctx, position, dimension);
        last = proof.machine;
        lastSource = proof.source;
        polls += 1;
        if (!last) {
            result.reason = `找不到 ${fmtPos(position)} 的机器（Pack 未覆盖或区块未加载），无法等待`;
            break;
        }
        const shape = machineShapeError(last);
        if (shape) {
            result.reason = `机器数据不符合 gtm.v1：${shape}`;
            break;
        }
        if (until === 'progress_complete') {
            const max = Number(last.maxProgress) || 0;
            if (max > 0 && Number(last.progress) < max) sawBelowMax = true;
        }
        const verdict = waitSatisfied(last, until);
        if (verdict.ok) {
            result.ok = true;
            result.reason = `${until} 达成：${verdict.detail}（轮询 ${polls} 次）`;
            break;
        }
        if (!verdict.decidable) {
            result.reason = verdict.detail;
            break;
        }
        if (waited >= timeoutMs) {
            result.timedOut = true;
            result.reason = `等待 ${until} 超时（${timeoutMs}ms，轮询 ${polls} 次）：${verdict.detail}`;
            break;
        }
        const step = Math.min(POLL_MS, timeoutMs - waited);
        await ctx.sleep(step);
        waited += step;
    }
    result.polls = polls;
    result.machine = last;
    result.machineSource = lastSource;
    result.sawBelowMax = sawBelowMax;
    return result;
}

function waitVerify(before, after, args, result) {
    const position = pos(args?.position);
    const until = args?.until;
    const machine = result?.machineSource === 'pack' ? result?.machine || null : null;
    const source = 'pack';
    const checks = [];
    const shape = machine ? machineShapeError(machine) : '没有机器状态';
    checks.push(mkCheck(
        'machine_present',
        !!machine && !machineShapeError(machine),
        source === 'server' ? 'server' : 'pack',
        machine ? (machineShapeError(machine) || `Pack 机器 ${machine.id} @${fmtPos(machine.position)}`) : 'after 状态与运行快照都没有该机器',
    ));
    if (machine && !machineShapeError(machine)) {
        const verdict = waitSatisfied(machine, until);
        checks.push(mkCheck(
            'until_reached',
            verdict.ok,
            source === 'server' ? 'server' : 'pack',
            verdict.detail,
        ));
    } else {
        checks.push(mkCheck('until_reached', false, source === 'server' ? 'server' : 'pack', `无法判定：${shape}`));
    }
    checks.push(mkCheck(
        'polled',
        Number(result?.polls || 0) > 0,
        'body',
        `实际轮询 ${result?.polls || 0} 次（未调用 LLM）`,
    ));
    return collectChecks(checks, `${until} 已由 Pack 机器状态真实确认`);
}

// ---------------------------------------------------------------------------
// gt_power
// ---------------------------------------------------------------------------

function powerFail(reason, power, tier, requiredVoltage) {
    return { ok: false, reason, power, tier, requiredVoltage };
}

/**
 * Judge whether the machine can run: tier vs recipe voltage, supply voltage
 * when the Pack exposes it, and the EU/steam buffer. Never guesses: missing
 * power fields are an explicit refusal.
 */
export function powerVerdict(machine, recipe = null) {
    if (!machine) {
        return powerFail('找不到该位置的机器（Pack 未覆盖或区块未加载）', null, null, null);
    }
    const shape = machineShapeError(machine);
    if (shape) return powerFail(`机器数据不符合 gtm.v1：${shape}`, null, machine.tier ?? null, null);

    const power = machinePower(machine);
    const tier = machine.tier ?? null;
    const machineVoltage = tierVoltage(tier);
    const recipeTier = recipe?.tier ?? null;
    const requiredVoltage = tierVoltage(recipeTier) ?? machineVoltage;

    if (power.exploded) return powerFail('机器已爆炸/损坏，供电检查不通过', power, tier, requiredVoltage);
    if (recipeTier && machineVoltage !== null && requiredVoltage !== null && machineVoltage < requiredVoltage) {
        return powerFail(
            `配方 tier=${recipeTier} 需要 ${requiredVoltage} EU/t，机器只有 ${tier}（${machineVoltage} EU/t），电压不足`,
            power,
            tier,
            requiredVoltage,
        );
    }
    if (power.voltage !== null && requiredVoltage !== null && power.voltage < requiredVoltage) {
        return powerFail(
            `机器 ${tier} 需要 ${requiredVoltage} EU/t，当前供电 ${power.voltage} EU/t，电压不足`,
            power,
            tier,
            requiredVoltage,
        );
    }

    const hasEnergy = power.energyCapacity !== null && power.energyCapacity > 0;
    const hasSteam = power.steamCapacity !== null && power.steamCapacity > 0;
    if (!hasEnergy && !hasSteam) {
        return powerFail(
            `机器 euCapacity=${power.energyCapacity ?? '未知'} 且没有蒸汽缓冲字段，无法判断供电（拒绝猜测）`,
            power,
            tier,
            requiredVoltage,
        );
    }

    const requiredEu = recipe ? Math.max(0, (Number(recipe.euPerTick) || 0) * (Number(recipe.amperage) || 1)) : 0;
    if (hasEnergy) {
        if (power.energyStored === null) {
            return powerFail('机器缺少 euStored，无法判断储能', power, tier, requiredVoltage);
        }
        if (power.energyStored <= 0) {
            return powerFail(`机器能量缓冲为空（0/${power.energyCapacity} EU），无法运行`, power, tier, requiredVoltage);
        }
        if (requiredEu > 0 && power.energyStored < requiredEu) {
            return powerFail(
                `机器储能 ${power.energyStored} EU 不够一个 tick（配方需要 ${requiredEu} EU）`,
                power,
                tier,
                requiredVoltage,
            );
        }
    }
    if (hasSteam) {
        if (power.steamStored === null) {
            return powerFail('机器缺少蒸汽存量，无法判断', power, tier, requiredVoltage);
        }
        if (power.steamStored <= 0) {
            return powerFail(`机器蒸汽缓冲为空（0/${power.steamCapacity} mB），无法运行`, power, tier, requiredVoltage);
        }
    }

    const parts = [`tier ${tier}`];
    if (power.voltage !== null) parts.push(`供电 ${power.voltage} EU/t`);
    if (hasEnergy) parts.push(`储能 ${power.energyStored}/${power.energyCapacity} EU`);
    if (hasSteam) parts.push(`蒸汽 ${power.steamStored}/${power.steamCapacity} mB`);
    return { ok: true, reason: `供电满足：${parts.join('，')}`, power, tier, requiredVoltage, requiredEu };
}

function powerPrecheck(state, args) {
    const position = pos(args?.position);
    if (!position) return 'position 必须是整数坐标 {x,y,z}';
    const bodyErr = checkBody(state);
    if (bodyErr) return bodyErr;
    const machines = state?.machines;
    const known = findMachineInState(state, position);
    if (Array.isArray(machines) && machines.length && !known) {
        return `state.machines 里没有 ${fmtPos(position)} 的机器`;
    }
    if (known) {
        const verdict = powerVerdict(known);
        if (!verdict.ok) return verdict.reason;
    }
    return null;
}

async function runPower(ctx, args) {
    const position = pos(args?.position);
    const result = emptyResult('', { path: 'power', position });
    const initial = await ctx.state();
    const pre = powerPrecheck(initial, args);
    if (pre) {
        result.reason = pre;
        return result;
    }
    const proof = await machineProof(ctx, position, initial?.body?.dimension);
    const machine = proof.machine;
    let recipe = null;
    if (machine?.recipeId && typeof ctx?.pack?.recipe === 'function') {
        try {
            recipe = await ctx.pack.recipe(machine.recipeId);
        } catch {
            recipe = null; // verdict falls back to machine-only checks
        }
    }
    const verdict = powerVerdict(machine, recipe);
    return {
        ...result,
        ok: verdict.ok,
        reason: verdict.reason,
        machine,
        machineSource: proof.source,
        recipe,
        power: verdict.power,
        tier: verdict.tier,
        requiredVoltage: verdict.requiredVoltage,
    };
}

function powerVerify(before, after, args, result) {
    const position = pos(args?.position);
    const machine = result?.machineSource === 'pack' ? result?.machine || null : null;
    const checks = [];
    checks.push(mkCheck(
        'machine_present',
        !!machine && !machineShapeError(machine),
        'pack',
        machine
            ? (machineShapeError(machine) || `Pack 机器 ${machine.id} tier=${machine.tier}`)
            : 'after 状态与运行快照都没有该机器',
    ));
    if (machine && !machineShapeError(machine)) {
        const verdict = powerVerdict(machine, result?.recipe || null);
        checks.push(mkCheck('power_ok', verdict.ok, 'pack', verdict.reason));
        const requiredEu = verdict.requiredEu ?? 0;
        if (requiredEu > 0) {
            checks.push(mkCheck(
                'energy_for_one_tick',
                (verdict.power?.energyStored ?? 0) >= requiredEu,
                'pack',
                `euStored ${verdict.power?.energyStored ?? '未知'} 需要 ≥ ${requiredEu} EU`,
            ));
        }
    } else {
        checks.push(mkCheck('power_ok', false, 'pack', '没有可读的机器供电状态，不能确认'));
    }
    return collectChecks(checks, '供电满足且经过 Pack 机器状态确认');
}

// ---------------------------------------------------------------------------
// gt_craft
// ---------------------------------------------------------------------------

/** Non-catalyst item cost of `count` crafts, aggregated per item id. */
export function recipeMaterialNeeds(recipe, count) {
    const factor = Math.max(0, Number(count) || 0);
    const needs = new Map();
    for (const input of recipe?.inputs || []) {
        if (!input || input.catalyst === true) continue;
        const ref = itemRef(input.item);
        const n = Number(input.count) || 0;
        if (!ref || n <= 0) continue;
        needs.set(ref.id, (needs.get(ref.id) || 0) + n * factor);
    }
    return [...needs].map(([item, need]) => ({ item, need }));
}

function isVanillaCrafting(recipe) {
    return recipe?.machine === 'minecraft:crafting_table'
        || String(recipe?.type || '').startsWith('minecraft:crafting');
}

function craftPrecheck(state, args) {
    const recipeId = args?.recipeId;
    if (!isStr(recipeId, 1, 160)) return 'recipeId 必须是 1..160 字符的配方 id';
    const count = args?.count;
    if (!isInt(count) || count < 1 || count > 64) return 'count 必须是 1..64 的整数';
    if (args?.position !== undefined && !pos(args.position)) return 'position 必须是整数坐标 {x,y,z}';
    return checkBody(state);
}

async function runVanillaCraft(ctx, args, recipe, result, { signal } = {}) {
    // `craft` is a v1 world action (`{recipeId, count}`); the body owns the
    // workbench/container driving. GT machine recipes never go through it.
    const act = await submitAction(ctx, 'craft', { recipeId: recipe.id, count: Number(args.count) }, {
        signal,
        expect: `按 ${recipe.id} 合成 ×${args.count}`,
        timeoutMs: 60000,
    });
    pushJob(result, act);
    if (!act.ok) {
        result.reason = act.code === 'unsupported'
            ? `body 未实现 craft 动作：${act.reason}`
            : `合成失败：${act.reason}`;
        return result;
    }
    result.ok = true;
    result.reason = `已提交合成 ${recipe.id} ×${args.count}`;
    return result;
}

async function runMachineCraft(ctx, args, recipe, result, { signal } = {}) {
    const position = pos(args?.position);
    if (!position) {
        result.reason = `机器配方 ${recipe.machine} 必须在 args.position 指定机器坐标（M1 不猜机器位置）`;
        return result;
    }
    // M1 drives one GT operation at a time. Inserting count batches and waiting
    // for a single progress cycle would silently leave most inputs unprocessed;
    // refuse instead of reporting a batch that never happened.
    if (Number(args.count) !== 1) {
        result.reason = 'M1 机器合成只支持 count=1（GT 机器逐次加工，批量语义尚未实现）';
        return result;
    }
    if ((recipe.fluidInputs || []).length > 0 || (recipe.fluidOutputs || []).length > 0) {
        result.reason = `M1 不支持流体配方 ${recipe.id}：没有流体抽取/回读能力，不能假装完成`;
        return result;
    }
    if (!(recipe.outputs || []).some((out) => (out.chance ?? 1) >= 1)) {
        result.reason = `M1 不支持只有概率产物的机器配方 ${recipe.id}（无法用确定性产物做验收）`;
        return result;
    }
    let state = await ctx.state();
    if (!containerMatchesPosition(state?.container, position)) {
        const open = await runOpenMachine(ctx, { position }, { signal });
        mergeJobs(result, open);
        if (!open.ok) {
            result.reason = `打开机器失败：${open.reason}`;
            return result;
        }
        state = await ctx.state();
    }
    const session = containerSession(state);
    if (!session) {
        result.reason = '机器容器没有 session，无法点击槽位';
        return result;
    }

    const machineAtStart = await machineProof(ctx, position, state?.body?.dimension);
    result.machineBefore = machineAtStart;
    if (!machineAtStart.machine || machineShapeError(machineAtStart.machine)) {
        result.reason = `机器不可读：${machineAtStart.machine ? machineShapeError(machineAtStart.machine) : machineAtStart.error || 'Pack 没有返回机器'}`;
        return result;
    }
    if (recipe.machine && machineAtStart.machine.id !== recipe.machine) {
        result.reason = `机器身份不匹配：配方需要 ${recipe.machine}，${fmtPos(position)} 是 ${machineAtStart.machine.id}`;
        return result;
    }
    const power = powerVerdict(machineAtStart.machine, recipe);
    if (!power.ok) {
        result.reason = `供电检查不通过：${power.reason}`;
        return result;
    }
    const idleErr = machineIdleError(machineAtStart.machine);
    if (idleErr) {
        result.reason = idleErr;
        return result;
    }

    const needs = recipeMaterialNeeds(recipe, args.count);
    for (const [index, need] of needs.entries()) {
        const targetSlot = machineAtStart.machine.inputs?.[index]?.slot ?? machineAtStart.machine.inputs?.[0]?.slot;
        if (!isInt(targetSlot)) {
            result.reason = `机器没有可用的输入槽（recipe ${recipe.id}）`;
            return result;
        }
        const inserted = await runInsert(ctx, {
            position,
            slot: targetSlot,
            item: need.item,
            count: need.need,
        }, { signal });
        mergeJobs(result, inserted);
        if (!inserted.ok) {
            result.reason = `插入 ${need.item} ×${need.need} 失败：${inserted.reason}`;
            return result;
        }
        if (!Array.isArray(result.insertProofs)) result.insertProofs = [];
        result.insertProofs.push({
            item: need.item,
            need: need.need,
            before: inserted.proofBefore || null,
            after: inserted.proofAfter || null,
        });
        state = await ctx.state();
        if (containerSession(state) !== session) {
            result.reason = '容器 session 在执行中变化，停止后续点击（需要重新打开机器）';
            return result;
        }
    }

    const totalTicks = Math.max(1, Number(recipe.durationTicks) || 1) * Number(args.count);
    const timeoutMs = Math.min(600000, totalTicks * 50 + 15000);
    const waited = await runWait(ctx, { position, timeoutMs, until: 'progress_complete' }, { signal });
    mergeJobs(result, waited);
    if (!waited.ok) {
        result.reason = `等待机器完成失败：${waited.reason}`;
        return result;
    }
    // Snapshot from the poll that observed completion, before extraction. This
    // is the Pack evidence that the recipe inputs were consumed and the recipe
    // outputs existed without trusting the body.
    result.waitMachine = waited.machineSource === 'pack' ? waited.machine || null : null;
    result.waitMachineSource = waited.machineSource || null;
    result.waitSawBelowMax = waited.sawBelowMax === true;

    const proof = await machineProof(ctx, position, state?.body?.dimension);
    const machine = proof.machine;
    if (!machine || machineShapeError(machine)) {
        result.reason = `无法读取产物槽：${machine ? machineShapeError(machine) : '没有机器状态'}`;
        return result;
    }
    const recipeOutputs = new Set((recipe.outputs || []).map((out) => out.item));
    for (const out of machineOutputItems(machine)) {
        // Only take items this recipe declares. Extracting every output slot
        // would let the bot steal an unrelated product left by another job.
        if (!recipeOutputs.has(out.item.id)) continue;
        const take = Math.min(64, Number(out.item.count) || 0);
        if (take < 1) continue;
        const extracted = await runExtract(ctx, { position, slot: out.slot, count: take }, { signal });
        mergeJobs(result, extracted);
        if (!extracted.ok) {
            result.reason = `取出产物失败：${extracted.reason}`;
            return result;
        }
    }
    result.proofAfter = await machineProof(ctx, position, state?.body?.dimension);
    result.ok = true;
    result.reason = `已按 ${recipe.id} 在 ${fmtPos(position)} 合成 ${args.count} 次并取出产物`;
    return result;
}

async function runCraft(ctx, args, { signal } = {}) {
    const result = emptyResult('', { path: 'craft', recipeId: args?.recipeId, position: pos(args?.position) });
    const state = await ctx.state();
    const pre = craftPrecheck(state, args);
    if (pre) {
        result.reason = pre;
        return result;
    }
    if (typeof ctx?.pack?.recipe !== 'function') {
        result.reason = 'Pack 不可用，读不到配方';
        return result;
    }
    let recipe = null;
    try {
        recipe = await ctx.pack.recipe(args.recipeId);
    } catch (err) {
        result.reason = `读取配方失败：${err?.message || err}`;
        return result;
    }
    if (!recipe) {
        result.reason = `Pack 没有配方 ${args.recipeId}（未覆盖或 fingerprint 不一致）`;
        return result;
    }
    const recipeErrors = validateRecipe(recipe);
    if (recipeErrors.length) {
        result.reason = `配方不符合 gtm.v1：${recipeErrors[0]}`;
        return result;
    }
    result.recipe = recipe;

    if (isFurnaceRecipe(recipe)) {
        result.reason = `M1 不支持熔炉/冶炼配方 ${recipe.id}：body craft 只驱动工作台，Pack 也没有熔炉 BlockEntity 的权威回读`;
        return result;
    }

    const missing = recipeMaterialNeeds(recipe, args.count)
        .map((need) => ({ ...need, have: inventoryCount(state, need.item) }))
        .filter((need) => need.have < need.need);
    if (missing.length) {
        result.reason = `材料不足：${missing.map((m) => `${m.item} 需要 ${m.need}，只有 ${m.have}`).join('；')}`;
        return result;
    }

    if (isVanillaCrafting(recipe)) return runVanillaCraft(ctx, args, recipe, result, { signal });
    result.path = 'machine';
    return runMachineCraft(ctx, args, recipe, result, { signal });
}

function craftVerify(before, after, args, result) {
    const recipe = result?.recipe || null;
    const count = Number(args?.count) || 0;
    const checks = [];
    const recipeErrors = recipe ? validateRecipe(recipe) : ['没有配方数据'];
    checks.push(mkCheck(
        'recipe_pack',
        recipeErrors.length === 0,
        'pack',
        recipeErrors.length ? `配方不可用：${recipeErrors[0]}` : `Pack 配方 ${recipe.id}（${recipe.machine}）`,
    ));

    if (recipe && !recipeErrors.length) {
        for (const out of recipe.outputs || []) {
            if ((out.chance ?? 1) < 1) continue;
            const expected = (Number(out.count) || 0) * count;
            const delta = inventoryCount(after, out.item) - inventoryCount(before, out.item);
            checks.push(mkCheck(
                `output:${out.item}`,
                delta >= expected,
                'body',
                `body 背包 ${out.item} 变化 ${delta}（期望 ≥ ${expected}）`,
            ));
        }
        if (result?.path !== 'machine') {
            for (const need of recipeMaterialNeeds(recipe, count)) {
                const delta = inventoryCount(after, need.item) - inventoryCount(before, need.item);
                checks.push(mkCheck(
                    `input:${need.item}`,
                    delta <= -need.need,
                    'body',
                    `body 背包 ${need.item} 变化 ${delta}（期望 ≤ -${need.need}）`,
                ));
            }
        }
    }

    if (result?.path === 'machine') {
        const beforeProof = result?.machineBefore?.source === 'pack' ? result.machineBefore.machine : null;
        const waitMachine = result?.waitMachineSource === 'pack' ? result.waitMachine : null;
        const afterMachine = result?.proofAfter?.source === 'pack' ? result.proofAfter.machine : null;
        checks.push(mkCheck(
            'machine_authority',
            !!waitMachine && !machineShapeError(waitMachine),
            'pack',
            waitMachine ? (machineShapeError(waitMachine) || `Pack 机器 ${waitMachine.id} 完成时已回读`) : '没有等待完成时的机器回读，无法做权威验收',
        ));
        checks.push(mkCheck(
            'machine_before',
            !!beforeProof && !machineShapeError(beforeProof),
            'pack',
            beforeProof ? (machineShapeError(beforeProof) || `动作前 Pack 机器 ${beforeProof.id} 可读`) : '没有动作前的机器快照，无法计算输入/输出增量',
        ));
        const insertProofs = Array.isArray(result?.insertProofs) ? result.insertProofs : [];
        if (insertProofs.length === 0) {
            checks.push(mkCheck('machine_insert_proof', false, 'pack', '没有插入后的机器快照，不能确认材料真的进了机器'));
        }
        const deterministicOutputs = (recipe.outputs || []).filter((out) => (out.chance ?? 1) >= 1);
        let progressBeforeWait = false;
        let outputBeforeWait = false;
        for (const proof of insertProofs) {
            const atInsert = proof.before?.source === 'pack' ? proof.before.machine : null;
            const afterInsert = proof.after?.source === 'pack' ? proof.after.machine : null;
            const delta = machineItemCount(afterInsert, 'inputs', proof.item) - machineItemCount(atInsert, 'inputs', proof.item);
            // GT may pull the input out of the slot between the last click and
            // this snapshot. Accept either "input is still there" or "the
            // declared output already appeared" as proof that the click landed.
            const outputAfterInsert = deterministicOutputs.some((out) => {
                const before = machineItemCount(atInsert, 'outputs', out.item);
                const after = machineItemCount(afterInsert, 'outputs', out.item);
                return after >= before + (Number(out.count) || 0);
            });
            checks.push(mkCheck(
                `machine_inserted:${proof.item}`,
                delta === proof.need || outputAfterInsert,
                'pack',
                delta === proof.need
                    ? `插入后机器输入 ${proof.item} 变化 ${delta}（期望 +${proof.need}）`
                    : (outputAfterInsert
                        ? `插入后输入已被机器消耗，声明产物已出现在输出槽`
                        : `插入后机器输入 ${proof.item} 变化 ${delta}（期望 +${proof.need}）且没有产物`),
            ));
            const max = Number(afterInsert?.maxProgress) || 0;
            const progress = Number(afterInsert?.progress);
            if (outputAfterInsert) outputBeforeWait = true;
            if (outputAfterInsert || (max > 0 && Number.isFinite(progress) && progress < max)) progressBeforeWait = true;
        }
        checks.push(mkCheck(
            'machine_progress_transition',
            result?.waitSawBelowMax === true || progressBeforeWait,
            'pack',
            result?.waitSawBelowMax === true
                ? '等待期间观测到 progress 从 < max 到完成'
                : (outputBeforeWait
                    ? '插入后已看到声明产物，机器确实开始/完成加工'
                    : (progressBeforeWait ? '插入后快照的 progress 尚未到 max' : '没有观测到加工中的进度，不能确认机器真的运行了')),
        ));
        if (waitMachine && !machineShapeError(waitMachine)) {
            checks.push(mkCheck(
                'machine_identity',
                waitMachine.id === recipe.machine,
                'pack',
                `完成时机器 ${waitMachine.id}（配方需要 ${recipe.machine}）`,
            ));
            // Only bind recipeId when the pack exposes it for the running
            // recipe; some GT versions clear it as soon as the cycle ends.
            if (isStr(waitMachine.recipeId, 1, 160)) {
                checks.push(mkCheck(
                    'machine_recipe',
                    waitMachine.recipeId === recipe.id,
                    'pack',
                    `完成时机器配方 ${waitMachine.recipeId}（期望 ${recipe.id}）`,
                ));
            }
            for (const need of recipeMaterialNeeds(recipe, count)) {
                const atStart = machineItemCount(beforeProof, 'inputs', need.item);
                const left = machineItemCount(waitMachine, 'inputs', need.item);
                checks.push(mkCheck(
                    `machine_input_consumed:${need.item}`,
                    left === atStart,
                    'pack',
                    `机器输入 ${need.item} ${atStart}->${left}（应回到动作前数量）`,
                ));
            }
            for (const out of recipe.outputs || []) {
                if ((out.chance ?? 1) < 1) continue;
                const expected = (Number(out.count) || 0) * count;
                const atStart = machineItemCount(beforeProof, 'outputs', out.item);
                const produced = machineItemCount(waitMachine, 'outputs', out.item);
                checks.push(mkCheck(
                    `machine_output:${out.item}`,
                    produced >= atStart + expected,
                    'pack',
                    `机器输出 ${out.item} ${atStart}->${produced}（期望 +${expected}）`,
                ));
            }
        }
        checks.push(mkCheck(
            'machine_after',
            !!afterMachine && !machineShapeError(afterMachine),
            'pack',
            afterMachine ? (machineShapeError(afterMachine) || `取出后 Pack 机器 ${afterMachine.id} 可读`) : '取出后没有机器回读',
        ));
        // The body's inventory is not the authority for the machine contents,
        // but the net material consumption still has to be visible there; this
        // stops an output produced by someone else's run from passing as ours.
        for (const need of recipeMaterialNeeds(recipe, count)) {
            const delta = inventoryCount(after, need.item) - inventoryCount(before, need.item);
            checks.push(mkCheck(
                `machine_input_inventory:${need.item}`,
                delta <= -need.need,
                'body',
                `body 背包 ${need.item} 变化 ${delta}（期望 ≤ -${need.need}）`,
            ));
        }
    }

    const jobs = Array.isArray(result?.jobIds) ? result.jobIds : [];
    checks.push(mkCheck(
        'job_recorded',
        jobs.length >= 1,
        'body',
        jobs.length ? `动作带 job id：${jobs.join(',')}` : '没有任何带 job id 的动作',
    ));
    return collectChecks(checks, `按 ${recipe?.id || args?.recipeId} 合成 ×${count} 已在 body 背包与 Pack 配方中确认`);
}

// ---------------------------------------------------------------------------
// gt_quest (M1 read-only; never fabricates completion)
// ---------------------------------------------------------------------------

async function readQuest(ctx, questId) {
    if (typeof ctx?.pack?.quest === 'function') {
        try {
            const quest = await ctx.pack.quest(questId);
            if (isObj(quest)) return quest;
        } catch {
            // fall through to the list endpoint
        }
    }
    if (typeof ctx?.pack?.quests === 'function') {
        try {
            const all = await ctx.pack.quests();
            const list = Array.isArray(all) ? all : all?.quests;
            const found = (list || []).find((q) => q?.id === questId);
            if (found) return found;
        } catch {
            // fall through to the explicit "no provider" result
        }
    }
    return null;
}

function questPrecheck(state, args) {
    if (!isStr(args?.questId, 1, 160)) return 'questId 必须是 1..160 字符的任务 id';
    return null;
}

async function runQuest(ctx, args) {
    const questId = args?.questId;
    const quest = await readQuest(ctx, questId);
    if (!quest) {
        return emptyResult(`Pack 没有任务 ${questId}（quest provider 不可用或未覆盖）`, { path: 'quest', questId });
    }
    const errors = validateQuest(quest);
    if (errors.length) {
        return emptyResult(`任务数据不符合 gtm.v1：${errors[0]}`, { path: 'quest', questId });
    }
    const actionable = quest.status === 'available' || quest.status === 'active';
    let reason;
    if (quest.status === 'locked') {
        reason = `任务 ${quest.title} 处于 locked，前置未完成：${quest.prerequisites.join(',') || '未知'}`;
    } else if (quest.status === 'completed') {
        reason = `任务 ${quest.title} 已完成（只读，不再提交）`;
    } else {
        reason = `任务 ${quest.title} 状态 ${quest.status}${actionable ? '，可以按任务要求行动' : ''}`;
    }
    return {
        ok: true,
        reason,
        path: 'quest',
        questId,
        quest,
        status: quest.status,
        actionable,
        jobIds: [],
        jobs: [],
    };
}

function questVerify(before, after, args, result) {
    const quest = result?.quest || null;
    const checks = [];
    checks.push(mkCheck(
        'quest_identity',
        !!quest && quest.id === args?.questId,
        'pack',
        quest ? `Pack 任务 ${quest.id}（${quest.provider}）` : `Pack 没有返回任务 ${args?.questId}`,
    ));
    checks.push(mkCheck(
        'status_known',
        QUEST_STATUSES.includes(quest?.status),
        'pack',
        quest ? `status=${quest.status}` : '没有任务状态',
    ));
    checks.push(mkCheck(
        'not_fabricated',
        !(result?.status === 'completed' && quest?.status !== 'completed'),
        'pack',
        result?.status === 'completed' && quest?.status !== 'completed'
            ? '声称已完成但 Pack 状态不是 completed'
            : '状态来自 Pack，未本地改写',
    ));
    const local = findQuestInState(after, args?.questId);
    if (local) {
        checks.push(mkCheck(
            'state_consistent',
            local.status === quest?.status,
            'body',
            `body 缓存状态 ${local.status}，Pack 状态 ${quest?.status}`,
        ));
    }
    return collectChecks(checks, `任务 ${quest?.id || args?.questId} 状态来自 Pack，未被本地伪造`);
}

function findQuestInState(state, questId) {
    return (state?.quests || []).find((q) => q?.id === questId) || null;
}

// ---------------------------------------------------------------------------
// Catalog
// ---------------------------------------------------------------------------

const openMachineArgs = {
    type: 'object',
    properties: { position: positionSchema() },
    required: ['position'],
    additionalProperties: false,
};

const insertArgs = {
    type: 'object',
    properties: {
        position: positionSchema(),
        slot: { type: 'integer', minimum: 0, maximum: 399 },
        item: { type: 'string' },
        count: { type: 'integer', minimum: 1, maximum: 64 },
    },
    required: ['position', 'slot', 'item', 'count'],
    additionalProperties: false,
};

const extractArgs = {
    type: 'object',
    properties: {
        position: positionSchema(),
        slot: { type: 'integer', minimum: 0, maximum: 399 },
        count: { type: 'integer', minimum: 1, maximum: 64 },
    },
    required: ['position', 'slot', 'count'],
    additionalProperties: false,
};

const waitArgs = {
    type: 'object',
    properties: {
        position: positionSchema(),
        timeoutMs: { type: 'integer', minimum: 1000, maximum: 600000 },
        until: { type: 'string', enum: [...UNTIL_KINDS] },
    },
    required: ['position', 'timeoutMs', 'until'],
    additionalProperties: false,
};

const powerArgs = {
    type: 'object',
    properties: { position: positionSchema() },
    required: ['position'],
    additionalProperties: false,
};

const craftArgs = {
    type: 'object',
    properties: {
        recipeId: { type: 'string', maxLength: 160 },
        count: { type: 'integer', minimum: 1, maximum: 64 },
        position: positionSchema(),
    },
    required: ['recipeId', 'count'],
    additionalProperties: false,
};

const questArgs = {
    type: 'object',
    properties: { questId: { type: 'string', maxLength: 160 } },
    required: ['questId'],
    additionalProperties: false,
};

export const GT_SKILLS = Object.freeze({
    gt_open_machine: {
        name: 'gt_open_machine',
        description: '走到机器旁并用真实 use_block 打开它的 GUI/容器，回读容器 session 与 Pack 机器状态。',
        tags: ['gt', 'machine', 'container', 'gui', '机器', '打开'],
        risk: 'low',
        argsSchema: openMachineArgs,
        precheck: openMachinePrecheck,
        async run(ctx, args, options = {}) {
            return runOpenMachine(ctx, args, options);
        },
        verify: openMachineVerify,
    },
    gt_insert: {
        name: 'gt_insert',
        description: '用当前菜单 session 的真实槽位点击，把背包物品放进机器输入槽；缺料/未开容器/超距/会话失效都会明确拒绝。',
        tags: ['gt', 'machine', 'insert', '输入', '槽位', '放入'],
        risk: 'medium',
        argsSchema: insertArgs,
        precheck: insertPrecheck,
        async run(ctx, args, options = {}) {
            return runInsert(ctx, args, options);
        },
        verify: insertVerify,
    },
    gt_extract: {
        name: 'gt_extract',
        description: '用真实槽位点击从机器输出槽取出产物到背包，验收同时看 Pack 输出槽与 body 背包。',
        tags: ['gt', 'machine', 'extract', '输出', '取出', '产物'],
        risk: 'low',
        argsSchema: extractArgs,
        precheck: extractPrecheck,
        async run(ctx, args, options = {}) {
            return runExtract(ctx, args, options);
        },
        verify: extractVerify,
    },
    gt_wait: {
        name: 'gt_wait',
        description: '轮询机器真实状态等待进度完成/输出出现/idle 超时明确失败；只读 ctx.state 与 Pack，不调用 LLM。',
        tags: ['gt', 'machine', 'wait', '进度', '输出', '轮询'],
        risk: 'low',
        argsSchema: waitArgs,
        precheck: waitPrecheck,
        async run(ctx, args, options = {}) {
            return runWait(ctx, args, options);
        },
        verify: waitVerify,
    },
    gt_power: {
        name: 'gt_power',
        description: '按 Pack 机器状态检查 tier/供电电压/EU 缓冲/蒸汽是否满足；不足给出明确原因，不满足不发动作。',
        tags: ['gt', 'machine', 'power', '电压', 'EU', '蒸汽', '供电'],
        risk: 'low',
        argsSchema: powerArgs,
        precheck: powerPrecheck,
        async run(ctx, args, options = {}) {
            return runPower(ctx, args, options);
        },
        verify: powerVerify,
    },
    gt_craft: {
        name: 'gt_craft',
        description: '按 Pack 配方合成：工作台配方委托 body craft；GT 机器配方需 args.position 并组合 open/insert/wait/extract。材料不足直接拒绝。',
        tags: ['gt', 'craft', '合成', '配方', '工作台', '机器'],
        risk: 'medium',
        argsSchema: craftArgs,
        precheck: craftPrecheck,
        async run(ctx, args, options = {}) {
            return runCraft(ctx, args, options);
        },
        verify: craftVerify,
    },
    gt_quest: {
        name: 'gt_quest',
        description: '只读任务状态（locked/available/active/completed）；M1 不改任务状态、不伪造完成，锁定任务说明前置。',
        tags: ['gt', 'quest', '任务', '只读'],
        risk: 'low',
        argsSchema: questArgs,
        precheck: questPrecheck,
        async run(ctx, args, options = {}) {
            return runQuest(ctx, args, options);
        },
        verify: questVerify,
    },
});

export const GT_SKILL_NAMES = Object.freeze(Object.keys(GT_SKILLS));

export function skillByName(name) {
    return GT_SKILLS[name] || null;
}

/** One-line catalog for the planner prompt; planner may only pick these. */
export function plannerCatalog() {
    const lines = ['可用 GT 技能（只能选这些，参数必须符合）：'];
    for (const tool of Object.values(GT_SKILLS)) {
        const required = tool.argsSchema.required || [];
        const args = Object.keys(tool.argsSchema.properties || {})
            .map((key) => `${key}${required.includes(key) ? '' : '?'}`)
            .join(', ');
        lines.push(`- ${tool.name}(${args}) — ${tool.description}`);
    }
    return lines.join('\n');
}
