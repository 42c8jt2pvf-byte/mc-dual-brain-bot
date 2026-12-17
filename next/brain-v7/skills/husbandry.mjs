// 农牧补全技能（husbandry）：骨粉催熟、种作物/地狱疣/甘蔗/仙人掌/树、
// 堆肥、驯服、拴绳、骑乘/下马、喂养、命名。
//
// body 已有真实动作（use_on_block / place_block / interact_entity /
// use_plugin），这一层只补 MC 规则和可证伪验收：
// - 食物表写进常量并注释，不让 planner 乱喂；
// - precheck 统一看背包、6 格内敌对；血量 <=12 时不做种田/驯养（骑乘和
//   命名只查敌对，下马永远允许，否则会被困在坐骑上）；
// - verify 以背包差值为准，文本只用于识别明确失败和插件缺失；
//   「工具说成功」但背包没变一律判失败。

import {
    defineSkill, inventoryCount, inventoryDelta, notFailed, textOf, hostiles,
} from './_core.mjs';

const MAX_HOSTILE_DIST = 6;
const LOW_HP = 12;

// body 的「未找到热加载插件」不在 _core 的 FAIL_RE 里，必须单独挡。
const MISSING_PLUGIN_RE = /(未找到热加载插件|没有这个插件|未找到.*插件|插件.*(不存在|未安装|不可用)|未知插件)/;

// MC 驯服食物表（原版）：
//   狼 → 骨头；猫/豹猫 → 生鳕鱼/生鲑鱼；
//   马/驴 → 金苹果/苹果；羊驼 → 小麦/干草块；
//   鹦鹉 → 小麦/甜菜根/西瓜/南瓜种子。
const TAME_FOODS = {
    wolf: ['bone'],
    cat: ['cod', 'salmon'],
    ocelot: ['cod', 'salmon'],
    horse: ['golden_apple', 'apple'],
    donkey: ['golden_apple', 'apple'],
    llama: ['wheat', 'hay_block'],
    parrot: ['wheat_seeds', 'beetroot_seeds', 'melon_seeds', 'pumpkin_seeds'],
};

// MC 喂养/繁殖食物表（原版）：
//   牛/羊 → 小麦；猪 → 胡萝卜/马铃薯/甜菜根；鸡 → 各种种子；
//   狼 → 各种生熟肉；猫 → 鱼；马/驴 → 苹果/金苹果/金胡萝卜/糖/小麦/干草块；
//   羊驼 → 小麦/干草块；鹦鹉 → 种子/苹果；山羊 → 小麦；兔子 → 胡萝卜/金胡萝卜/蒲公英。
const FEED_FOODS = {
    cow: ['wheat'],
    sheep: ['wheat'],
    pig: ['carrot', 'potato', 'beetroot'],
    chicken: ['wheat_seeds', 'beetroot_seeds', 'melon_seeds', 'pumpkin_seeds'],
    wolf: [
        'beef', 'cooked_beef', 'porkchop', 'cooked_porkchop',
        'mutton', 'cooked_mutton', 'chicken', 'cooked_chicken',
        'rabbit', 'cooked_rabbit', 'rotten_flesh',
    ],
    cat: ['cod', 'salmon', 'tropical_fish'],
    ocelot: ['cod', 'salmon'],
    horse: ['apple', 'golden_apple', 'golden_carrot', 'sugar', 'wheat', 'hay_block'],
    donkey: ['apple', 'golden_apple', 'golden_carrot', 'sugar', 'wheat', 'hay_block'],
    llama: ['wheat', 'hay_block'],
    parrot: ['wheat_seeds', 'beetroot_seeds', 'melon_seeds', 'pumpkin_seeds', 'apple'],
    goat: ['wheat'],
    rabbit: ['carrot', 'golden_carrot', 'dandelion'],
};

// 作物 → 背包里消耗的种子/作物物品（胡萝卜和马铃薯本身就是种子）。
const CROP_SEED = {
    carrot: 'carrot',
    potato: 'potato',
    beetroot: 'beetroot_seeds',
    wheat: 'wheat_seeds',
};

// 骨粉能催熟的方块（只在 state 恰好能查方块时用于拦截明显错误目标）。
const BONEMEAL_TARGET_RE = /(wheat|carrot|potato|beetroot|_sapling|grass|fern|flower|tulip|dandelion|poppy|orchid|allium|bluet|daisy|cornflower|lily_of_the_valley|melon_stem|pumpkin_stem|torchflower|cactus|sugar_cane|kelp|sea_pickle|bamboo|vine|cocoa)/;

// 甘蔗可种的底块；仙人掌只能种在沙/红沙上。
const SUGAR_SOIL = new Set([
    'sand', 'red_sand', 'dirt', 'coarse_dirt', 'grass_block', 'podzol',
    'mud', 'rooted_dirt', 'moss_block', 'suspicious_sand',
]);
const CACTUS_SOIL = new Set(['sand', 'red_sand']);

// 可堆肥物（原版 Composter 接受植物/种子/食物残余，不接受矿物/骨粉）。
const COMPOSTABLE = new Set([
    'wheat_seeds', 'beetroot_seeds', 'melon_seeds', 'pumpkin_seeds',
    'torchflower_seeds', 'pitcher_pod',
    'wheat', 'carrot', 'potato', 'beetroot', 'apple', 'melon_slice', 'pumpkin',
    'sugar_cane', 'cactus', 'lily_pad', 'short_grass', 'tall_grass', 'fern',
    'large_fern', 'kelp', 'dried_kelp', 'seagrass', 'sea_pickle',
    'brown_mushroom', 'red_mushroom', 'brown_mushroom_block', 'red_mushroom_block',
    'mushroom_stem', 'nether_wart', 'vine', 'glow_lichen', 'glowing_berries',
    'sweet_berries', 'moss_block', 'moss_carpet', 'pink_petals', 'spore_blossom',
    'chorus_fruit', 'chorus_plant', 'crimson_roots', 'warped_roots', 'nether_sprouts',
    'shroomlight', 'weeping_vines', 'twisting_vines', 'bread', 'baked_potato',
    'cookie', 'hay_block', 'dandelion', 'poppy', 'blue_orchid', 'allium',
    'azure_bluet', 'red_tulip', 'orange_tulip', 'white_tulip', 'pink_tulip',
    'oxeye_daisy', 'cornflower', 'lily_of_the_valley', 'wither_rose', 'torchflower',
]);
const COMPOSTABLE_RE = /(_sapling$|_leaves$|_seeds$|_flower$|_tulip$)/;

function isCompostable(item) {
    const name = String(item || '').trim();
    return COMPOSTABLE.has(name) || COMPOSTABLE_RE.test(name);
}

function clampInt(value, min, max, fallback) {
    const n = Math.round(Number(value));
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, n));
}

/** 6 格内敌对始终拒绝；lowHp 时再拒绝血量 <=12 的种田/驯养。 */
function dangerReason(state, { lowHp = false, doing = '干活' } = {}) {
    const near = hostiles(state)
        .filter(e => Number(e?.dist ?? 99) <= MAX_HOSTILE_DIST)
        .sort((a, b) => Number(a.dist ?? 99) - Number(b.dist ?? 99))[0] || null;
    if (near) return `${MAX_HOSTILE_DIST} 格内有 ${near.name}（${near.dist} 格），先清怪或走开再${doing}`;
    const hp = Number(state?.health ?? 20);
    if (lowHp && hp <= LOW_HP) return `血量只有 ${hp}（<=${LOW_HP}），先吃东西回血再${doing}`;
    return null;
}

/**
 * 只在 body 快照恰好提供 blockAt 时查方块；契约里 state 没有方块网格，
 * 所以查不到返回 null，调用方按「允许但注明未校验」处理。
 */
function blockNameAt(state, x, y, z) {
    if (typeof state?.blockAt !== 'function') return null;
    try {
        const b = state.blockAt({ x: Number(x), y: Number(y), z: Number(z) });
        const name = typeof b === 'string' ? b : b?.name;
        return name ? String(name) : null;
    } catch {
        return null;
    }
}

/** 以单个物品的背包差值为准的验收；文本只用来否定明确失败。 */
function verifyDecrease(before, after, item, result, { action, note = '' } = {}) {
    const text = textOf(result);
    const name = String(item || '').trim();
    if (!name) return { ok: false, reason: `${action}未确认：缺少要核对的物品名` };
    const delta = inventoryDelta(before, after, name);
    const suffix = note ? `；${note}` : '';
    if (!notFailed(text)) {
        return { ok: false, reason: `${action}失败：${text.slice(0, 120) || '工具没有返回内容'}` };
    }
    if (delta >= 0) {
        return {
            ok: false,
            reason: `${action}未确认：文本「${text.slice(0, 80) || '无返回'}」但背包 ${name} 没减少（${delta}），可能目标不合法或已到上限${suffix}`,
        };
    }
    return { ok: true, reason: `${action}确认：${name} ${delta}${suffix}` };
}

function foodTotal(state, foods) {
    return foods.reduce((sum, f) => sum + inventoryCount(state, f), 0);
}

function foodDelta(before, after, foods) {
    return foods.reduce((sum, f) => sum + inventoryDelta(before, after, f), 0);
}

export const husbandrySkills = {
    bonemeal: defineSkill({
        id: 'bonemeal',
        description: '手持骨粉右键作物/树苗/草丛催熟；骨粉不足或目标不能催熟会明确失败。',
        tags: ['husbandry', 'farming', 'bonemeal', '施肥', '骨粉', '催熟'],
        risk: 'low',
        schema: {
            type: 'object',
            properties: {
                item: { type: 'string', enum: ['bone_meal'], description: '只接受 bone_meal（小麦种子不能催熟）' },
                x: { type: 'integer' },
                y: { type: 'integer' },
                z: { type: 'integer' },
                count: { type: 'integer', minimum: 1, maximum: 8, description: '连续使用次数，默认 1' },
            },
            required: ['x', 'y', 'z'],
            additionalProperties: false,
        },
        precheck(args, state) {
            const item = String(args?.item || 'bone_meal').trim();
            if (item !== 'bone_meal') return `${item} 不是骨粉，骨粉催熟只能用 bone_meal`;
            const count = clampInt(args?.count, 1, 8, 1);
            const have = inventoryCount(state, 'bone_meal');
            if (have <= 0) return '背包里没有骨粉 bone_meal';
            if (have < count) return `骨粉不够（有 ${have}，需要 ${count}），先补骨粉或减少 count`;
            const target = blockNameAt(state, args?.x, args?.y, args?.z);
            if (target && !BONEMEAL_TARGET_RE.test(target)) {
                return `(${args.x},${args.y},${args.z}) 的 ${target} 不能用骨粉催熟（只对作物/树苗/草丛）`;
            }
            return dangerReason(state, { lowHp: true, doing: '施肥' });
        },
        async run(ctx, args, { signal } = {}) {
            const x = Math.floor(Number(args?.x));
            const y = Math.floor(Number(args?.y));
            const z = Math.floor(Number(args?.z));
            const count = clampInt(args?.count, 1, 8, 1);
            const texts = [];
            for (let i = 0; i < count; i++) {
                const res = await ctx.bus.run('use_on_block',
                    { x, y, z, item_name: 'bone_meal' },
                    { priority: 50, timeoutMs: 30000, signal });
                const text = textOf(res);
                texts.push(text);
                // 骨粉用完 / 目标不能催熟时 body 会拒绝，立即停。
                if (!notFailed(text)) break;
            }
            return { text: texts.join(' | ') };
        },
        verify(before, after, args, result) {
            const target = blockNameAt(before, args?.x, args?.y, args?.z);
            const note = target
                ? `目标方块 ${target}`
                : 'state 无方块信息，未能校验目标是否为作物/树苗/草丛';
            return verifyDecrease(before, after, 'bone_meal', result, { action: '骨粉催熟', note });
        },
    }),

    plant_crop: defineSkill({
        id: 'plant_crop',
        description: '把胡萝卜/马铃薯/甜菜根/小麦种到指定耕地上（手持对应种子右键；需要背包里有种子）。',
        tags: ['husbandry', 'farming', 'plant', '种植', '播种', '作物'],
        risk: 'low',
        schema: {
            type: 'object',
            properties: {
                crop: { type: 'string', enum: ['carrot', 'potato', 'beetroot', 'wheat'] },
                x: { type: 'integer' },
                y: { type: 'integer' },
                z: { type: 'integer' },
            },
            required: ['crop', 'x', 'y', 'z'],
            additionalProperties: false,
        },
        precheck(args, state) {
            const crop = String(args?.crop || '').trim().toLowerCase();
            const seed = CROP_SEED[crop];
            if (!seed) return `不支持的作物 ${args?.crop}（只支持 carrot/potato/beetroot/wheat）`;
            if (inventoryCount(state, seed) <= 0) return `背包里没有 ${crop} 的种子/作物 ${seed}`;
            const target = blockNameAt(state, args?.x, args?.y, args?.z);
            if (target && target !== 'farmland') {
                return `(${args.x},${args.y},${args.z}) 是 ${target}，不是 farmland 耕地`;
            }
            return dangerReason(state, { lowHp: true, doing: '种地' });
        },
        async run(ctx, args, { signal } = {}) {
            const crop = String(args?.crop || '').trim().toLowerCase();
            const seed = CROP_SEED[crop];
            if (!seed) return { text: `不支持的作物 ${args?.crop}` };
            const res = await ctx.bus.run('use_on_block', {
                x: Math.floor(Number(args?.x)),
                y: Math.floor(Number(args?.y)),
                z: Math.floor(Number(args?.z)),
                item_name: seed,
            }, { priority: 50, timeoutMs: 30000, signal });
            return { text: textOf(res) };
        },
        verify(before, after, args, result) {
            const crop = String(args?.crop || '').trim().toLowerCase();
            const seed = CROP_SEED[crop] || '';
            const target = blockNameAt(before, args?.x, args?.y, args?.z);
            // state 契约没有方块网格：查不到时按允许处理，但把「未校验 farmland」写进 reason。
            const note = target
                ? `目标方块 ${target}`
                : 'state 无方块信息，未能校验目标是否为 farmland（按允许处理）';
            return verifyDecrease(before, after, seed, result, { action: `种 ${crop || '作物'}`, note });
        },
    }),

    plant_nether_wart: defineSkill({
        id: 'plant_nether_wart',
        description: '把地狱疣种到指定灵魂沙上（手持 nether_wart 右键灵魂沙）。',
        tags: ['husbandry', 'farming', 'nether', '地狱疣', '种植'],
        risk: 'low',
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
        precheck(args, state) {
            if (inventoryCount(state, 'nether_wart') <= 0) return '背包里没有地狱疣 nether_wart';
            const target = blockNameAt(state, args?.x, args?.y, args?.z);
            if (target && target !== 'soul_sand') {
                return `(${args.x},${args.y},${args.z}) 是 ${target}，地狱疣只能种在 soul_sand 上`;
            }
            return dangerReason(state, { lowHp: true, doing: '种地狱疣' });
        },
        async run(ctx, args, { signal } = {}) {
            const res = await ctx.bus.run('use_on_block', {
                x: Math.floor(Number(args?.x)),
                y: Math.floor(Number(args?.y)),
                z: Math.floor(Number(args?.z)),
                item_name: 'nether_wart',
            }, { priority: 50, timeoutMs: 30000, signal });
            return { text: textOf(res) };
        },
        verify(before, after, args, result) {
            const target = blockNameAt(before, args?.x, args?.y, args?.z);
            const note = target
                ? `目标方块 ${target}`
                : 'state 无方块信息，未能校验目标是否为 soul_sand';
            return verifyDecrease(before, after, 'nether_wart', result, { action: '种地狱疣', note });
        },
    }),

    plant_sugar_cane: defineSkill({
        id: 'plant_sugar_cane',
        description: '在临近水的沙/土上种甘蔗；count>1 时沿 y 向上叠放（原版自然最高 3 格，超过会由 body 明确失败）。',
        tags: ['husbandry', 'farming', 'sugar_cane', '甘蔗', '种植'],
        risk: 'low',
        schema: {
            type: 'object',
            properties: {
                x: { type: 'integer' },
                y: { type: 'integer' },
                z: { type: 'integer' },
                count: { type: 'integer', minimum: 1, maximum: 8, description: '连续种几节，默认 1' },
            },
            required: ['x', 'y', 'z'],
            additionalProperties: false,
        },
        precheck(args, state) {
            const count = clampInt(args?.count, 1, 8, 1);
            const have = inventoryCount(state, 'sugar_cane');
            if (have <= 0) return '背包里没有甘蔗 sugar_cane';
            if (have < count) return `甘蔗不够（有 ${have}，需要 ${count}）`;
            const x = Math.floor(Number(args?.x));
            const y = Math.floor(Number(args?.y));
            const z = Math.floor(Number(args?.z));
            const soil = blockNameAt(state, x, y - 1, z);
            if (soil && !SUGAR_SOIL.has(soil)) {
                return `(${x},${y - 1},${z}) 是 ${soil}，甘蔗只能种在沙/土类方块上`;
            }
            if (soil) {
                const neighbors = [[1, 0], [-1, 0], [0, 1], [0, -1]]
                    .map(([dx, dz]) => blockNameAt(state, x + dx, y, z + dz));
                const known = neighbors.filter(n => n !== null);
                if (known.length === neighbors.length && !known.some(n => n === 'water' || n === 'frosted_ice')) {
                    return `(${x},${y},${z}) 四邻没有水，甘蔗无法生长（需要相邻水/冰）`;
                }
            }
            return dangerReason(state, { lowHp: true, doing: '种甘蔗' });
        },
        async run(ctx, args, { signal } = {}) {
            const x = Math.floor(Number(args?.x));
            const y = Math.floor(Number(args?.y));
            const z = Math.floor(Number(args?.z));
            const count = clampInt(args?.count, 1, 8, 1);
            const texts = [];
            for (let i = 0; i < count; i++) {
                const res = await ctx.bus.run('place_block',
                    { x, y: y + i, z, block_name: 'sugar_cane' },
                    { priority: 50, timeoutMs: 30000, signal });
                const text = textOf(res);
                texts.push(text);
                if (!notFailed(text)) break;
            }
            return { text: texts.join(' | ') };
        },
        verify(before, after, args, result) {
            const note = blockNameAt(before, args?.x, (args?.y ?? 0) - 1, args?.z)
                ? undefined
                : 'state 无方块信息，未能校验下方土质与相邻水';
            return verifyDecrease(before, after, 'sugar_cane', result, { action: '种甘蔗', note: note || '' });
        },
    }),

    plant_cactus: defineSkill({
        id: 'plant_cactus',
        description: '在沙/红沙上种仙人掌；count>1 时沿 y 向上叠放（原版自然最高 3 格）。',
        tags: ['husbandry', 'farming', 'cactus', '仙人掌', '种植'],
        risk: 'low',
        schema: {
            type: 'object',
            properties: {
                x: { type: 'integer' },
                y: { type: 'integer' },
                z: { type: 'integer' },
                count: { type: 'integer', minimum: 1, maximum: 8, description: '连续种几节，默认 1' },
            },
            required: ['x', 'y', 'z'],
            additionalProperties: false,
        },
        precheck(args, state) {
            const count = clampInt(args?.count, 1, 8, 1);
            const have = inventoryCount(state, 'cactus');
            if (have <= 0) return '背包里没有仙人掌 cactus';
            if (have < count) return `仙人掌不够（有 ${have}，需要 ${count}）`;
            const soil = blockNameAt(state, args?.x, (args?.y ?? 0) - 1, args?.z);
            if (soil && !CACTUS_SOIL.has(soil)) {
                return `(${args.x},${args.y - 1},${args.z}) 是 ${soil}，仙人掌只能种在沙/红沙上`;
            }
            return dangerReason(state, { lowHp: true, doing: '种仙人掌' });
        },
        async run(ctx, args, { signal } = {}) {
            const x = Math.floor(Number(args?.x));
            const y = Math.floor(Number(args?.y));
            const z = Math.floor(Number(args?.z));
            const count = clampInt(args?.count, 1, 8, 1);
            const texts = [];
            for (let i = 0; i < count; i++) {
                const res = await ctx.bus.run('place_block',
                    { x, y: y + i, z, block_name: 'cactus' },
                    { priority: 50, timeoutMs: 30000, signal });
                const text = textOf(res);
                texts.push(text);
                if (!notFailed(text)) break;
            }
            return { text: texts.join(' | ') };
        },
        verify(before, after, args, result) {
            const note = blockNameAt(before, args?.x, (args?.y ?? 0) - 1, args?.z)
                ? undefined
                : 'state 无方块信息，未能校验下方是否为沙/红沙';
            return verifyDecrease(before, after, 'cactus', result, { action: '种仙人掌', note: note || '' });
        },
    }),

    plant_tree: defineSkill({
        id: 'plant_tree',
        description: '种树苗：同一调用内沿 +x 每 5 格一棵；间距小于 5 格直接拒绝（MC 树苗需要空间）。',
        tags: ['husbandry', 'farming', 'tree', '种树', '树苗'],
        risk: 'low',
        schema: {
            type: 'object',
            properties: {
                sapling: {
                    type: 'string',
                    enum: ['oak_sapling', 'birch_sapling', 'spruce_sapling', 'jungle_sapling', 'acacia_sapling', 'dark_oak_sapling'],
                },
                x: { type: 'integer' },
                y: { type: 'integer' },
                z: { type: 'integer' },
                count: { type: 'integer', minimum: 1, maximum: 4, description: '种几棵，默认 1' },
                spacing: { type: 'integer', minimum: 1, maximum: 16, description: '同一调用内树苗间距，默认 5；小于 5 会被拒绝' },
            },
            required: ['sapling', 'x', 'y', 'z'],
            additionalProperties: false,
        },
        precheck(args, state) {
            const sapling = String(args?.sapling || '').trim().toLowerCase();
            const count = clampInt(args?.count, 1, 4, 1);
            const spacing = clampInt(args?.spacing, 1, 16, 5);
            if (count > 1 && spacing < 5) {
                return `树苗间距只有 ${spacing} 格（< 5），长不出树；请把 spacing 调到至少 5`;
            }
            const have = inventoryCount(state, sapling);
            if (have <= 0) return `背包里没有树苗 ${sapling}`;
            if (have < count) return `树苗不够（有 ${have}，需要 ${count} 棵 ${sapling}）`;
            return dangerReason(state, { lowHp: true, doing: '种树' });
        },
        async run(ctx, args, { signal } = {}) {
            const sapling = String(args?.sapling || '').trim().toLowerCase();
            const count = clampInt(args?.count, 1, 4, 1);
            const spacing = clampInt(args?.spacing, 1, 16, 5);
            // precheck 会挡，但 run 也自保：不满足间距就不碰世界。
            if (count > 1 && spacing < 5) {
                return { text: `树苗间距 ${spacing} 格（< 5），拒绝种植` };
            }
            const x = Math.floor(Number(args?.x));
            const y = Math.floor(Number(args?.y));
            const z = Math.floor(Number(args?.z));
            const texts = [];
            for (let i = 0; i < count; i++) {
                const res = await ctx.bus.run('place_block',
                    { x: x + i * spacing, y, z, block_name: sapling },
                    { priority: 50, timeoutMs: 30000, signal });
                const text = textOf(res);
                texts.push(text);
                if (!notFailed(text)) break;
            }
            return { text: texts.join(' | ') };
        },
        verify(before, after, args, result) {
            const sapling = String(args?.sapling || '').trim().toLowerCase();
            const want = clampInt(args?.count, 1, 4, 1);
            const delta = inventoryDelta(before, after, sapling);
            const base = verifyDecrease(before, after, sapling, result, { action: `种 ${sapling}` });
            const partial = base.ok && delta < 0 && Math.abs(delta) < want
                ? `（部分完成 ${Math.abs(delta)}/${want}）`
                : '';
            return { ok: base.ok, reason: `${base.reason}${partial}` };
        },
    }),

    compost: defineSkill({
        id: 'compost',
        description: '把可堆肥物放进堆肥桶（手持物品右键 composter）；骨粉和矿物会被拒绝。',
        tags: ['husbandry', 'farming', 'compost', '堆肥', '肥料'],
        risk: 'low',
        schema: {
            type: 'object',
            properties: {
                item: { type: 'string', description: '要堆肥的物品，例如 wheat_seeds / carrot / kelp' },
                x: { type: 'integer' },
                y: { type: 'integer' },
                z: { type: 'integer' },
                count: { type: 'integer', minimum: 1, maximum: 8, description: '连续投放次数，默认 1' },
            },
            required: ['item', 'x', 'y', 'z'],
            additionalProperties: false,
        },
        precheck(args, state) {
            const item = String(args?.item || '').trim();
            const count = clampInt(args?.count, 1, 8, 1);
            if (!item) return '缺少 item（要放进堆肥桶的可堆肥物）';
            if (item === 'bone_meal') return '骨粉不能用来堆肥（也不要用骨粉替代堆肥）';
            if (!isCompostable(item)) {
                return `${item} 不可堆肥；只能用植物/种子/食物残余（例如 wheat_seeds、carrot、kelp）`;
            }
            const have = inventoryCount(state, item);
            if (have <= 0) return `背包里没有 ${item}`;
            if (have < count) return `${item} 不够（有 ${have}，需要 ${count}）`;
            const target = blockNameAt(state, args?.x, args?.y, args?.z);
            if (target && target !== 'composter') {
                return `(${args.x},${args.y},${args.z}) 是 ${target}，不是堆肥桶 composter`;
            }
            return dangerReason(state, { lowHp: true, doing: '堆肥' });
        },
        async run(ctx, args, { signal } = {}) {
            const item = String(args?.item || '').trim();
            const count = clampInt(args?.count, 1, 8, 1);
            const x = Math.floor(Number(args?.x));
            const y = Math.floor(Number(args?.y));
            const z = Math.floor(Number(args?.z));
            const texts = [];
            for (let i = 0; i < count; i++) {
                const res = await ctx.bus.run('use_on_block',
                    { x, y, z, item_name: item },
                    { priority: 50, timeoutMs: 30000, signal });
                const text = textOf(res);
                texts.push(text);
                if (!notFailed(text)) break;
            }
            return { text: texts.join(' | ') };
        },
        verify(before, after, args, result) {
            const item = String(args?.item || '').trim();
            const target = blockNameAt(before, args?.x, args?.y, args?.z);
            const note = target
                ? `目标方块 ${target}`
                : 'state 无方块信息，未能校验目标是否为 composter';
            return verifyDecrease(before, after, item, result, { action: `堆肥 ${item}`, note });
        },
    }),

    tame_animal: defineSkill({
        id: 'tame_animal',
        description: '按 MC 食物表驯服动物（狼→骨头，猫/豹猫→鱼，马/驴→金苹果/苹果，羊驼→小麦/干草块，鹦鹉→种子），逐只右键喂食。',
        tags: ['husbandry', 'tame', 'animal', '驯服', '宠物'],
        risk: 'medium',
        schema: {
            type: 'object',
            properties: {
                animal: { type: 'string', enum: ['wolf', 'cat', 'ocelot', 'horse', 'donkey', 'llama', 'parrot'] },
                count: { type: 'integer', minimum: 1, maximum: 4, description: '要尝试驯服几只，默认 1' },
            },
            required: ['animal'],
            additionalProperties: false,
        },
        precheck(args, state) {
            const animal = String(args?.animal || '').trim().toLowerCase();
            const foods = TAME_FOODS[animal];
            if (!foods) {
                return `不能驯服 ${args?.animal}（可驯服：${Object.keys(TAME_FOODS).join('/')}；牛/羊/猪/鸡请用 feed_animal）`;
            }
            const count = clampInt(args?.count, 1, 4, 1);
            const total = foodTotal(state, foods);
            if (total <= 0) return `背包里没有驯服 ${animal} 的食物（需要 ${foods.join('/')}）`;
            if (total < count) return `驯服 ${animal} 的食物不够（有 ${total}，需要 ${count}）`;
            return dangerReason(state, { lowHp: true, doing: '驯服动物' });
        },
        async run(ctx, args, { signal } = {}) {
            const animal = String(args?.animal || '').trim().toLowerCase();
            const foods = TAME_FOODS[animal] || [];
            const count = clampInt(args?.count, 1, 4, 1);
            // 用一份背包快照挑当前还有的食物；拿不到快照就按 precheck 已通过处理。
            let state = null;
            try { state = await ctx.body.getState({ fresh: true }); } catch {}
            const remaining = new Map(foods.map(f => [f, state ? inventoryCount(state, f) : 1]));
            const texts = [];
            for (let i = 0; i < count; i++) {
                const food = foods.find(f => (remaining.get(f) || 0) > 0);
                if (!food) {
                    texts.push(`背包里没有驯服 ${animal} 的食物了`);
                    break;
                }
                remaining.set(food, (remaining.get(food) || 0) - 1);
                const res = await ctx.bus.run('interact_entity',
                    { entity_type: animal, item_name: food },
                    { priority: 50, timeoutMs: 30000, signal });
                const text = textOf(res);
                texts.push(text);
                if (!notFailed(text)) break;
            }
            return { text: texts.join(' | ') };
        },
        verify(before, after, args, result) {
            const animal = String(args?.animal || '').trim().toLowerCase();
            const foods = TAME_FOODS[animal] || [];
            const text = textOf(result);
            const delta = foodDelta(before, after, foods);
            const tamed = /驯服|爱心|trust|信任/i.test(text);
            if (!tamed) {
                return { ok: false, reason: `${animal} 驯服未确认：返回文本没有「驯服/爱心/trust」：${text.slice(0, 100) || '无返回'}` };
            }
            if (!notFailed(text) || MISSING_PLUGIN_RE.test(text)) {
                return { ok: false, reason: `${animal} 驯服失败：${text.slice(0, 120)}` };
            }
            if (delta >= 0) {
                return { ok: false, reason: `${animal} 驯服未确认：文本说成功但食物没有减少（${delta}）` };
            }
            return { ok: true, reason: `${animal} 驯服确认：食物 ${delta}，${text.slice(0, 80)}` };
        },
    }),

    leash_animal: defineSkill({
        id: 'leash_animal',
        description: '手持拴绳右键动物把它拴住；需要背包里有 lead。',
        tags: ['husbandry', 'leash', 'lead', '拴绳', '拴住'],
        risk: 'low',
        schema: {
            type: 'object',
            properties: {
                animal: { type: 'string', description: '实体名，例如 cow / horse / wolf' },
            },
            required: ['animal'],
            additionalProperties: false,
        },
        precheck(args, state) {
            if (!String(args?.animal || '').trim()) return '缺少 animal（要拴的实体名）';
            if (inventoryCount(state, 'lead') <= 0) return '背包里没有拴绳 lead';
            return dangerReason(state, { lowHp: true, doing: '拴动物' });
        },
        async run(ctx, args, { signal } = {}) {
            const animal = String(args?.animal || '').trim().toLowerCase();
            const res = await ctx.bus.run('interact_entity',
                { entity_type: animal, item_name: 'lead' },
                { priority: 50, timeoutMs: 30000, signal });
            return { text: textOf(res) };
        },
        verify(before, after, args, result) {
            const animal = String(args?.animal || '').trim().toLowerCase();
            const text = textOf(result);
            const delta = inventoryDelta(before, after, 'lead');
            const leashed = delta < 0 || /拴住|拴上|牵住/.test(text);
            const ok = notFailed(text) && !MISSING_PLUGIN_RE.test(text) && leashed;
            return {
                ok,
                reason: ok
                    ? `已拴住 ${animal}：lead 变化 ${delta}${/拴住|拴上|牵住/.test(text) ? `，${text.slice(0, 60)}` : ''}`
                    : `${animal} 拴绳未确认：lead 变化 ${delta}，${text.slice(0, 100) || '工具没有返回内容'}`,
            };
        },
    }),

    ride_animal: defineSkill({
        id: 'ride_animal',
        description: '通过热加载插件 vehicle 骑上马/猪/炽足兽；插件不存在或没有骑上文本时明确失败。',
        tags: ['husbandry', 'ride', 'vehicle', '骑乘', '上马'],
        risk: 'medium',
        schema: {
            type: 'object',
            properties: {
                animal: { type: 'string', enum: ['horse', 'pig', 'strider'] },
                x: { type: 'integer' },
                y: { type: 'integer' },
                z: { type: 'integer' },
            },
            required: ['animal'],
            additionalProperties: false,
        },
        precheck(args, state) {
            const animal = String(args?.animal || '').trim().toLowerCase();
            if (!['horse', 'pig', 'strider'].includes(animal)) {
                return `不支持的坐骑 ${args?.animal}（只支持 horse/pig/strider）`;
            }
            // 骑乘可能用来脱身，所以不按血量拦截，但 6 格内敌对仍然先不骑。
            return dangerReason(state, { lowHp: false, doing: '骑乘' });
        },
        async run(ctx, args, { signal } = {}) {
            const animal = String(args?.animal || '').trim().toLowerCase();
            const params = { kind: animal, action: 'board' };
            for (const key of ['x', 'y', 'z']) {
                if (args?.[key] !== undefined && args?.[key] !== null) {
                    params[key] = Math.floor(Number(args[key]));
                }
            }
            const res = await ctx.bus.run('use_plugin',
                { plugin_name: 'vehicle', params },
                { priority: 50, timeoutMs: 60000, signal });
            const text = textOf(res);
            if (MISSING_PLUGIN_RE.test(text)) {
                return { text: `骑乘插件 vehicle 不可用，无法骑上 ${animal}：${text}` };
            }
            return { text };
        },
        verify(before, after, args, result) {
            const animal = String(args?.animal || '').trim().toLowerCase();
            const text = textOf(result);
            if (MISSING_PLUGIN_RE.test(text)) {
                return { ok: false, reason: `插件 vehicle 不存在或不可用：${text.slice(0, 120)}` };
            }
            const boarded = notFailed(text) && /骑上|上马|已乘坐/.test(text);
            return {
                ok: boarded,
                reason: boarded
                    ? `已骑上 ${animal}：${text.slice(0, 100)}`
                    : `骑上 ${animal} 未确认：${text.slice(0, 120) || '插件没有返回内容'}`,
            };
        },
    }),

    dismount: defineSkill({
        id: 'dismount',
        description: '通过 vehicle 插件从当前坐骑下来；下马永远允许，不受血量/敌对阻断。',
        tags: ['husbandry', 'ride', 'dismount', '下马', '离开坐骑'],
        risk: 'low',
        schema: { type: 'object', properties: {}, additionalProperties: false },
        async run(ctx, args, { signal } = {}) {
            const res = await ctx.bus.run('use_plugin',
                { plugin_name: 'vehicle', params: { action: 'dismount' } },
                { priority: 50, timeoutMs: 60000, signal });
            const text = textOf(res);
            if (MISSING_PLUGIN_RE.test(text)) return { text: `骑乘插件 vehicle 不可用，无法下马：${text}` };
            return { text };
        },
        verify(before, after, args, result) {
            const text = textOf(result);
            if (MISSING_PLUGIN_RE.test(text)) {
                return { ok: false, reason: `插件 vehicle 不存在或不可用：${text.slice(0, 120)}` };
            }
            const done = notFailed(text) && /下马|离开|已下/.test(text);
            return {
                ok: done,
                reason: done ? `已下马：${text.slice(0, 100)}` : `下马未确认：${text.slice(0, 120) || '插件没有返回内容'}`,
            };
        },
    }),

    feed_animal: defineSkill({
        id: 'feed_animal',
        description: '按 MC 食物表喂动物（牛/羊→小麦，猪→胡萝卜/马铃薯/甜菜根，鸡→种子，狼→肉，猫→鱼）；给错食物会被拒绝。',
        tags: ['husbandry', 'feed', 'animal', '喂养', '繁殖'],
        risk: 'low',
        schema: {
            type: 'object',
            properties: {
                animal: { type: 'string', description: '实体名，例如 cow / pig / chicken / wolf / cat' },
                item: { type: 'string', description: '可选，指定食物；省略则从该动物的食物表里自动选' },
                count: { type: 'integer', minimum: 1, maximum: 8, description: '喂几次，默认 1' },
            },
            required: ['animal'],
            additionalProperties: false,
        },
        precheck(args, state) {
            const animal = String(args?.animal || '').trim().toLowerCase();
            const foods = FEED_FOODS[animal];
            if (!foods) return `不支持喂养 ${animal}（支持：${Object.keys(FEED_FOODS).join('/')}）`;
            const item = String(args?.item || '').trim();
            const count = clampInt(args?.count, 1, 8, 1);
            if (item) {
                if (!foods.includes(item)) {
                    return `${animal} 不吃 ${item}（正确食物：${foods.join('/')}）`;
                }
                const have = inventoryCount(state, item);
                if (have <= 0) return `背包里没有 ${item}`;
                if (have < count) return `${item} 不够喂 ${count} 次（有 ${have}）`;
            } else {
                const total = foodTotal(state, foods);
                if (total <= 0) return `背包里没有可喂 ${animal} 的食物（需要 ${foods.join('/')}）`;
                if (total < count) return `喂 ${animal} 的食物不够（有 ${total}，需要 ${count}）`;
            }
            return dangerReason(state, { lowHp: true, doing: '喂动物' });
        },
        async run(ctx, args, { signal } = {}) {
            const animal = String(args?.animal || '').trim().toLowerCase();
            const foods = FEED_FOODS[animal] || [];
            const fixed = String(args?.item || '').trim();
            const count = clampInt(args?.count, 1, 8, 1);
            let state = null;
            try { state = await ctx.body.getState({ fresh: true }); } catch {}
            const remaining = new Map(foods.map(f => [f, state ? inventoryCount(state, f) : 1]));
            const texts = [];
            for (let i = 0; i < count; i++) {
                const food = fixed || foods.find(f => (remaining.get(f) || 0) > 0);
                if (!food || (remaining.get(food) || 0) <= 0) {
                    texts.push(`背包里没有可喂 ${animal} 的 ${fixed || '食物'} 了`);
                    break;
                }
                remaining.set(food, (remaining.get(food) || 0) - 1);
                const res = await ctx.bus.run('interact_entity',
                    { entity_type: animal, item_name: food },
                    { priority: 50, timeoutMs: 30000, signal });
                const text = textOf(res);
                texts.push(text);
                if (!notFailed(text)) break;
            }
            return { text: texts.join(' | ') };
        },
        verify(before, after, args, result) {
            const animal = String(args?.animal || '').trim().toLowerCase();
            const foods = FEED_FOODS[animal] || [];
            const fixed = String(args?.item || '').trim();
            const text = textOf(result);
            const delta = fixed ? inventoryDelta(before, after, fixed) : foodDelta(before, after, foods);
            const label = fixed || foods.join('/') || animal;
            if (!notFailed(text)) {
                return { ok: false, reason: `喂 ${animal} 失败：${text.slice(0, 120) || '工具没有返回内容'}` };
            }
            if (delta >= 0) {
                return {
                    ok: false,
                    reason: `喂 ${animal} 未确认：文本「${text.slice(0, 80) || '无返回'}」但背包 ${label} 没减少（${delta}）`,
                };
            }
            return { ok: true, reason: `喂 ${animal} 确认：${label} ${delta}` };
        },
    }),

    name_animal: defineSkill({
        id: 'name_animal',
        description: '先用 station 插件在铁砧上把 name_tag 改成指定名字，再手持命名牌右键动物；插件缺失时明确失败且不消耗命名牌。',
        tags: ['husbandry', 'name', 'name_tag', '命名', '名字'],
        risk: 'low',
        schema: {
            type: 'object',
            properties: {
                animal: { type: 'string', description: '实体名，例如 wolf / cat / horse' },
                name: { type: 'string', maxLength: 32, description: '要给动物起的名字' },
            },
            required: ['animal', 'name'],
            additionalProperties: false,
        },
        precheck(args, state) {
            if (!String(args?.animal || '').trim()) return '缺少 animal（要命名的实体名）';
            if (!String(args?.name || '').trim()) return '缺少 name（名字不能为空）';
            if (inventoryCount(state, 'name_tag') <= 0) return '背包里没有命名牌 name_tag';
            return dangerReason(state, { lowHp: false, doing: '给动物命名' });
        },
        async run(ctx, args, { signal } = {}) {
            const animal = String(args?.animal || '').trim().toLowerCase();
            const name = String(args?.name || '').trim();
            const stationRes = await ctx.bus.run('use_plugin', {
                plugin_name: 'station',
                params: { kind: 'anvil', action: 'rename', item: 'name_tag', name },
            }, { priority: 50, timeoutMs: 60000, signal });
            const stationText = textOf(stationRes);
            if (MISSING_PLUGIN_RE.test(stationText) || !notFailed(stationText)) {
                // 没改成名字就不要右键，避免白白消耗 name_tag。
                return {
                    text: `命名台插件 station 不可用或改名失败，未消耗 name_tag：${stationText.slice(0, 160)}`,
                    stationFailed: true,
                };
            }
            const interactRes = await ctx.bus.run('interact_entity',
                { entity_type: animal, item_name: 'name_tag' },
                { priority: 50, timeoutMs: 30000, signal });
            return { text: `${stationText} | ${textOf(interactRes)}` };
        },
        verify(before, after, args, result) {
            const animal = String(args?.animal || '').trim().toLowerCase();
            const name = String(args?.name || '').trim();
            const text = textOf(result);
            const delta = inventoryDelta(before, after, 'name_tag');
            const hasName = Boolean(name) && text.includes(name);
            const ok = notFailed(text) && !MISSING_PLUGIN_RE.test(text) && hasName && delta < 0;
            if (MISSING_PLUGIN_RE.test(text)) {
                return { ok: false, reason: `插件 station 不存在或不可用：${text.slice(0, 120)}` };
            }
            if (!hasName) {
                return { ok: false, reason: `命名未确认：返回文本里没有名字「${name}」：${text.slice(0, 100) || '无返回'}` };
            }
            if (delta >= 0) {
                return { ok: false, reason: `命名未确认：文本出现「${name}」但 name_tag 没减少（${delta}）` };
            }
            return { ok: true, reason: `已给 ${animal} 命名「${name}」：name_tag ${delta}` };
        },
    }),
};
