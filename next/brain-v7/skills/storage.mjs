// Storage skills: single chest action, multi-item store, targeted withdraw,
// and inventory cleanup via the chest_organizer plugin.
//
// The body opens the nearest chest/barrel/trapped_chest and moves items; this
// layer decides what is safe to store, tries the next known chest when one is
// full, and refuses to call a text-only success a real deposit.

import {
    defineSkill, inventoryCount, itemCountTotal, freeSlots, notFailed, textOf,
} from './_core.mjs';

// Never let "store everything" wipe the survival kit.
const ESSENTIAL_RE = /(_hoe|_pickaxe|_axe|_shovel|_sword|_helmet|_chestplate|_leggings|_boots|torch|bread|_seeds|carrot|potato|beetroot|bucket|bed)/i;
const CHEST_LINE_RE = /(?:chest|barrel|trapped_chest)\((-?\d+),(-?\d+),(-?\d+)\)/;
const FULL_RE = /destination full|已满|满箱|满了|装不下/i;

function knownChestTargets(state) {
    const out = [];
    for (const line of state?.knownChestsSummary || []) {
        const m = String(line).match(CHEST_LINE_RE);
        if (m) out.push({ x: Number(m[1]), y: Number(m[2]), z: Number(m[3]) });
    }
    return out;
}

function coordArgs(args) {
    if (args?.x === undefined || args?.y === undefined || args?.z === undefined) return {};
    return { x: Number(args.x), y: Number(args.y), z: Number(args.z) };
}

function targetLabel(t) {
    return t ? `${t.x},${t.y},${t.z}` : 'nearest';
}

function decreasedItems(before, after) {
    const names = new Set([
        ...Object.keys(before?.inventory || {}),
        ...Object.keys(after?.inventory || {}),
    ]);
    return [...names].filter(n => inventoryCount(after, n) < inventoryCount(before, n));
}

export const storageSkills = {
    chest: defineSkill({
        id: 'chest',
        tool: 'chest_action',
        description: '与箱子/木桶交互：list 查看内容、withdraw 取出、deposit 存入；会自动走到箱子旁，无需先 goto。',
        tags: ['storage', 'chest', '箱子', '存取', '仓库'],
        risk: 'low',
        schema: {
            type: 'object',
            properties: {
                action: { type: 'string', enum: ['list', 'withdraw', 'deposit'] },
                item_name: { type: 'string' },
                count: { type: 'integer', minimum: 1, maximum: 64 },
                radius: { type: 'integer', minimum: 4, maximum: 32 },
                x: { type: 'integer' },
                y: { type: 'integer' },
                z: { type: 'integer' },
            },
            required: ['action'],
            additionalProperties: false,
        },
        precheck(args) {
            if (args.action !== 'list' && !String(args.item_name || '').trim()) return 'withdraw/deposit 必须给 item_name';
            return null;
        },
        verify(before, after, args, result) {
            const text = textOf(result);
            if (args.action === 'list') {
                const ok = text.trim().length > 0 && notFailed(text);
                return { ok, reason: ok ? `箱子内容：${text.slice(0, 100)}` : `查看箱子失败：${text.slice(0, 120) || '没有返回内容'}` };
            }
            const delta = inventoryCount(after, args.item_name) - inventoryCount(before, args.item_name);
            const ok = args.action === 'withdraw' ? delta > 0 : delta < 0;
            return {
                ok,
                reason: ok
                    ? `${args.item_name} 背包变化 ${delta >= 0 ? '+' : ''}${delta}（${args.action}）`
                    : `${args.item_name} 背包变化 ${delta >= 0 ? '+' : ''}${delta}，文本成功但背包没变：${text.slice(0, 100)}`,
            };
        },
    }),

    store: defineSkill({
        id: 'store',
        description: '把多种物品存入箱子（自动走过去，无需先 goto/list）；某个箱子满了会换下一个已知箱子；数量写 all 表示全部存入。',
        tags: ['storage', 'store', '存箱', '收纳', 'busy'],
        risk: 'low',
        schema: {
            type: 'object',
            properties: {
                items: { type: 'object', description: '物品名->数量，例如 {"cobblestone":64,"wheat":"all"}' },
                radius: { type: 'integer', minimum: 4, maximum: 32 },
                x: { type: 'integer' },
                y: { type: 'integer' },
                z: { type: 'integer' },
            },
            required: ['items'],
            additionalProperties: false,
        },
        precheck(args, state) {
            const items = args?.items && typeof args?.items === 'object' ? args.items : {};
            const names = Object.keys(items);
            if (!names.length) return 'items 不能为空';
            for (const [name, count] of Object.entries(items)) {
                if (String(count).toLowerCase() === 'all' && ESSENTIAL_RE.test(name)) {
                    return `${name} 是生存必需品/种子，不能用 all 全部存入`;
                }
            }
            const present = names.filter(n => inventoryCount(state, n) > 0);
            if (!present.length) return `背包里没有要存入的物品（${names.join(',')}）`;
            return null;
        },
        async run(ctx, args, { signal } = {}) {
            const items = args.items && typeof args.items === 'object' ? args.items : {};
            const state = await ctx.body.getState({ fresh: true }).catch(() => null);
            const fixed = coordArgs(args);
            let targets = Object.keys(fixed).length ? [fixed] : knownChestTargets(state);
            if (!targets.length) targets = [null];
            const out = [];
            for (const [item, raw] of Object.entries(items)) {
                const total = inventoryCount(state, item);
                let remaining = String(raw).toLowerCase() === 'all'
                    ? total
                    : Math.max(1, Number(raw) || 64);
                if (remaining <= 0) {
                    out.push(`${item}: 背包里没有，跳过`);
                    continue;
                }
                for (const t of targets) {
                    if (signal?.aborted) throw new Error('aborted');
                    const r = await ctx.bus.run('chest_action', {
                        action: 'deposit',
                        item_name: item,
                        count: remaining,
                        radius: Number(args.radius || 16),
                        ...(t || {}),
                    }, { priority: 50, timeoutMs: 60000, signal });
                    const text = textOf(r);
                    out.push(`${item}@${targetLabel(t)}: ${text.slice(0, 80)}`);
                    const moved = text.match(/已存入\s*(\d+)/);
                    if (moved) {
                        remaining -= Number(moved[1]);
                        if (remaining <= 0) break;
                        // Still has items left: try the next known chest.
                    } else if (!FULL_RE.test(text)) {
                        break; // not a capacity problem: stop retrying other chests
                    }
                }
            }
            return { text: out.join(' | ') || '没有可存入的物品。' };
        },
        verify(before, after, args) {
            const wanted = Object.keys(args?.items || {});
            const changed = wanted.filter(i => inventoryCount(after, i) < inventoryCount(before, i));
            return {
                ok: changed.length > 0,
                reason: changed.length
                    ? `已存入 ${changed.join(',')}`
                    : `没有任何物品减少，存箱未发生（背包总量 ${itemCountTotal(before)}，空位 ${freeSlots(before)}）`,
            };
        },
    }),

    withdraw: defineSkill({
        id: 'withdraw',
        description: '按名字从箱子取指定数量物品；先看一眼箱子内容（失败不阻塞），再真取，验收看背包是否增加。',
        tags: ['storage', 'withdraw', '取物', '拿', '箱子'],
        risk: 'low',
        schema: {
            type: 'object',
            properties: {
                item_name: { type: 'string' },
                count: { type: 'integer', minimum: 1, maximum: 64 },
                radius: { type: 'integer', minimum: 4, maximum: 32 },
                x: { type: 'integer' },
                y: { type: 'integer' },
                z: { type: 'integer' },
            },
            required: ['item_name', 'count'],
            additionalProperties: false,
        },
        async run(ctx, args, { signal } = {}) {
            const radius = Number(args.radius || 16);
            const coords = coordArgs(args);
            // Listing is best effort: a missing chest is reported by the withdraw call.
            try {
                const listRes = await ctx.bus.run('chest_action',
                    { action: 'list', radius, ...coords },
                    { priority: 50, timeoutMs: 30000, signal });
                ctx.log?.(`[storage] 箱子内容：${textOf(listRes).slice(0, 100)}`);
            } catch (err) {
                ctx.log?.(`[storage] 查看箱子失败（不影响取物）：${err?.message || err}`);
            }
            const res = await ctx.bus.run('chest_action', {
                action: 'withdraw',
                item_name: String(args.item_name).trim(),
                count: Number(args.count),
                radius,
                ...coords,
            }, { priority: 50, timeoutMs: 60000, signal });
            return { text: textOf(res) };
        },
        verify(before, after, args, result) {
            const delta = inventoryCount(after, args.item_name) - inventoryCount(before, args.item_name);
            return {
                ok: delta > 0,
                reason: `${args.item_name} 背包变化 ${delta >= 0 ? '+' : ''}${delta}${delta > 0 ? '' : `（未取到：${textOf(result).slice(0, 100)}）`}`,
            };
        },
    }),

    organize: defineSkill({
        id: 'organize',
        description: '用 chest_organizer 插件把背包杂物整理进附近箱子；插件报成功但背包没腾出东西时判为失败。',
        tags: ['storage', 'organize', '整理', '清理背包', '箱子'],
        risk: 'low',
        schema: {
            type: 'object',
            properties: {
                radius: { type: 'integer', minimum: 4, maximum: 32, description: '整理半径，默认 12' },
            },
            additionalProperties: false,
        },
        async run(ctx, args, { signal } = {}) {
            const radius = Math.max(4, Math.min(32, Number(args?.radius) || 12));
            const res = await ctx.bus.run('use_plugin',
                { plugin_name: 'chest_organizer', params: { radius } },
                { priority: 50, timeoutMs: 120000, signal });
            return { text: textOf(res) };
        },
        verify(before, after, args, result) {
            const text = textOf(result);
            const slotsUp = freeSlots(after) > freeSlots(before);
            const okText = text.trim().length > 0 && notFailed(text);
            const moved = decreasedItems(before, after);
            const ok = (slotsUp || okText) && moved.length > 0;
            return {
                ok,
                reason: ok
                    ? `已整理：${moved.join(',')} 出包，空位 ${freeSlots(before)}->${freeSlots(after)}`
                    : `插件文本成功但背包没变化（空位 ${freeSlots(before)}->${freeSlots(after)}，减少物品 ${moved.length} 类）：${text.slice(0, 100)}`,
            };
        },
    }),
};
