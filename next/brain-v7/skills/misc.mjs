// Basic survival / social skills.
//
// These are thin on purpose: the body already owns the mechanics. The skill
// layer adds the Minecraft rules that keep the bot honest (do not eat at full
// hunger, do not toss tools, do not claim a chat message changed the world).

import {
    defineSkill, inventoryDelta, inventoryCount, notFailed, textOf,
    hostiles, nearestHostile,
} from './_core.mjs';

const PROTECTED = /(sword|pickaxe|axe|shovel|hoe|bow|crossbow|shield|helmet|chestplate|leggings|boots|elytra|totem|bucket|torch|bread|cooked_|apple|carrot|potato|wheat_seeds|bed)/i;

export const miscSkills = {
    eat: defineSkill({
        id: 'eat',
        tool: 'eat_food',
        description: '吃背包里的食物恢复饥饿/血量；饱食且满血时不会浪费食物。',
        tags: ['survival', 'food', 'heal', '吃', '回血'],
        risk: 'low',
        schema: {
            type: 'object',
            properties: {
                food_name: { type: 'string', description: '可选，指定食物；默认让 body 自动挑' },
                target_food: { type: 'integer', minimum: 1, maximum: 20, description: '吃到多少饥饿值，默认 18' },
            },
            additionalProperties: false,
        },
        precheck(args, state) {
            const food = Number(state?.food ?? 20);
            const hp = Number(state?.health ?? 20);
            const target = Number(args?.target_food || 18);
            if (food >= 20 && hp >= 20) return '饱食且满血，不需要吃';
            if (food >= target && hp >= 20) return `饥饿 ${food} 已到目标 ${target}，不需要吃`;
            if (inventoryCount(state, 'golden_apple') > 0 && hp <= 6) return null;
            const inv = state?.inventory || {};
            const hasFood = Object.keys(inv).some(i => /(bread|cooked_|beef|porkchop|mutton|chicken|cod|salmon|apple|carrot|potato|beetroot|melon_slice|sweet_berries|glow_berries|dried_kelp)/.test(i) && Number(inv[i]) > 0);
            if (!hasFood) return '背包里没有可吃食物';
            return null;
        },
        verify(before, after, args, result) {
            const foodUp = Number(after?.food || 0) > Number(before?.food || 0);
            const hpUp = Number(after?.health || 0) > Number(before?.health || 0);
            const ate = /已吃下|吃下|食用|进食/.test(textOf(result));
            return {
                ok: foodUp || hpUp || (ate && Number(after?.food || 0) >= Number(before?.food || 0)),
                reason: `饥饿 ${before?.food}->${after?.food}，血量 ${before?.health}->${after?.health}`,
            };
        },
    }),

    sleep: defineSkill({
        id: 'sleep',
        tool: 'sleep_in_bed',
        description: '找附近的床睡觉跳过夜晚；附近有敌对生物时先不睡。',
        tags: ['survival', 'night', 'bed', '睡觉', '过夜'],
        risk: 'low',
        schema: { type: 'object', properties: {}, additionalProperties: false },
        precheck(args, state) {
            const near = nearestHostile(state);
            if (near && Number(near.dist || 99) <= 8) return `附近 ${near.dist} 格有 ${near.name}，先清怪或躲开再睡`;
            return null;
        },
        verify(before, after, args, result) {
            const text = textOf(result);
            const slept = /已躺|睡觉|睡下|入睡|床/.test(text) && notFailed(text);
            return { ok: slept, reason: text.slice(0, 120) || '工具没有返回睡觉结果' };
        },
    }),

    terrain: defineSkill({
        id: 'terrain',
        tool: 'get_terrain_map',
        description: '看当前位置周围的 ASCII 俯视图，确认空地、水、栅栏、农田和建筑。',
        tags: ['inspect', 'map', '地形', '周围'],
        risk: 'low',
        schema: {
            type: 'object',
            properties: { radius: { type: 'integer', minimum: 6, maximum: 14 } },
            additionalProperties: false,
        },
        verify(before, after, args, result) {
            const text = textOf(result);
            const ok = /俯视图/.test(text) && !/长度不足|未就绪|异常|失败|error/i.test(text);
            return { ok, reason: ok ? '拿到地形图' : (text.slice(0, 120) || '地形图未返回内容') };
        },
    }),

    scan: defineSkill({
        id: 'scan',
        tool: 'scan_area',
        description: '扫描附近指定方块（矿石/树/箱子/熔炉）或实体，返回真实坐标。',
        tags: ['inspect', 'scan', '找矿', '找箱子', '扫描'],
        risk: 'low',
        schema: {
            type: 'object',
            properties: {
                radius: { type: 'integer', minimum: 4, maximum: 32 },
                block_name: { type: 'string', description: '例如 iron_ore / oak_log / chest / wheat；省略则扫描周围概况' },
            },
            additionalProperties: false,
        },
        verify(before, after, args, result) {
            const text = textOf(result);
            return { ok: text.length > 0 && notFailed(text), reason: text.slice(0, 100) || '扫描没有返回内容' };
        },
    }),

    pickup: defineSkill({
        id: 'pickup',
        tool: 'pickup_nearby_items',
        description: '捡起附近掉落物；没有掉落物不算失败。',
        tags: ['survival', 'collect', '捡', '掉落物'],
        risk: 'low',
        schema: {
            type: 'object',
            properties: { radius: { type: 'integer', minimum: 4, maximum: 24 } },
            additionalProperties: false,
        },
        verify(before, after, args, result) {
            const text = textOf(result);
            const nothing = /附近没有|没有掉落物|未发现/.test(text);
            return { ok: nothing || notFailed(text), reason: text.slice(0, 100) || '拾取没有返回内容' };
        },
    }),

    toss: defineSkill({
        id: 'toss',
        tool: 'toss_item',
        description: '丢弃指定物品腾空间；工具、护甲、食物、种子等生存必需品会被拒绝。',
        tags: ['inventory', 'drop', '丢', '腾空间'],
        risk: 'medium',
        schema: {
            type: 'object',
            properties: {
                item_name: { type: 'string' },
                count: { type: 'integer', minimum: 1, maximum: 64 },
            },
            required: ['item_name'],
            additionalProperties: false,
        },
        precheck(args, state) {
            if (PROTECTED.test(String(args?.item_name || ''))) return `${args.item_name} 是生存必需品，不允许丢`;
            if (inventoryCount(state, args.item_name) <= 0) return `背包里没有 ${args.item_name}`;
            return null;
        },
        verify(before, after, args, result) {
            const delta = inventoryDelta(before, after, args.item_name);
            return { ok: delta < 0 || /已丢|丢出/.test(textOf(result)), reason: `${args.item_name} 背包变化 ${delta}` };
        },
    }),

    give: defineSkill({
        id: 'give',
        tool: 'give_to_player',
        description: '走到玩家身边并丢给他物品。',
        tags: ['social', 'give', '送给', '交付'],
        risk: 'medium',
        schema: {
            type: 'object',
            properties: {
                player_name: { type: 'string' },
                item_name: { type: 'string' },
                count: { type: 'integer', minimum: 1, maximum: 64 },
            },
            required: ['player_name', 'item_name'],
            additionalProperties: false,
        },
        precheck(args, state) {
            if (inventoryCount(state, args.item_name) <= 0) return `背包里没有 ${args.item_name}`;
            return null;
        },
        verify(before, after, args, result) {
            const delta = inventoryDelta(before, after, args.item_name);
            const text = textOf(result);
            return { ok: delta < 0 || /已丢给|已交给/.test(text), reason: `${args.item_name} 背包变化 ${delta}` };
        },
    }),

    say: defineSkill({
        id: 'say',
        tool: 'chat',
        description: '在公屏说一句简短中文（任务中尽量少用）。',
        tags: ['social', 'chat', '说话'],
        risk: 'low',
        schema: {
            type: 'object',
            properties: { message: { type: 'string', maxLength: 160 } },
            required: ['message'],
            additionalProperties: false,
        },
        verify(before, after, args, result) {
            return { ok: notFailed(textOf(result)) && String(args?.message || '').length > 0, reason: textOf(result).slice(0, 80) || '聊天没有返回内容' };
        },
    }),
};
