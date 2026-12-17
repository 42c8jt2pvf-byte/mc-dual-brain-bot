// Crafting / smelting skills.
//
// Craft recipes are checked before the body runs so the bot refuses to spin on
// missing materials and can say exactly what is missing. Smelting keeps the
// existing "put input, wait, auto-collect output" loop but adds the furnace
// rules (input must be a raw material, fuel must exist, output must appear).

import {
    defineSkill, inventoryCount, inventoryDelta, notFailed, textOf, sleep,
} from './_core.mjs';

const SMELT_RESULT = {
    raw_iron: 'iron_ingot', raw_gold: 'gold_ingot', raw_copper: 'copper_ingot',
    beef: 'cooked_beef', porkchop: 'cooked_porkchop', chicken: 'cooked_chicken', mutton: 'cooked_mutton',
    rabbit: 'cooked_rabbit',
    cod: 'cooked_cod', salmon: 'cooked_salmon', potato: 'baked_potato', sand: 'glass',
    cobblestone: 'stone', clay_ball: 'brick', kelp: 'dried_kelp', cactus: 'green_dye',
    oak_log: 'charcoal', birch_log: 'charcoal', spruce_log: 'charcoal', jungle_log: 'charcoal',
    acacia_log: 'charcoal', dark_oak_log: 'charcoal', mangrove_log: 'charcoal', cherry_log: 'charcoal',
    ancient_debris: 'netherite_scrap',
};

const SMELT_OUTPUTS = new Set([
    'iron_ingot', 'gold_ingot', 'copper_ingot', 'netherite_scrap', 'charcoal', 'glass', 'brick',
    'cooked_beef', 'cooked_porkchop', 'cooked_chicken', 'cooked_mutton', 'cooked_rabbit',
    'cooked_cod', 'cooked_salmon', 'baked_potato', 'dried_kelp', 'green_dye',
]);

// MC fuel burn counts: one unit smelts that many items.
const FUEL_PLANS = [
    { key: 'coal', label: 'coal', unit: 8, match: n => n === 'coal' },
    { key: 'charcoal', label: 'charcoal', unit: 8, match: n => n === 'charcoal' },
    { key: 'planks', label: '木板(*_planks)', unit: 1.5, match: n => /_planks$/.test(n) },
    { key: 'log', label: '原木(*_log)', unit: 1.5, match: n => /_log$/.test(n) },
    { key: 'stick', label: 'stick', unit: 0.5, match: n => n === 'stick' },
    { key: 'blaze_rod', label: 'blaze_rod', unit: 12, match: n => n === 'blaze_rod' },
];

function countMatching(state, pred) {
    return Object.entries(state?.inventory || {})
        .reduce((sum, [name, n]) => (pred(name) ? sum + Number(n || 0) : sum), 0);
}

function fuelInInventory(state) {
    return FUEL_PLANS.some(p => countMatching(state, p.match) > 0);
}

// Short-name material buckets shared by several recipes.
const MATERIAL_HAVE = {
    log: (state) => countMatching(state, n => /_log$/.test(n) && !/^stripped_/.test(n)),
    planks: (state) => countMatching(state, n => /_planks$/.test(n)),
    coal: (state) => inventoryCount(state, 'coal') + inventoryCount(state, 'charcoal'),
};

const MATERIAL_LABEL = {
    log: '原木(*_log)',
    planks: '木板(*_planks)',
    coal: '煤炭/木炭(coal|charcoal)',
};

function materialHave(state, key) {
    return MATERIAL_HAVE[key] ? MATERIAL_HAVE[key](state) : inventoryCount(state, key);
}

function materialLabel(key) {
    return MATERIAL_LABEL[key] || key;
}

/** Tool recipes differ by head material; only the head + sticks are needed. */
function toolHead(item) {
    if (/_pickaxe$/.test(item) || /_axe$/.test(item) || /_sword$/.test(item)
        || /_shovel$/.test(item) || /_hoe$/.test(item)) {
        if (item.startsWith('wooden_')) return 'planks';
        if (item.startsWith('stone_')) return 'cobblestone';
        if (item.startsWith('iron_')) return 'iron_ingot';
        if (item.startsWith('golden_')) return 'gold_ingot';
        if (item.startsWith('diamond_')) return 'diamond';
        if (item.startsWith('netherite_')) return 'netherite_ingot';
        return 'planks';
    }
    return null;
}

/**
 * Needs for one craft call, scaled by count. Returns null for recipes we do not
 * model (the body still gets a chance; we just do not invent a rejection).
 */
function craftRequirements(item, count) {
    if (/_planks$/.test(item)) return [{ key: 'log', n: count }];
    if (item === 'stick') return [{ key: 'planks', n: Math.ceil(count / 4) * 2 }];
    if (item === 'crafting_table') return [{ key: 'planks', n: count * 4 }];
    if (item === 'chest') return [{ key: 'planks', n: count * 8 }];
    if (item === 'furnace') return [{ key: 'cobblestone', n: count * 8 }];
    if (item === 'torch') return [{ key: 'coal', n: Math.ceil(count / 4) }, { key: 'stick', n: Math.ceil(count / 4) }];
    if (item === 'bread') return [{ key: 'wheat', n: count * 3 }];
    // Sticks: 2 sticks per tool; heads: 3 for pickaxe/axe, 2 for sword/hoe, 1 for shovel.
    const head = toolHead(item);
    if (head) {
        const headCount = /_pickaxe$/.test(item) || /_axe$/.test(item) ? 3
            : /_sword$/.test(item) || /_hoe$/.test(item) ? 2 : 1;
        return [{ key: head, n: count * headCount }, { key: 'stick', n: count * 2 }];
    }
    return null;
}

export const craftingSkills = {
    craft: defineSkill({
        id: 'craft',
        tool: 'craft_item',
        description: '合成物品；常见配方（木板/木棍/工作台/箱子/熔炉/火把/面包/工具）材料不够会直接说明缺什么，不会空跑。',
        tags: ['craft', '合成', '制作', '工具'],
        risk: 'low',
        schema: {
            type: 'object',
            properties: {
                item_name: { type: 'string' },
                count: { type: 'integer', minimum: 1, maximum: 32 },
            },
            required: ['item_name'],
            additionalProperties: false,
        },
        precheck(args, state) {
            const item = String(args?.item_name || '').trim();
            if (!item) return '缺少 item_name';
            if (!state) return null;
            const count = Math.max(1, Number(args?.count) || 1);
            const needs = craftRequirements(item, count);
            if (!needs) return null;
            const missing = needs
                .filter(need => materialHave(state, need.key) < need.n)
                .map(need => `${materialLabel(need.key)} 还缺 ${need.n - materialHave(state, need.key)} 个（需要 ${need.n}）`);
            if (missing.length) return `合成 ${count} 个 ${item} 材料不足：${missing.join('；')}`;
            return null;
        },
        verify(before, after, args, result) {
            const text = textOf(result);
            const delta = inventoryDelta(before, after, args.item_name);
            const ok = delta > 0 || (/已成功合成/.test(text) && delta >= 0);
            return {
                ok,
                reason: `${args.item_name} 背包变化 ${delta >= 0 ? '+' : ''}${delta}${ok ? '' : `；${text.slice(0, 100) || '工具没有返回内容'}`}`,
            };
        },
    }),

    smelt: defineSkill({
        id: 'smelt',
        description: '烧炼/烹饪：放入原料后等待并自动取成品；会自动沿用炉内燃料，满槽会给出明确原因。',
        tags: ['smelt', 'furnace', '烧炼', '冶炼', '烹饪', '熔炉'],
        risk: 'medium',
        schema: {
            type: 'object',
            properties: {
                item_name: { type: 'string', description: '原料，例如 raw_iron / beef / sand' },
                count: { type: 'integer', minimum: 1, maximum: 32 },
                fuel_name: { type: 'string', description: '可选，指定燃料；默认 coal/charcoal/planks/log/stick 逐个尝试' },
                x: { type: 'integer' },
                y: { type: 'integer' },
                z: { type: 'integer' },
            },
            required: ['item_name'],
            additionalProperties: false,
        },
        precheck(args, state) {
            const item = String(args?.item_name || '').trim();
            if (!item) return '缺少 item_name';
            if (SMELT_OUTPUTS.has(item)) return `item_name 要填原料（如 raw_iron/beef/sand），不是成品 ${item}`;
            if (!state) return null;
            if (inventoryCount(state, item) <= 0) return `背包里没有原料 ${item}；先 collect 或从箱子取`;
            const hasFuel = args.fuel_name
                ? inventoryCount(state, args.fuel_name) > 0
                : fuelInInventory(state);
            if (hasFuel) return null;
            // The snapshot does not always expose the furnace's fuel slot; only
            // reject when we do know it is empty (null/'' means empty).
            const furnace = state?.furnace;
            const fuelKnown = Boolean(furnace && typeof furnace === 'object' && 'fuel' in furnace);
            if (!fuelKnown) return null;
            if (furnace.fuel !== null && String(furnace.fuel ?? '').trim() !== '') return null;
            return '背包里没有燃料（coal/charcoal/planks/log/stick），炉内也没有可续烧的燃料';
        },
        async run(ctx, args, { signal } = {}) {
            const before = await ctx.body.getState({ fresh: true });
            const payload = { ...args };
            // Keep x/y/z when given so the body can target a specific furnace.
            const res = await ctx.bus.run('smelt_item', payload, { priority: 50, timeoutMs: 60000, signal });
            const first = textOf(res);
            if (/失败|异常|destination full|没有|未找到|禁止|无法|取不出|请先/i.test(first)) return { text: first };
            const outItem = SMELT_RESULT[args.item_name] || '';
            if (!outItem) return { text: first };
            const want = Math.max(1, Number(args.count) || 1);
            const inputCount = inventoryCount(before, args.item_name);
            const target = Math.min(want, inputCount || want);
            let produced = 0;
            // One furnace tick is 10s per item; poll up to ~48s like before.
            for (let i = 0; i < 16; i++) {
                await sleep(3000);
                if (signal?.aborted) throw new Error('aborted');
                try {
                    await ctx.bus.run('clear_furnace', {}, { priority: 50, timeoutMs: 30000, signal });
                } catch {}
                const now = await ctx.body.getState({ fresh: true });
                produced = inventoryCount(now, outItem) - inventoryCount(before, outItem);
                if (produced >= target) {
                    return { text: `${first} 已取出 ${outItem}（本次 +${produced}/${target}，背包 ${inventoryCount(now, outItem)} 个）` };
                }
            }
            if (produced > 0) {
                return { text: `${first} 已取出 ${outItem}（本次 +${produced}/${target}，熔炉可能仍在烧或输入被退回）` };
            }
            return { text: `${first} 48 秒内未看到 ${outItem} 产出，可能燃料/槽位/熔炉位置有问题` };
        },
        verify(before, after, args) {
            const outItem = SMELT_RESULT[args.item_name] || '';
            if (!outItem) return { ok: true, reason: `${args.item_name} 已执行（未映射产出物，无法核对成品）` };
            const delta = inventoryCount(after, outItem) - inventoryCount(before, outItem);
            return { ok: delta > 0, reason: `${outItem} 背包变化 ${delta >= 0 ? '+' : ''}${delta}` };
        },
    }),

    clear_furnace: defineSkill({
        id: 'clear_furnace',
        tool: 'clear_furnace',
        description: '走到熔炉取走烧好的成品；可传 x/y/z 指定炉子。smelt 返回 destination full 时先调用。',
        tags: ['smelt', 'furnace', '取成品', '熔炉'],
        risk: 'low',
        schema: {
            type: 'object',
            properties: {
                x: { type: 'integer' },
                y: { type: 'integer' },
                z: { type: 'integer' },
            },
            additionalProperties: false,
        },
        verify(before, after, args, result) {
            const text = textOf(result);
            const empty = /没有成品|空炉|没有可取/.test(text);
            const ok = text.trim().length > 0 && notFailed(text) && !empty;
            return {
                ok,
                reason: ok ? text.slice(0, 160) : `没有取到成品：${text.slice(0, 160) || '熔炉没有返回内容'}`,
            };
        },
    }),

    fuel_plan: defineSkill({
        id: 'fuel_plan',
        description: '只读燃料规划：按 MC 燃烧次数算烧 N 个需要多少煤/木板/木棍/原木，并核对背包是否够。',
        tags: ['smelt', 'fuel', '燃料', '规划', '只读'],
        risk: 'low',
        schema: {
            type: 'object',
            properties: {
                item_name: { type: 'string', description: '要烧的原料，例如 raw_iron' },
                count: { type: 'integer', minimum: 1, maximum: 32 },
            },
            required: ['item_name', 'count'],
            additionalProperties: false,
        },
        async run(ctx, args) {
            const item = String(args.item_name || '').trim();
            const count = Math.max(1, Math.min(32, Number(args.count) || 1));
            const state = await ctx.body.getState({ fresh: true }).catch(() => null);
            const parts = FUEL_PLANS.map((plan) => {
                const need = Math.ceil(count / plan.unit);
                const have = countMatching(state, plan.match);
                return `${plan.label} ${need} 个（每个 ${plan.unit} 次，背包 ${have}）`;
            });
            const best = FUEL_PLANS
                .map(plan => ({ plan, need: Math.ceil(count / plan.unit), have: countMatching(state, plan.match) }))
                .filter(x => x.have > 0)
                .sort((a, b) => b.have - a.have)[0];
            const verdict = !state
                ? '拿不到背包快照，无法核对燃料是否够'
                : best
                    ? (best.have >= best.need
                        ? `背包 ${best.plan.key} 够（需 ${best.need}，有 ${best.have}，可烧 ${Math.floor(best.have * best.plan.unit)} 个）`
                        : `背包燃料不够（${best.plan.key} 需 ${best.need}，只有 ${best.have}）`)
                    : '背包里没有任何燃料（coal/charcoal/planks/log/stick/blaze_rod）';
            return {
                text: `烧炼 ${count} 个 ${item} 需要 ${count} 次燃烧：${parts.join('；')}。${verdict}。`,
            };
        },
        verify(before, after, args, result) {
            const text = textOf(result).trim();
            return {
                ok: text.length > 0 && /需要\s*\d+\s*次燃烧/.test(text),
                reason: text ? text.slice(0, 200) : '燃料规划没有返回内容',
            };
        },
    }),
};
