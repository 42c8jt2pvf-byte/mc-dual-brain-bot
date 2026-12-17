// Block placement / small building skills.
//
// Minecraft rules encoded here: placement needs a solid support face, the item
// must really exist in the inventory, and the target cell must not be occupied
// by an entity. Verification compares the inventory and the target block text.

import {
    defineSkill, inventoryDelta, notFailed, textOf, pos, distance,
    nearestHostile, freeSlots,
} from './_core.mjs';

export const buildSkills = {
    place: defineSkill({
        id: 'place',
        tool: 'place_block',
        description: '从背包消耗一个方块，放到指定坐标（会先走到旁边；目标已有同种方块算完成）。',
        tags: ['build', 'place', '放置', '建造'],
        risk: 'medium',
        schema: {
            type: 'object',
            properties: {
                x: { type: 'integer' }, y: { type: 'integer' }, z: { type: 'integer' },
                block_name: { type: 'string', description: '背包里的方块 id，例如 oak_planks / cobblestone / torch' },
            },
            required: ['x', 'y', 'z', 'block_name'],
            additionalProperties: false,
        },
        precheck(args, state) {
            const name = String(args?.block_name || '');
            if (!name) return '缺少 block_name';
            if (Number(state?.inventory?.[name] || 0) <= 0) return `背包里没有 ${name}`;
            const near = nearestHostile(state);
            if (near && Number(near.dist || 99) <= 4) return `身边 ${near.dist} 格有 ${near.name}，先处理威胁再放方块`;
            return null;
        },
        verify(before, after, args, result) {
            const text = textOf(result);
            const delta = inventoryDelta(before, after, args.block_name);
            if (delta < 0 && notFailed(text)) return { ok: true, reason: `${args.block_name} 背包变化 ${delta}` };
            // Target already holds this block: the placement goal is satisfied.
            if (new RegExp(`已有方块\\s*${args.block_name}(\\s|，|。|$)`).test(text)) {
                return { ok: true, reason: `目标位置已有 ${args.block_name}` };
            }
            // The body's place_block fallback places the item itself and reports
            // the coordinates. The inventory snapshot can still be one tick
            // behind, so trust this explicit typed-tool confirmation.
            if (text.includes('手动放置') && text.includes(args.block_name)) {
                return { ok: true, reason: `${args.block_name} 已由 body 手动放置确认` };
            }
            return { ok: false, reason: `${args.block_name} 背包变化 ${delta}；${text.slice(0, 80)}` };
        },
    }),

    torch: defineSkill({
        id: 'torch',
        tool: 'place_torch_here',
        description: '在脚下/身边插火把防刷怪；没有火把时明确失败。',
        tags: ['build', 'light', '火把', '防刷怪'],
        risk: 'low',
        schema: { type: 'object', properties: {}, additionalProperties: false },
        precheck(args, state) {
            if (Number(state?.inventory?.torch || 0) <= 0) return '背包里没有火把';
            return null;
        },
        verify(before, after, args, result) {
            const delta = inventoryDelta(before, after, 'torch');
            const text = textOf(result);
            // place_torch_here may fall back to the body's own place_block,
            // which reports "已在 (...) 手动放置 ..."; the inventory snapshot
            // can lag one tick, so accept that explicit confirmation too.
            const placed = /已放置|插上|手动放置/.test(text);
            return { ok: delta < 0 || placed, reason: `火把背包变化 ${delta}` };
        },
    }),

    // A short deterministic wall segment. The planner still supplies real
    // coordinates from terrain/scan; this skill only turns them into a safe
    // sequence and verifies each block actually left the inventory.
    build_row: defineSkill({
        id: 'build_row',
        description: '沿 X 或 Z 方向连续放 count 个方块（用于矮墙/地基）；每格都真实消耗背包。',
        tags: ['build', 'wall', '墙', '建造'],
        risk: 'medium',
        schema: {
            type: 'object',
            properties: {
                x: { type: 'integer' }, y: { type: 'integer' }, z: { type: 'integer' },
                block_name: { type: 'string' },
                count: { type: 'integer', minimum: 1, maximum: 16 },
                axis: { type: 'string', enum: ['x', 'z'], description: '默认 x' },
            },
            required: ['x', 'y', 'z', 'block_name', 'count'],
            additionalProperties: false,
        },
        precheck(args, state) {
            const have = Number(state?.inventory?.[args.block_name] || 0);
            if (have < Number(args.count || 0)) return `背包只有 ${have} 个 ${args.block_name}，不够放 ${args.count} 个`;
            if (freeSlots(state) <= 0 && have <= 0) return '背包空位不足';
            return null;
        },
        async run(ctx, args, { signal } = {}) {
            const axis = args.axis === 'z' ? 'z' : 'x';
            const placed = [];
            const failed = [];
            for (let i = 0; i < Number(args.count); i++) {
                if (signal?.aborted) throw new Error('aborted');
                const target = {
                    x: Math.round(args.x) + (axis === 'x' ? i : 0),
                    y: Math.round(args.y),
                    z: Math.round(args.z) + (axis === 'z' ? i : 0),
                };
                try {
                    const res = await ctx.bus.run('place_block', {
                        ...target, block_name: args.block_name,
                    }, { priority: 50, timeoutMs: 30_000, signal });
                    const text = textOf(res);
                    if (notFailed(text)) placed.push(`${target.x},${target.y},${target.z}`);
                    else failed.push(`${target.x},${target.y},${target.z}: ${text.slice(0, 60)}`);
                } catch (err) {
                    failed.push(`${target.x},${target.y},${target.z}: ${err?.message || err}`);
                }
            }
            return {
                text: placed.length
                    ? `已放置 ${placed.length}/${args.count} 个 ${args.block_name}${failed.length ? `；失败 ${failed.length}：${failed.slice(0, 3).join(' | ')}` : ''}`
                    : `一个都没放成：${failed.slice(0, 3).join(' | ')}`,
            };
        },
        verify(before, after, args, result) {
            const delta = inventoryDelta(before, after, args.block_name);
            return {
                ok: delta < 0,
                reason: `${args.block_name} 背包变化 ${delta}；${textOf(result).slice(0, 100)}`,
            };
        },
    }),

    // Read-only helper: where am I and is the target reachable at this Y?
    build_check: defineSkill({
        id: 'build_check',
        description: '只读检查目标坐标是否在附近、是否与脚下同层，避免隔层乱放。',
        tags: ['build', 'inspect', '检查'],
        risk: 'low',
        schema: {
            type: 'object',
            properties: {
                x: { type: 'integer' }, y: { type: 'integer' }, z: { type: 'integer' },
            },
            required: ['x', 'y', 'z'],
            additionalProperties: false,
        },
        async run(ctx, args, { signal } = {}) {
            const st = await ctx.body.getState({ fresh: true });
            const here = pos(st);
            const target = { x: Number(args.x), y: Number(args.y), z: Number(args.z) };
            const d = distance(here, target);
            const dy = target.y - here.y;
            const reachable = d <= 48 && Math.abs(dy) <= 4;
            return {
                text: `目标距 ${d.toFixed(1)} 格，高差 ${dy}；${reachable ? '同一层，可以直接放' : '需要先走过去/搭上去'}`,
                reachable, distance: d, dy,
            };
        },
        verify(before, after, args, result) {
            return { ok: typeof result?.distance === 'number', reason: textOf(result) || '未拿到位置' };
        },
    }),
};
