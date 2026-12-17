// Building skills, part 2: doors, trapdoors, gates, ladders, scaffolding,
// stairs, slabs, fences, signs, beds, chests, item frames, armor stands,
// bridges, vertical pillars and safe descent.
//
// The body already knows how to place one block (`place_block`), right-click
// (`use_on_block`), walk (`go_to_position`) and dig (`dig_block`). This module
// adds the Minecraft rules around them: doors/beds need two free cells,
// ladders/scaffolding need a support face, bridges must not be laid over
// fluids, multi-cell placement stops at the first real failure, and every
// success still has to show an inventory change instead of trusting the body
// tool's Chinese text.
//
// Snapshot note: `getState` does not guarantee a block grid. Only when the
// snapshot carries `blocks` (or `blockGrid`) keyed "x,y,z" do the prechecks use
// it; otherwise the placement tool's own "已有方块 …" answer is the evidence.
// The grid is never invented.

import {
    defineSkill, distance, inventoryCount, inventoryDelta, notFailed, pos, textOf,
} from './_core.mjs';

const PLACE_TIMEOUT = 30_000;
const USE_TIMEOUT = 30_000;
const DIG_TIMEOUT = 60_000;
const WALK_TIMEOUT = 30_000;

const AIR_RE = /^(air|cave_air|void_air)$/i;
const FLUID_RE = /^(water|lava|flowing_water|flowing_lava)$/i;
const EXISTING_RE = /已有方块\s*([a-z0-9_]+)/i;

function clampInt(value, min, max, def) {
    const n = Number(value);
    if (!Number.isFinite(n)) return def;
    return Math.max(min, Math.min(max, Math.trunc(n)));
}

function intArg(value, def = 0) {
    const n = Number(value);
    return Number.isFinite(n) ? Math.trunc(n) : def;
}

function target(args) {
    return { x: intArg(args?.x), y: intArg(args?.y), z: intArg(args?.z) };
}

function cellLabel(p) {
    return `${p.x},${p.y},${p.z}`;
}

function blockNameOf(args, fallback) {
    return String(args?.block_name || fallback).trim().toLowerCase();
}

/** Optional block grid from the snapshot: {"x,y,z": "stone"} or {..., name}. */
function gridName(state, p) {
    for (const grid of [state?.blocks, state?.blockGrid]) {
        if (!grid || typeof grid !== 'object') continue;
        const raw = grid[cellLabel(p)];
        if (raw === undefined || raw === null) continue;
        if (typeof raw === 'string') return raw.toLowerCase();
        if (typeof raw === 'object' && raw.name) return String(raw.name).toLowerCase();
    }
    return null;
}

/** null = unknown or free; otherwise the occupying block name. */
function occupiedName(state, p) {
    const name = gridName(state, p);
    if (!name || AIR_RE.test(name)) return null;
    return name;
}

function fluidName(state, p) {
    const name = gridName(state, p);
    return name && FLUID_RE.test(name) ? name : null;
}

function existingFromText(text) {
    const m = String(text || '').match(EXISTING_RE);
    return m ? m[1].toLowerCase() : null;
}

function inventoryShortage(state, name, count) {
    const have = inventoryCount(state, name);
    if (have >= count) return null;
    if (count <= 1) return `背包里没有 ${name}`;
    return `背包只有 ${have} 个 ${name}，不够 ${count} 个`;
}

function dangerEnv(state) {
    if (state?.env?.inLava) return '正在岩浆里，先 surface / go_to_land 脱困再建造';
    if (state?.env?.inWater) return '正在水里，先 go_to_land 上岸再建造，水下放方块会漂走或看不见目标';
    return null;
}

function axisOf(args) {
    return args?.axis === 'z' ? 'z' : 'x';
}

/** Place exactly one block and classify the body answer as placed / existing / failed. */
async function placeOnce(ctx, p, name, signal) {
    const res = await ctx.bus.run('place_block', { ...p, block_name: name },
        { priority: 50, timeoutMs: PLACE_TIMEOUT, signal });
    const text = textOf(res);
    const existing = existingFromText(text);
    const failed = !notFailed(text);
    return { text, existing, failed, placed: !failed && !existing };
}

async function useAt(ctx, p, itemName, signal) {
    const args = { ...p };
    if (itemName) args.item_name = itemName;
    const res = await ctx.bus.run('use_on_block', args,
        { priority: 50, timeoutMs: USE_TIMEOUT, signal });
    const text = textOf(res);
    return { text, ok: Boolean(text) && notFailed(text) };
}

/** Walk first only when the bridge start is on another level or far away. */
async function ensureNear(ctx, p, signal) {
    let state = null;
    try {
        state = await ctx.body.getState({ fresh: true });
    } catch {
        return null;
    }
    const here = pos(state);
    if (Math.abs(here.y - p.y) <= 1 && distance(here, p) <= 12) return state;
    try {
        await ctx.bus.run('go_to_position', { ...p, range: 2 },
            { priority: 50, timeoutMs: WALK_TIMEOUT, signal });
    } catch {}
    return state;
}

/** Place a line/column; the first real failure stops the sequence. */
async function placeSequence(ctx, targets, name, { signal } = {}) {
    const placed = [];
    const existing = [];
    const failed = [];
    for (const p of targets) {
        if (signal?.aborted) throw new Error('aborted');
        let r;
        try {
            r = await placeOnce(ctx, p, name, signal);
        } catch (err) {
            r = { text: `工具异常：${err?.message || err}`, existing: null, failed: true, placed: false };
        }
        if (r.placed) placed.push(cellLabel(p));
        else if (r.existing === name) existing.push(cellLabel(p));
        else {
            failed.push({ at: cellLabel(p), text: r.text });
            break;
        }
    }
    return { placed, existing, failed };
}

function sequenceResult({ action, name, total, out, notes = [] }) {
    const parts = [];
    if (out.placed.length) parts.push(`${action} ${out.placed.length}/${total} 个 ${name}`);
    if (out.existing.length) parts.push(`${out.existing.length} 格已有 ${name}，跳过`);
    if (out.failed.length) parts.push(`在 ${out.failed[0].at} 停下：${out.failed[0].text.slice(0, 100)}`);
    if (!out.placed.length && !out.existing.length && !out.failed.length) {
        parts.push(`没有尝试放置 ${name}`);
    }
    if (notes.length) parts.push(...notes);
    return {
        text: parts.join('；'),
        placedCount: out.placed.length,
        existingCount: out.existing.length,
        failedCount: out.failed.length,
        failedAt: out.failed[0]?.at || null,
    };
}

/** Inventory evidence for a line/column: consumed blocks must cover placed cells. */
function verifySequence(before, after, name, result) {
    const text = textOf(result);
    const placed = Number(result?.placedCount ?? 0);
    const existing = Number(result?.existingCount ?? 0);
    const delta = inventoryDelta(before, after, name);
    const used = -delta;
    const ok = placed > 0 && used >= placed;
    return {
        ok,
        reason: `${name} 放置 ${placed} 格，背包变化 ${delta}（消耗 ${used}）`
            + `${existing ? `；${existing} 格已存在` : ''}`
            + `${ok ? '' : '；背包消耗不足以证明放置'}；${text.slice(0, 100)}`,
    };
}

/** Two stacked cells for a door: lower + upper must both be air or the same door. */
function doorCellProblem(state, feet, name) {
    const upper = { x: feet.x, y: feet.y + 1, z: feet.z };
    const footAt = occupiedName(state, feet);
    const upperAt = occupiedName(state, upper);
    if (footAt && footAt !== name) {
        return `目标格 (${cellLabel(feet)}) 已有 ${footAt}，先 dig_block 挖掉或换位置`;
    }
    if (upperAt && upperAt !== name) {
        return `门需要两格高：上方 (${cellLabel(upper)}) 已有 ${upperAt}，先 dig_block 挖掉或换位置`;
    }
    if (!footAt && upperAt === name) {
        return `上方 (${cellLabel(upper)}) 只有半扇 ${name}，先 dig_block 清掉残缺的门再放`;
    }
    return null;
}

/** Bed occupies feet + head one block south (+z) by default. */
function bedCellProblem(state, feet, name) {
    const head = { x: feet.x, y: feet.y, z: feet.z + 1 };
    const footAt = occupiedName(state, feet);
    const headAt = occupiedName(state, head);
    if (footAt && footAt !== name) {
        return `目标格 (${cellLabel(feet)}) 已有 ${footAt}，先 dig_block 挖掉再放床`;
    }
    if (headAt && headAt !== name) {
        return `床占两格（床头朝南 z+1）：(${cellLabel(head)}) 已有 ${headAt}，先 dig_block 挖掉或换位置`;
    }
    return null;
}

function gridPairNote(state, cells) {
    const names = cells.map(c => gridName(state, c));
    if (names.some(n => !n)) return { known: false, ok: true, note: '' };
    const ok = names.every(n => n === names[0]);
    return { known: true, ok, note: `；快照 ${cells.map(cellLabel).join(' / ')} = ${names.join(' / ')}` };
}

function toggleVerdict(result, args) {
    const text = textOf(result);
    const toggled = result?.toggled === true || /已执行开\/关切换/.test(text);
    return {
        wanted: args?.open === true,
        toggled,
    };
}

export const building2Skills = {
    door: defineSkill({
        id: 'door',
        description: '放一扇门（占上下两格，上格由门物品自动补齐）；open=true 时放好用右键切换开关。目标格被占或上方不够高时明确拒绝。',
        tags: ['build', 'door', '门', '建造', '交互'],
        risk: 'medium',
        schema: {
            type: 'object',
            properties: {
                x: { type: 'integer' }, y: { type: 'integer' }, z: { type: 'integer' },
                block_name: { type: 'string', description: '门物品 id，默认 oak_door（任意 *_door）' },
                open: { type: 'boolean', description: 'true 时放好后右键切换开关' },
            },
            required: ['x', 'y', 'z'],
            additionalProperties: false,
        },
        precheck(args, state) {
            const name = blockNameOf(args, 'oak_door');
            if (!/_door$/.test(name)) return `${name} 不是门物品（需要 *_door）`;
            const p = target(args);
            if (p.y <= -64 || p.y >= 320) return `Y=${p.y} 超出世界高度`;
            const short = inventoryShortage(state, name, 1);
            if (short) return short;
            return doorCellProblem(state, p, name);
        },
        async run(ctx, args, { signal } = {}) {
            const p = target(args);
            const name = blockNameOf(args, 'oak_door');
            const r = await placeOnce(ctx, p, name, signal);
            const already = r.existing === name;
            let toggled = false;
            let toggleText = '';
            if (args.open === true && (r.placed || already)) {
                const use = await useAt(ctx, p, null, signal);
                toggled = use.ok;
                toggleText = use.text;
            }
            const parts = [];
            if (r.placed) {
                parts.push(`已在 (${p.x},${p.y},${p.z}) 放门 ${name}，上格 (${p.x},${p.y + 1},${p.z}) 由门物品自动补齐，门占两格`);
            } else if (already) {
                parts.push(`目标位置 (${p.x},${p.y},${p.z}) 已有方块 ${name}，跳过放置`);
            } else {
                parts.push(`放门失败：${r.text.slice(0, 120) || 'place_block 没有返回'}`);
            }
            if (args.open === true) {
                parts.push(toggled
                    ? `已执行开/关切换（open=${args.open}）`
                    : `开/关切换未确认：${toggleText.slice(0, 80) || 'use_on_block 没有返回'}`);
            } else {
                parts.push('门默认关闭；需要开关时传 open=true');
            }
            return { text: parts.join('；'), placed: r.placed, existing: already, toggled, open: args.open };
        },
        verify(before, after, args, result) {
            const p = target(args);
            const name = blockNameOf(args, 'oak_door');
            const text = textOf(result);
            const delta = inventoryDelta(before, after, name);
            const placed = delta < 0;
            const existing = existingFromText(text) === name;
            const grid = gridPairNote(after, [p, { x: p.x, y: p.y + 1, z: p.z }]);
            const toggle = toggleVerdict(result, args);
            const ok = (placed || existing) && grid.ok && (!toggle.wanted || toggle.toggled);
            return {
                ok,
                reason: `门 ${name} 背包变化 ${delta}${existing ? '；目标已有门' : ''}${grid.note}`
                    + `${toggle.wanted ? `；开/关切换=${toggle.toggled ? '已执行' : '未确认'}` : ''}`
                    + `${ok ? '' : '；没有两格门的证据'}`,
            };
        },
    }),

    trapdoor: defineSkill({
        id: 'trapdoor',
        description: '放一块活板门（单格）；open=true 时放好用右键切换开关，背包没减少且没有开关证据就判失败。',
        tags: ['build', 'trapdoor', '活板门', '交互'],
        risk: 'low',
        schema: {
            type: 'object',
            properties: {
                x: { type: 'integer' }, y: { type: 'integer' }, z: { type: 'integer' },
                block_name: { type: 'string', description: '默认 oak_trapdoor' },
                open: { type: 'boolean' },
            },
            required: ['x', 'y', 'z'],
            additionalProperties: false,
        },
        precheck(args, state) {
            const name = blockNameOf(args, 'oak_trapdoor');
            if (!/_trapdoor$/.test(name)) return `${name} 不是活板门（需要 *_trapdoor）`;
            const p = target(args);
            const short = inventoryShortage(state, name, 1);
            if (short) return short;
            const at = occupiedName(state, p);
            if (at && at !== name) return `目标格 (${cellLabel(p)}) 已有 ${at}，先 dig_block 挖掉或换位置`;
            return null;
        },
        async run(ctx, args, { signal } = {}) {
            const p = target(args);
            const name = blockNameOf(args, 'oak_trapdoor');
            const r = await placeOnce(ctx, p, name, signal);
            const already = r.existing === name;
            let toggled = false;
            let toggleText = '';
            if (args.open === true && (r.placed || already)) {
                const use = await useAt(ctx, p, null, signal);
                toggled = use.ok;
                toggleText = use.text;
            }
            const parts = [];
            if (r.placed) parts.push(`已在 (${p.x},${p.y},${p.z}) 放置活板门 ${name}（单格）`);
            else if (already) parts.push(`目标位置 (${p.x},${p.y},${p.z}) 已有方块 ${name}，跳过放置`);
            else parts.push(`放活板门失败：${r.text.slice(0, 120) || 'place_block 没有返回'}`);
            parts.push(args.open === true
                ? (toggled ? `已执行开/关切换（open=${args.open}）` : `开/关切换未确认：${toggleText.slice(0, 80) || 'use_on_block 没有返回'}`)
                : '活板门默认关闭');
            return { text: parts.join('；'), placed: r.placed, existing: already, toggled };
        },
        verify(before, after, args, result) {
            const name = blockNameOf(args, 'oak_trapdoor');
            const text = textOf(result);
            const delta = inventoryDelta(before, after, name);
            const placed = delta < 0;
            const existing = existingFromText(text) === name;
            const toggle = toggleVerdict(result, args);
            const ok = (placed || existing) && (!toggle.wanted || toggle.toggled);
            return {
                ok,
                reason: `活板门 ${name} 背包变化 ${delta}${existing ? '；目标已有活板门' : ''}`
                    + `${toggle.wanted ? `；开/关切换=${toggle.toggled ? '已执行' : '未确认'}` : ''}`,
            };
        },
    }),

    gate: defineSkill({
        id: 'gate',
        description: '放一扇栅栏门（单格，会自动连接相邻栅栏）；open=true 时右键切换开关。',
        tags: ['build', 'gate', '栅栏门', '交互'],
        risk: 'low',
        schema: {
            type: 'object',
            properties: {
                x: { type: 'integer' }, y: { type: 'integer' }, z: { type: 'integer' },
                block_name: { type: 'string', description: '默认 oak_fence_gate' },
                open: { type: 'boolean' },
            },
            required: ['x', 'y', 'z'],
            additionalProperties: false,
        },
        precheck(args, state) {
            const name = blockNameOf(args, 'oak_fence_gate');
            if (!/_fence_gate$/.test(name)) return `${name} 不是栅栏门（需要 *_fence_gate）`;
            const p = target(args);
            const short = inventoryShortage(state, name, 1);
            if (short) return short;
            const at = occupiedName(state, p);
            if (at && at !== name) return `目标格 (${cellLabel(p)}) 已有 ${at}，先 dig_block 挖掉或换位置`;
            return null;
        },
        async run(ctx, args, { signal } = {}) {
            const p = target(args);
            const name = blockNameOf(args, 'oak_fence_gate');
            const r = await placeOnce(ctx, p, name, signal);
            const already = r.existing === name;
            let toggled = false;
            let toggleText = '';
            if (args.open === true && (r.placed || already)) {
                const use = await useAt(ctx, p, null, signal);
                toggled = use.ok;
                toggleText = use.text;
            }
            const parts = [];
            if (r.placed) parts.push(`已在 (${p.x},${p.y},${p.z}) 放置栅栏门 ${name}（单格，自动连接相邻栅栏）`);
            else if (already) parts.push(`目标位置 (${p.x},${p.y},${p.z}) 已有方块 ${name}，跳过放置`);
            else parts.push(`放栅栏门失败：${r.text.slice(0, 120) || 'place_block 没有返回'}`);
            parts.push(args.open === true
                ? (toggled ? `已执行开/关切换（open=${args.open}）` : `开/关切换未确认：${toggleText.slice(0, 80) || 'use_on_block 没有返回'}`)
                : '栅栏门默认关闭');
            return { text: parts.join('；'), placed: r.placed, existing: already, toggled };
        },
        verify(before, after, args, result) {
            const name = blockNameOf(args, 'oak_fence_gate');
            const text = textOf(result);
            const delta = inventoryDelta(before, after, name);
            const placed = delta < 0;
            const existing = existingFromText(text) === name;
            const toggle = toggleVerdict(result, args);
            const ok = (placed || existing) && (!toggle.wanted || toggle.toggled);
            return {
                ok,
                reason: `栅栏门 ${name} 背包变化 ${delta}${existing ? '；目标已有栅栏门' : ''}`
                    + `${toggle.wanted ? `；开/关切换=${toggle.toggled ? '已执行' : '未确认'}` : ''}`,
            };
        },
    }),

    ladder: defineSkill({
        id: 'ladder',
        description: '沿 Y 向上连续放 count 格梯子；梯子必须贴在实体墙上，悬空会挂不住。第一格失败就停。',
        tags: ['build', 'ladder', '梯子', '上下'],
        risk: 'medium',
        schema: {
            type: 'object',
            properties: {
                x: { type: 'integer' }, y: { type: 'integer' }, z: { type: 'integer' },
                count: { type: 'integer', minimum: 1, maximum: 8, description: '默认 1' },
                direction: { type: 'string', enum: ['up'], description: '目前只支持向上叠放' },
            },
            required: ['x', 'y', 'z'],
            additionalProperties: false,
        },
        precheck(args, state) {
            if (args?.direction && args.direction !== 'up') return '梯子只支持 direction=up';
            const count = clampInt(args?.count, 1, 8, 1);
            return inventoryShortage(state, 'ladder', count);
        },
        async run(ctx, args, { signal } = {}) {
            const p = target(args);
            const count = clampInt(args.count, 1, 8, 1);
            const name = 'ladder';
            const targets = [];
            for (let i = 0; i < count; i++) targets.push({ x: p.x, y: p.y + i, z: p.z });
            const out = await placeSequence(ctx, targets, name, { signal });
            return sequenceResult({
                action: '已沿 Y 向上放置', name, total: count, out,
                notes: ['梯子需要背后有实体方块墙面，悬空会挂不住'],
            });
        },
        verify(before, after, args, result) {
            return verifySequence(before, after, 'ladder', result);
        },
    }),

    scaffolding: defineSkill({
        id: 'scaffolding',
        description: '沿 Y 向上连续放 count 格脚手架；底部/侧面没有支撑时明确失败，不假装叠上去了。',
        tags: ['build', 'scaffolding', '脚手架', '高空'],
        risk: 'medium',
        schema: {
            type: 'object',
            properties: {
                x: { type: 'integer' }, y: { type: 'integer' }, z: { type: 'integer' },
                count: { type: 'integer', minimum: 1, maximum: 16, description: '默认 1' },
            },
            required: ['x', 'y', 'z'],
            additionalProperties: false,
        },
        precheck(args, state) {
            const count = clampInt(args?.count, 1, 16, 1);
            return inventoryShortage(state, 'scaffolding', count);
        },
        async run(ctx, args, { signal } = {}) {
            const p = target(args);
            const count = clampInt(args.count, 1, 16, 1);
            const name = 'scaffolding';
            const targets = [];
            for (let i = 0; i < count; i++) targets.push({ x: p.x, y: p.y + i, z: p.z });
            const out = await placeSequence(ctx, targets, name, { signal });
            return sequenceResult({
                action: '已沿 Y 向上放置', name, total: count, out,
                notes: ['脚手架需要底部或侧面支撑，悬空段在方块更新时可能掉落'],
            });
        },
        verify(before, after, args, result) {
            return verifySequence(before, after, 'scaffolding', result);
        },
    }),

    stairs: defineSkill({
        id: 'stairs',
        description: '沿 X 或 Z 连续放 count 个楼梯；朝向由放置时视角决定，放歪需要人工调整。第一格失败就停。',
        tags: ['build', 'stairs', '楼梯', '建造'],
        risk: 'medium',
        schema: {
            type: 'object',
            properties: {
                x: { type: 'integer' }, y: { type: 'integer' }, z: { type: 'integer' },
                block_name: { type: 'string', description: '例如 oak_stairs / stone_brick_stairs' },
                count: { type: 'integer', minimum: 1, maximum: 8, description: '默认 1' },
                axis: { type: 'string', enum: ['x', 'z'], description: '默认 x' },
            },
            required: ['x', 'y', 'z', 'block_name'],
            additionalProperties: false,
        },
        precheck(args, state) {
            const name = blockNameOf(args, '');
            if (!/_stairs$/.test(name)) return `${name || '(缺少 block_name)'} 不是楼梯方块（需要 *_stairs）`;
            const count = clampInt(args?.count, 1, 8, 1);
            return inventoryShortage(state, name, count);
        },
        async run(ctx, args, { signal } = {}) {
            const p = target(args);
            const name = blockNameOf(args, '');
            const count = clampInt(args.count, 1, 8, 1);
            const axis = axisOf(args);
            const targets = [];
            for (let i = 0; i < count; i++) {
                targets.push({
                    x: p.x + (axis === 'x' ? i : 0),
                    y: p.y,
                    z: p.z + (axis === 'z' ? i : 0),
                });
            }
            const out = await placeSequence(ctx, targets, name, { signal });
            return sequenceResult({
                action: `已沿 ${axis.toUpperCase()} 放置`, name, total: count, out,
                notes: ['楼梯朝向取决于放置时视角，放歪需要人工调整'],
            });
        },
        verify(before, after, args, result) {
            return verifySequence(before, after, blockNameOf(args, ''), result);
        },
    }),

    slab: defineSkill({
        id: 'slab',
        description: '沿 X 或 Z 连续放 count 个台阶（默认占下半格）；第一格失败就停。',
        tags: ['build', 'slab', '台阶', '建造'],
        risk: 'low',
        schema: {
            type: 'object',
            properties: {
                x: { type: 'integer' }, y: { type: 'integer' }, z: { type: 'integer' },
                block_name: { type: 'string', description: '例如 oak_slab / stone_slab' },
                count: { type: 'integer', minimum: 1, maximum: 8, description: '默认 1' },
                axis: { type: 'string', enum: ['x', 'z'], description: '默认 x' },
            },
            required: ['x', 'y', 'z', 'block_name'],
            additionalProperties: false,
        },
        precheck(args, state) {
            const name = blockNameOf(args, '');
            if (!/_slab$/.test(name)) return `${name || '(缺少 block_name)'} 不是台阶方块（需要 *_slab）`;
            const count = clampInt(args?.count, 1, 8, 1);
            return inventoryShortage(state, name, count);
        },
        async run(ctx, args, { signal } = {}) {
            const p = target(args);
            const name = blockNameOf(args, '');
            const count = clampInt(args.count, 1, 8, 1);
            const axis = axisOf(args);
            const targets = [];
            for (let i = 0; i < count; i++) {
                targets.push({
                    x: p.x + (axis === 'x' ? i : 0),
                    y: p.y,
                    z: p.z + (axis === 'z' ? i : 0),
                });
            }
            const out = await placeSequence(ctx, targets, name, { signal });
            return sequenceResult({
                action: `已沿 ${axis.toUpperCase()} 放置`, name, total: count, out,
                notes: ['台阶默认占下半格'],
            });
        },
        verify(before, after, args, result) {
            return verifySequence(before, after, blockNameOf(args, ''), result);
        },
    }),

    fence: defineSkill({
        id: 'fence',
        description: '沿 X 或 Z 连续放 count 个栅栏（自动连接相邻栅栏/方块）；第一格失败就停。',
        tags: ['build', 'fence', '栅栏', '围栏'],
        risk: 'low',
        schema: {
            type: 'object',
            properties: {
                x: { type: 'integer' }, y: { type: 'integer' }, z: { type: 'integer' },
                block_name: { type: 'string', description: '默认 oak_fence' },
                count: { type: 'integer', minimum: 1, maximum: 16, description: '默认 1' },
                axis: { type: 'string', enum: ['x', 'z'], description: '默认 x' },
            },
            required: ['x', 'y', 'z'],
            additionalProperties: false,
        },
        precheck(args, state) {
            const name = blockNameOf(args, 'oak_fence');
            if (!/_fence$/.test(name)) return `${name} 不是栅栏方块（需要 *_fence；栅栏门请用 gate 技能）`;
            const count = clampInt(args?.count, 1, 16, 1);
            return inventoryShortage(state, name, count);
        },
        async run(ctx, args, { signal } = {}) {
            const p = target(args);
            const name = blockNameOf(args, 'oak_fence');
            const count = clampInt(args.count, 1, 16, 1);
            const axis = axisOf(args);
            const targets = [];
            for (let i = 0; i < count; i++) {
                targets.push({
                    x: p.x + (axis === 'x' ? i : 0),
                    y: p.y,
                    z: p.z + (axis === 'z' ? i : 0),
                });
            }
            const out = await placeSequence(ctx, targets, name, { signal });
            return sequenceResult({
                action: `已沿 ${axis.toUpperCase()} 放置`, name, total: count, out,
                notes: ['栅栏会自动连接相邻栅栏和实体方块'],
            });
        },
        verify(before, after, args, result) {
            return verifySequence(before, after, blockNameOf(args, 'oak_fence'), result);
        },
    }),

    sign_place: defineSkill({
        id: 'sign_place',
        description: '放一块告示牌并尝试右键写文字；体层不能输入 GUI 文字，牌子放成但文字仍需玩家/GUI 写入。',
        tags: ['build', 'sign', '告示牌', '文字'],
        risk: 'low',
        schema: {
            type: 'object',
            properties: {
                x: { type: 'integer' }, y: { type: 'integer' }, z: { type: 'integer' },
                block_name: { type: 'string', description: '默认 oak_sign' },
                text: { type: 'string', maxLength: 60, description: '想写的文字；体层只能记录，不能真的输入' },
            },
            required: ['x', 'y', 'z'],
            additionalProperties: false,
        },
        precheck(args, state) {
            const name = blockNameOf(args, 'oak_sign');
            if (!/sign$/.test(name)) return `${name} 不是告示牌（需要 *_sign / *_hanging_sign）`;
            const p = target(args);
            const at = occupiedName(state, p);
            if (at && at !== name) return `目标格 (${cellLabel(p)}) 已有 ${at}，先 dig_block 挖掉或换位置`;
            return inventoryShortage(state, name, 1);
        },
        async run(ctx, args, { signal } = {}) {
            const p = target(args);
            const name = blockNameOf(args, 'oak_sign');
            const r = await placeOnce(ctx, p, name, signal);
            const already = r.existing === name;
            let useText = '';
            if (r.placed || already) {
                const use = await useAt(ctx, p, null, signal);
                useText = use.text;
            }
            const parts = [];
            if (r.placed) parts.push(`已在 (${p.x},${p.y},${p.z}) 放置告示牌 ${name}`);
            else if (already) parts.push(`目标位置 (${p.x},${p.y},${p.z}) 已有方块 ${name}，跳过放置`);
            else parts.push(`放告示牌失败：${r.text.slice(0, 120) || 'place_block 没有返回'}`);
            if (r.placed || already) {
                parts.push(args.text
                    ? `牌子已放但文字需玩家/GUI 写入（体层只能右键：${useText.slice(0, 60) || '无返回'}）`
                    : '未提供 text，牌子保持空白');
            }
            return { text: parts.join('；'), placed: r.placed, existing: already, textWritten: false };
        },
        verify(before, after, args, result) {
            const name = blockNameOf(args, 'oak_sign');
            const text = textOf(result);
            const delta = inventoryDelta(before, after, name);
            const placed = delta < 0;
            const existing = existingFromText(text) === name;
            const ok = placed || existing;
            return {
                ok,
                reason: `告示牌 ${name} 背包变化 ${delta}${existing ? '；目标已有告示牌' : ''}`
                    + `${args?.text ? '；文字需玩家/GUI 写入（体层未写入文字）' : ''}`
                    + `${ok ? '' : '；没有放置证据'}`,
            };
        },
    }),

    bed_place: defineSkill({
        id: 'bed_place',
        description: '放一张床（占两格，床头默认朝南 z+1）；两格中任意一格被占就拒绝并提示先挖。',
        tags: ['build', 'bed', '床', '休息'],
        risk: 'low',
        schema: {
            type: 'object',
            properties: {
                x: { type: 'integer' }, y: { type: 'integer' }, z: { type: 'integer' },
                block_name: { type: 'string', description: '默认 red_bed（任意 *_bed）' },
            },
            required: ['x', 'y', 'z'],
            additionalProperties: false,
        },
        precheck(args, state) {
            const name = blockNameOf(args, 'red_bed');
            if (!/_bed$/.test(name)) return `${name} 不是床（需要 *_bed）`;
            const p = target(args);
            const short = inventoryShortage(state, name, 1);
            if (short) return short;
            return bedCellProblem(state, p, name);
        },
        async run(ctx, args, { signal } = {}) {
            const p = target(args);
            const name = blockNameOf(args, 'red_bed');
            const r = await placeOnce(ctx, p, name, signal);
            const already = r.existing === name;
            const head = { x: p.x, y: p.y, z: p.z + 1 };
            const parts = [];
            if (r.placed) {
                parts.push(`已在 (${p.x},${p.y},${p.z}) 放床 ${name}，占两格（床头朝南 (${cellLabel(head)})，第二格由床物品自动补齐）`);
            } else if (already) {
                parts.push(`目标位置 (${p.x},${p.y},${p.z}) 已有方块 ${name}，跳过放置`);
            } else {
                parts.push(`放床失败：${r.text.slice(0, 120) || 'place_block 没有返回'}`);
                parts.push(`床需要两格：(${cellLabel(p)}) 与 (${cellLabel(head)}) 都必须是空气，被占就先 dig_block`);
            }
            return { text: parts.join('；'), placed: r.placed, existing: already, head };
        },
        verify(before, after, args, result) {
            const p = target(args);
            const name = blockNameOf(args, 'red_bed');
            const text = textOf(result);
            const delta = inventoryDelta(before, after, name);
            const placed = delta < 0;
            const existing = existingFromText(text) === name;
            const grid = gridPairNote(after, [p, { x: p.x, y: p.y, z: p.z + 1 }]);
            const ok = (placed || existing) && grid.ok;
            return {
                ok,
                reason: `床 ${name} 背包变化 ${delta}，占两格（z+1 朝南）${existing ? '；目标已有床' : ''}${grid.note}`
                    + `${ok ? '' : '；没有两格床的证据'}`,
            };
        },
    }),

    chest_place: defineSkill({
        id: 'chest_place',
        description: '放箱子/木桶用于存放物品；目标格已有别的方块时失败并提示先 dig_block，不假装放好了。',
        tags: ['build', 'chest', 'barrel', '箱子', '储物'],
        risk: 'low',
        schema: {
            type: 'object',
            properties: {
                x: { type: 'integer' }, y: { type: 'integer' }, z: { type: 'integer' },
                block_name: { type: 'string', enum: ['chest', 'trapped_chest', 'barrel'], description: '默认 chest' },
            },
            required: ['x', 'y', 'z'],
            additionalProperties: false,
        },
        precheck(args, state) {
            const name = blockNameOf(args, 'chest');
            if (!/^(chest|trapped_chest|barrel)$/.test(name)) return `${name} 不是箱子/木桶（chest / trapped_chest / barrel）`;
            const p = target(args);
            const short = inventoryShortage(state, name, 1);
            if (short) return short;
            const at = occupiedName(state, p);
            if (at && at !== name) return `目标格 (${cellLabel(p)}) 已有 ${at}，先 dig_block 挖掉再放 ${name}`;
            return null;
        },
        async run(ctx, args, { signal } = {}) {
            const p = target(args);
            const name = blockNameOf(args, 'chest');
            const r = await placeOnce(ctx, p, name, signal);
            const already = r.existing === name;
            let text;
            if (already) {
                text = `目标位置 (${p.x},${p.y},${p.z}) 已有方块 ${name}，视为完成，可直接用 chest_action 存取`;
            } else if (r.placed) {
                text = `已在 (${p.x},${p.y},${p.z}) 放置 ${name}，之后可用 chest_action 存取`;
            } else if (r.existing) {
                text = `放 ${name} 失败：目标位置 (${p.x},${p.y},${p.z}) 已有 ${r.existing}，先 dig_block 挖掉再放`;
            } else {
                text = `放 ${name} 失败：${r.text.slice(0, 120) || 'place_block 没有返回'}`;
            }
            return { text, placed: r.placed, existing: already, occupied: r.existing };
        },
        verify(before, after, args, result) {
            const name = blockNameOf(args, 'chest');
            const text = textOf(result);
            const delta = inventoryDelta(before, after, name);
            const existing = existingFromText(text);
            if (delta < 0) return { ok: true, reason: `${name} 背包变化 ${delta}，已消耗一个 ${name}` };
            if (existing === name) return { ok: true, reason: `目标位置已有 ${name}，视为完成` };
            return {
                ok: false,
                reason: `${name} 背包变化 ${delta}，目标未变成 ${name}${existing ? `（已有 ${existing}）` : ''}；${text.slice(0, 100)}`,
            };
        },
    }),

    bridge: defineSkill({
        id: 'bridge',
        description: '在脚下前方沿 X/Z 连续铺桥，每格真实消耗背包；第一格失败就停。不能在水/岩浆上铺，起铺点高差 >1 会先走位。',
        tags: ['build', 'bridge', '桥', '铺路'],
        risk: 'medium',
        schema: {
            type: 'object',
            properties: {
                x: { type: 'integer' }, y: { type: 'integer' }, z: { type: 'integer' },
                block_name: { type: 'string', description: '桥面方块，例如 cobblestone / oak_planks' },
                count: { type: 'integer', minimum: 1, maximum: 16 },
                axis: { type: 'string', enum: ['x', 'z'], description: '默认 x' },
            },
            required: ['x', 'y', 'z', 'block_name', 'count'],
            additionalProperties: false,
        },
        precheck(args, state) {
            const name = blockNameOf(args, '');
            if (!name) return '缺少 block_name';
            if (/^(air|water|lava|bucket|water_bucket|lava_bucket)$/.test(name)) return `${name} 不能用来铺桥，要选实体方块`;
            const count = clampInt(args?.count, 1, 16, 1);
            const short = inventoryShortage(state, name, count);
            if (short) return short;
            const env = dangerEnv(state);
            if (env) return env;
            const p = target(args);
            const axis = axisOf(args);
            for (let i = 0; i < count; i++) {
                const t = { x: p.x + (axis === 'x' ? i : 0), y: p.y, z: p.z + (axis === 'z' ? i : 0) };
                const fluid = fluidName(state, t);
                if (fluid) return `桥面 (${cellLabel(t)}) 是 ${fluid}，不能在水/岩浆上直接铺桥，先填埋或换路线`;
            }
            return null;
        },
        async run(ctx, args, { signal } = {}) {
            const p = target(args);
            const name = blockNameOf(args, '');
            const count = clampInt(args.count, 1, 16, 1);
            const axis = axisOf(args);
            await ensureNear(ctx, p, signal);
            const targets = [];
            for (let i = 0; i < count; i++) {
                targets.push({ x: p.x + (axis === 'x' ? i : 0), y: p.y, z: p.z + (axis === 'z' ? i : 0) });
            }
            const out = await placeSequence(ctx, targets, name, { signal });
            return sequenceResult({
                action: `已沿 ${axis.toUpperCase()} 铺桥`, name, total: count, out,
                notes: out.failed.length
                    ? ['桥面在失败处停下，前方格不要硬跳，先补支撑/清障']
                    : [],
            });
        },
        verify(before, after, args, result) {
            const name = blockNameOf(args, '');
            const verdict = verifySequence(before, after, name, result);
            const placed = Number(result?.placedCount ?? 0);
            const wanted = clampInt(args?.count, 1, 16, 1);
            return {
                ok: verdict.ok,
                reason: `${verdict.reason}；成功 ${placed}/${wanted} 格`,
            };
        },
    }),

    pillar_up: defineSkill({
        id: 'pillar_up',
        description: 'MC 柱子上行：跳起在脚下放方块。体层没有跳跃，这里退化为从当前 Y 向上逐格叠放；要真正站上去需要玩家/插件支持跳跃。',
        tags: ['build', 'pillar', '柱子', '上行'],
        risk: 'high',
        schema: {
            type: 'object',
            properties: {
                block_name: { type: 'string', description: '搭柱子的方块，例如 cobblestone' },
                count: { type: 'integer', minimum: 1, maximum: 8 },
            },
            required: ['block_name', 'count'],
            additionalProperties: false,
        },
        precheck(args, state) {
            const name = blockNameOf(args, '');
            if (!name) return '缺少 block_name';
            if (/^(air|water|lava|water_bucket|lava_bucket)$/.test(name)) return `${name} 不能用来搭柱子，要选实体方块`;
            const count = clampInt(args?.count, 1, 8, 1);
            const short = inventoryShortage(state, name, count);
            if (short) return short;
            const env = dangerEnv(state);
            if (env) return env;
            const base = pos(state);
            for (let i = 0; i < count; i += 1) {
                const cell = { x: base.x, y: base.y + i, z: base.z };
                const fluid = fluidName(state, cell);
                if (fluid) return `柱位 (${cellLabel(cell)}) 是 ${fluid}，不能在水/岩浆里搭柱子，先换位置`;
            }
            return null;
        },
        async run(ctx, args, { signal } = {}) {
            const name = blockNameOf(args, '');
            const count = clampInt(args.count, 1, 8, 1);
            const state = await ctx.body.getState({ fresh: true });
            const base = pos(state);
            const targets = [];
            for (let i = 0; i < count; i++) targets.push({ x: base.x, y: base.y + i, z: base.z });
            const out = await placeSequence(ctx, targets, name, { signal });
            const result = sequenceResult({
                action: '已从当前位置向上叠放', name, total: count, out,
                notes: ['体层没有跳跃：方块叠上去了，但要真正站上去需要玩家/插件支持跳跃（跳起在脚下放方块）'],
            });
            return { ...result, base };
        },
        verify(before, after, args, result) {
            return verifySequence(before, after, blockNameOf(args, ''), result);
        },
    }),

    descend_safe: defineSkill({
        id: 'descend_safe',
        description: '安全下降：逐格挖掉脚下方块并走下去；掉血 >=4 或 Y 没下降就判失败，建议改用梯子/水或减小 depth。',
        tags: ['build', 'descend', '下降', '安全'],
        risk: 'high',
        schema: {
            type: 'object',
            properties: {
                depth: { type: 'integer', minimum: 1, maximum: 8, description: '下降几格，默认 1' },
            },
            additionalProperties: false,
        },
        precheck(args, state) {
            const env = dangerEnv(state);
            if (env) return env;
            const hp = Number(state?.health ?? 20);
            if (hp <= 6) return `血量 ${hp} 太低，先回血再安全下降`;
            return null;
        },
        async run(ctx, args, { signal } = {}) {
            const depth = clampInt(args?.depth, 1, 8, 1);
            const start = await ctx.body.getState({ fresh: true });
            const startP = pos(start);
            const notes = [];
            let below = { x: startP.x, y: startP.y - 1, z: startP.z };
            for (let i = 0; i < depth; i++) {
                if (signal?.aborted) throw new Error('aborted');
                let digText = '';
                try {
                    const dig = await ctx.bus.run('dig_block', { ...below },
                        { priority: 50, timeoutMs: DIG_TIMEOUT, signal });
                    digText = textOf(dig);
                } catch (err) {
                    digText = `挖掘异常：${err?.message || err}`;
                }
                try {
                    await ctx.bus.run('go_to_position', { ...below, range: 1 },
                        { priority: 50, timeoutMs: WALK_TIMEOUT, signal });
                } catch {}
                notes.push(`Y=${below.y}：${digText.slice(0, 40)}`);
                below = { ...below, y: below.y - 1 };
            }
            let end = null;
            try {
                end = await ctx.body.getState({ fresh: true });
            } catch {}
            const endP = pos(end);
            const startHp = Number(start?.health ?? 20);
            const endHp = Number(end?.health ?? startHp);
            const damage = startHp - endHp;
            return {
                text: `下降 Y ${startP.y}->${endP.y}（${startP.y - endP.y} 格），掉血 ${damage} 点；${notes.slice(-2).join('；')}`,
                startY: startP.y,
                endY: endP.y,
                damage,
            };
        },
        verify(before, after, args, result) {
            const startY = Number(pos(before).y);
            const endY = Number(pos(after).y);
            const drop = startY - endY;
            const damage = Number(before?.health ?? 20) - Number(after?.health ?? 20);
            const ok = drop >= 1 && damage < 4;
            const warn = damage >= 4 ? '；摔伤过大，改用梯子/水桶缓冲或减小 depth' : '';
            return {
                ok,
                reason: `Y ${startY}->${endY}（下降 ${drop} 格），掉血 ${damage} 点（要求 <4）${warn}`,
            };
        },
    }),
};
