// Mining skill family.
//
// The body already owns the mechanics (collectblock / tool / pathfinder). This
// layer adds the Minecraft rules that keep mining honest:
//   - pickaxe tier really gates the drops (a wooden pickaxe on iron_ore yields
//     nothing, not a smaller stack);
//   - bag space and nearby hostiles are checked before a long collect;
//   - verify() compares inventory before/after instead of trusting "已采集".
//
// MC tier rules used below (see MC wiki "Tiers"/"Breaking"):
//   hand=0, wooden=1, stone=2, iron=3, diamond=4, netherite=5.
//   golden_pickaxe mines the same blocks as stone (tier 2) but is faster.

import {
    defineSkill, inventoryDelta, notFailed, textOf,
    freeSlots, nearestHostile,
} from './_core.mjs';

// ---- 工具等级常量（MC 规则） ----
export const TOOL_TIER = { hand: 0, wooden: 1, stone: 2, iron: 3, diamond: 4, netherite: 5 };

// tier = 能挖的方块等级；speed 只用于同 tier 时挑更快的镐。
const PICKAXES = {
    wooden_pickaxe: { tier: 1, speed: 1 },
    golden_pickaxe: { tier: 2, speed: 3 },   // 金镐 tier=石镐，但速度最快
    stone_pickaxe: { tier: 2, speed: 2 },
    iron_pickaxe: { tier: 3, speed: 4 },
    diamond_pickaxe: { tier: 4, speed: 5 },
    netherite_pickaxe: { tier: 5, speed: 6 },
};

const TIER_NAME = ['空手', '木镐', '石镐', '铁镐', '钻石镐', '下界合金镐'];

// ---- 方块最低镐等级（低于此等级挖了不掉落） ----
// MC 1.21：石/煤/铜/下界石英 木镐即可；铁/青金石 需要石镐；
// 金/红石/钻石/绿宝石 需要铁镐；黑曜石/远古残骸 需要钻石镐。
// 深板岩变体规则相同，只是挖得更慢。
const MIN_PICKAXE_TIER = {
    stone: 1, cobblestone: 1, deepslate: 1,
    coal_ore: 1, deepslate_coal_ore: 1,
    copper_ore: 1, deepslate_copper_ore: 1,
    nether_quartz_ore: 1,
    iron_ore: 2, deepslate_iron_ore: 2,
    lapis_ore: 2, deepslate_lapis_ore: 2,
    gold_ore: 3, deepslate_gold_ore: 3,
    redstone_ore: 3, deepslate_redstone_ore: 3,
    diamond_ore: 3, deepslate_diamond_ore: 3,
    emerald_ore: 3, deepslate_emerald_ore: 3,
    obsidian: 4, ancient_debris: 4,
};

// ---- 方块 → 掉落物 ----
// 矿石掉粗矿，石头掉圆石，草方块掉泥土，黏土掉黏土球。没有映射的方块
// （原木、小麦等）掉落物就是自身。
export const DROP_ITEMS = {
    coal_ore: 'coal', deepslate_coal_ore: 'coal',
    iron_ore: 'raw_iron', deepslate_iron_ore: 'raw_iron',
    copper_ore: 'raw_copper', deepslate_copper_ore: 'raw_copper',
    gold_ore: 'raw_gold', deepslate_gold_ore: 'raw_gold',
    diamond_ore: 'diamond', deepslate_diamond_ore: 'diamond',
    redstone_ore: 'redstone', deepslate_redstone_ore: 'redstone',
    lapis_ore: 'lapis_lazuli', deepslate_lapis_ore: 'lapis_lazuli',
    emerald_ore: 'emerald', deepslate_emerald_ore: 'emerald',
    nether_quartz_ore: 'nether_quartz',
    ancient_debris: 'ancient_debris',
    stone: 'cobblestone', cobblestone: 'cobblestone',
    deepslate: 'cobbled_deepslate',
    grass_block: 'dirt', dirt: 'dirt',
    gravel: 'gravel', clay: 'clay_ball', sand: 'sand',
};

// ore 技能：ore 名 → 主世界方块 + 深板岩变体（远古残骸/下界石英没有变体）。
export const ORE_BLOCKS = {
    coal: ['coal_ore', 'deepslate_coal_ore'],
    iron: ['iron_ore', 'deepslate_iron_ore'],
    copper: ['copper_ore', 'deepslate_copper_ore'],
    gold: ['gold_ore', 'deepslate_gold_ore'],
    diamond: ['diamond_ore', 'deepslate_diamond_ore'],
    redstone: ['redstone_ore', 'deepslate_redstone_ore'],
    lapis: ['lapis_ore', 'deepslate_lapis_ore'],
    emerald: ['emerald_ore', 'deepslate_emerald_ore'],
    quartz: ['nether_quartz_ore'],
    ancient_debris: ['ancient_debris'],
};

const clampInt = (value, lo, hi, dflt) => {
    const n = Number(value);
    if (!Number.isFinite(n)) return dflt;
    return Math.min(hi, Math.max(lo, Math.round(n)));
};

export function dropOf(block) {
    return DROP_ITEMS[block] || block;
}

export function requiredPickaxeTier(block) {
    return MIN_PICKAXE_TIER[block] ?? 0;
}

/** Tier desc, then speed desc: golden_pickaxe ranks ahead of stone_pickaxe. */
export function bestPickaxe(state) {
    const inv = state?.inventory || {};
    let best = null;
    for (const [name, spec] of Object.entries(PICKAXES)) {
        if (Number(inv[name] || 0) <= 0) continue;
        if (!best || spec.tier > best.tier || (spec.tier === best.tier && spec.speed > (PICKAXES[best.name]?.speed || 0))) {
            best = { name, tier: spec.tier };
        }
    }
    return best;
}

/** 挖矿前的共用检查：返回字符串即拒绝原因。 */
function readinessError(state, { block, slotsToKeep, checkWater }) {
    const slots = freeSlots(state);
    if (slots <= slotsToKeep) {
        return `背包只剩 ${slots} 格空位（<=${slotsToKeep}），先 toss 或存箱子再挖，否则 collectblock 会中断`;
    }
    const need = requiredPickaxeTier(block);
    if (need > 0) {
        const pick = bestPickaxe(state);
        if (!pick) return `挖 ${block} 需要${TIER_NAME[need]}及以上才会掉落，背包里没有镐；先 craft 或从箱子取`;
        if (pick.tier < need) {
            return `${block} 需要${TIER_NAME[need]}及以上才会掉落，当前 ${pick.name}（tier ${pick.tier}）不够，换更好的镐`;
        }
    }
    const near = nearestHostile(state);
    if (near) {
        const dist = Number(near.dist ?? 99);
        if (dist < 4) return `${dist} 格内有 ${near.name}，先 attack 清掉或 flee 拉开距离再挖`;
        const hp = Number(state?.health ?? 20);
        if (dist <= 6 && hp <= 12) return `6 格内有 ${near.name}，血量只有 ${hp}/20，先打或跑，别急着挖`;
    }
    if (checkWater) {
        const env = state?.env || {};
        const oxygen = Number(env.oxygen ?? 20);
        if (env.inWater) return `在水中（氧气 ${oxygen}），先 go_to_land 再挖矿`;
        if (oxygen < 14) return `氧气只剩 ${oxygen}，先浮上水面再挖矿`;
    }
    return null;
}

/** scan_area 的文本是否真的扫到了目标（负向词优先，其次要有坐标/发现描述）。 */
function scanFound(text) {
    const t = String(text || '');
    if (!t) return false;
    if (/(附近没有|没有找到|未发现|未找到|找不到|none found|not found)/i.test(t)) return false;
    return /-?\d+\s*,\s*-?\d+\s*,\s*-?\d+/.test(t) || /发现|找到|位于/.test(t);
}

/** 从扫描文本里取第一个坐标的 y，用于判断深板岩区。 */
function scanY(text) {
    const m = String(text || '').match(/(-?\d+)\s*,\s*(-?\d+)\s*,\s*(-?\d+)/);
    return m ? Number(m[2]) : null;
}

function deepHint(after, text) {
    const y = after?.position ? Number(after.position.y) : NaN;
    const sy = scanY(text);
    const deep = (Number.isFinite(y) && y <= 0) || (sy !== null && sy <= 0);
    return deep ? '；深板岩区，注意岩浆' : '';
}

/** 扫描 → 采集 → 捡掉落物。失败时返回 {found:false}，不调用 collect_blocks。 */
async function harvestNearest(ctx, blocks, count, radius, keepDrops, signal) {
    let scanText = '';
    let target = '';
    for (const block of blocks) {
        if (signal?.aborted) throw new Error('aborted');
        const res = await ctx.bus.run('scan_area', { block_name: block, radius }, { priority: 50, timeoutMs: 30000, signal });
        scanText = textOf(res);
        if (scanFound(scanText)) {
            target = block;
            break;
        }
    }
    if (!target) {
        return { found: false, text: `附近 ${radius} 格没有 ${blocks.join(' / ')}（扫描：${scanText.slice(0, 80) || '无返回'}）` };
    }
    const res = await ctx.bus.run('collect_blocks', { block_name: target, count }, { priority: 50, timeoutMs: 60000, signal });
    const text = textOf(res);
    let pickupText = '';
    if (keepDrops && /已采集\s*[1-9]/.test(text)) {
        // Drops stay on the ground unless we walk over them; mine, then pick up.
        try {
            pickupText = textOf(await ctx.bus.run('pickup_nearby_items', { radius: 6 }, { priority: 50, timeoutMs: 20000, signal }));
        } catch {}
    }
    const y = scanY(scanText);
    const hint = y !== null && y <= 0 ? ' 深板岩区，注意岩浆。' : '';
    return {
        found: true,
        block: target,
        text: `${text}${pickupText ? ` | 拾取：${pickupText}` : ''}${hint}`,
    };
}

/** 采集类共同的验收：只认背包增量，文本只能用来解释。 */
function verifyHarvest(before, after, block, want, result) {
    const text = textOf(result);
    if (result?.found === false) return { ok: false, reason: text || '附近没有目标方块' };
    const item = dropOf(block);
    const delta = inventoryDelta(before, after, item);
    const hint = deepHint(after, text);
    if (delta <= 0) {
        return { ok: false, reason: `工具说「${text.slice(0, 80) || '无返回'}」但背包 ${item} 没增加（${delta}），判定没挖到${hint}` };
    }
    if (delta >= want) return { ok: true, reason: `${item} +${delta}（目标 ${want}）${hint}` };
    return { ok: true, reason: `部分完成 ${delta}/${want}（${item} 已进背包），继续补采${hint}` };
}

export const miningSkills = {
    collect: defineSkill({
        id: 'collect',
        tool: 'collect_blocks',
        description: '采集指定方块若干；会自动走到方块旁并顺手捡掉落物。背包快满、镐等级不够或近身有敌对时会被拦下。',
        tags: ['mining', 'collect', '采集', '挖', '木头'],
        risk: 'medium',
        schema: {
            type: 'object',
            properties: {
                block_name: { type: 'string', description: 'MC 方块 ID，例如 oak_log / stone / coal_ore / iron_ore' },
                count: { type: 'integer', minimum: 1, maximum: 32 },
            },
            required: ['block_name', 'count'],
            additionalProperties: false,
        },
        precheck(args, state) {
            const block = String(args?.block_name || '').trim();
            if (!block) return '缺少 block_name';
            return readinessError(state, { block, slotsToKeep: 1, checkWater: false });
        },
        async run(ctx, args, { signal } = {}) {
            const block = String(args?.block_name || '').trim();
            const count = clampInt(args?.count, 1, 32, 1);
            const res = await ctx.bus.run('collect_blocks', { block_name: block, count }, { priority: 50, timeoutMs: 60000, signal });
            const text = textOf(res);
            let pickupText = '';
            if (/已采集\s*[1-9]/.test(text) && notFailed(text)) {
                try {
                    pickupText = textOf(await ctx.bus.run('pickup_nearby_items', { radius: 6 }, { priority: 50, timeoutMs: 20000, signal }));
                } catch {}
            }
            return { text: pickupText ? `${text} | 拾取：${pickupText}` : text };
        },
        verify(before, after, args, result) {
            const block = String(args?.block_name || '').trim();
            const want = clampInt(args?.count, 1, 32, 1);
            return verifyHarvest(before, after, block, want, result);
        },
    }),

    dig: defineSkill({
        id: 'dig',
        tool: 'dig_block',
        description: '挖掉指定坐标的方块；结果说「空气/未知方块」时判失败，不再只信工具返回。',
        tags: ['mining', 'dig', '挖掉', '坐标'],
        risk: 'medium',
        schema: {
            type: 'object',
            properties: {
                x: { type: 'integer' },
                y: { type: 'integer' },
                z: { type: 'integer' },
            },
            required: ['x', 'y', 'z'],
            additionalProperties: false,
        },
        async run(ctx, args, { signal } = {}) {
            const res = await ctx.bus.run('dig_block', {
                x: Number(args?.x), y: Number(args?.y), z: Number(args?.z),
            }, { priority: 50, timeoutMs: 60000, signal });
            return { text: textOf(res) };
        },
        verify(before, after, args, result) {
            const text = textOf(result);
            if (!text) return { ok: false, reason: 'dig_block 没有返回内容' };
            if (/(未知方块|空气|没有方块|没有可挖|不是方块|无方块)/.test(text)) {
                return { ok: false, reason: `目标位置不是可挖方块：${text.slice(0, 100)}` };
            }
            if (!notFailed(text)) return { ok: false, reason: `挖掘失败：${text.slice(0, 100)}` };
            return { ok: true, reason: text.slice(0, 100) };
        },
    }),

    mine: defineSkill({
        id: 'mine',
        tool: 'collect_blocks',
        description: '按 MC 逻辑挖矿：先 scan_area 找目标方块，再 collectblock + 捡掉落物；无目标直接说「附近 N 格没有 X」。会校验镐等级与背包空间。',
        tags: ['mining', 'mine', '挖矿', '找矿', '矿石'],
        risk: 'medium',
        schema: {
            type: 'object',
            properties: {
                block_name: { type: 'string', description: '目标方块 ID，例如 iron_ore / diamond_ore / coal_ore' },
                count: { type: 'integer', minimum: 1, maximum: 16 },
                radius: { type: 'integer', minimum: 4, maximum: 32, description: '扫描半径，默认 16' },
                keep_drops: { type: 'boolean', description: '是否顺手捡掉落物，默认 true' },
            },
            required: ['block_name', 'count'],
            additionalProperties: false,
        },
        precheck(args, state) {
            const block = String(args?.block_name || '').trim();
            if (!block) return '缺少 block_name';
            return readinessError(state, { block, slotsToKeep: 2, checkWater: true });
        },
        async run(ctx, args, { signal } = {}) {
            const block = String(args?.block_name || '').trim();
            const count = clampInt(args?.count, 1, 16, 1);
            const radius = clampInt(args?.radius, 4, 32, 16);
            const keepDrops = args?.keep_drops !== false;
            return harvestNearest(ctx, [block], count, radius, keepDrops, signal);
        },
        verify(before, after, args, result) {
            const block = String(result?.block || args?.block_name || '').trim();
            const want = clampInt(args?.count, 1, 16, 1);
            return verifyHarvest(before, after, block, want, result);
        },
    }),

    ore: defineSkill({
        id: 'ore',
        description: '按矿种挖矿的便捷入口：coal/iron/copper/…/ancient_debris 自动映射到方块（先主世界 *_ore，找不到再扫深板岩变体），并按 MC 规则校验所需镐。',
        tags: ['mining', 'ore', '矿', '挖矿', '铁', '钻石'],
        risk: 'medium',
        schema: {
            type: 'object',
            properties: {
                ore: {
                    type: 'string',
                    enum: ['coal', 'iron', 'copper', 'gold', 'diamond', 'redstone', 'lapis', 'emerald', 'quartz', 'ancient_debris'],
                    description: '矿种；方块映射见 ORE_BLOCKS（深板岩矿自动作为第二候选）',
                },
                count: { type: 'integer', minimum: 1, maximum: 16 },
            },
            required: ['ore', 'count'],
            additionalProperties: false,
        },
        precheck(args, state) {
            const blocks = ORE_BLOCKS[args?.ore];
            if (!blocks) return `不支持的矿种 ${args?.ore}，请用 coal/iron/copper/gold/diamond/redstone/lapis/emerald/quartz/ancient_debris`;
            return readinessError(state, { block: blocks[0], slotsToKeep: 2, checkWater: true });
        },
        async run(ctx, args, { signal } = {}) {
            const blocks = ORE_BLOCKS[args?.ore];
            if (!blocks) return { found: false, text: `不支持的矿种 ${args?.ore}` };
            const count = clampInt(args?.count, 1, 16, 1);
            return harvestNearest(ctx, blocks, count, 16, true, signal);
        },
        verify(before, after, args, result) {
            const block = String(result?.block || ORE_BLOCKS[args?.ore]?.[0] || '').trim();
            const want = clampInt(args?.count, 1, 16, 1);
            return verifyHarvest(before, after, block, want, result);
        },
    }),
};
