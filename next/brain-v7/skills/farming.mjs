// Farming skills: till/sow one block, harvest mature wheat, breed animals.
//
// The body owns the mechanics (till_and_sow, collect_blocks, hot-loaded
// survival plugins). This layer only adds the Minecraft rules: a hoe and seeds
// are required before tilling, hostiles must not be standing in the field, and
// "harvested" means wheat went up or seeds went down — never just a nice text.

import {
    defineSkill, inventoryCount, inventoryDelta, notFailed, textOf,
    hostiles,
} from './_core.mjs';

const HOE_RE = /_hoe$/;
const SEED_NAME_DEFAULT = 'wheat_seeds';
const MISSING_PLUGIN_RE = /未找到热加载插件|插件.*未安装|未找到.*插件|缺少有效的.*farm|farmA|farmB|农田坐标/;

// crop seed -> the crop block it grows into (used in reasons/description).
const SEED_CROP = {
    wheat_seeds: 'wheat',
    carrot: 'carrot',
    potato: 'potato',
    beetroot_seeds: 'beetroot',
};

const BREED_FOOD = {
    cow: ['wheat'],
    sheep: ['wheat'],
    pig: ['carrot', 'potato', 'beetroot'],
    chicken: ['wheat_seeds', 'beetroot_seeds', 'melon_seeds', 'pumpkin_seeds'],
};

const ANIMALS = ['cow', 'sheep', 'pig', 'chicken'];

function countMatching(state, re) {
    return Object.entries(state?.inventory || {})
        .reduce((sum, [name, n]) => (re.test(name) ? sum + Number(n || 0) : sum), 0);
}

function nearHostile(state, maxDist) {
    return hostiles(state)
        .filter(e => Number(e?.dist ?? 99) <= maxDist)
        .sort((a, b) => Number(a.dist ?? 99) - Number(b.dist ?? 99))[0] || null;
}

function clampInt(value, min, max, fallback) {
    const n = Math.round(Number(value));
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, n));
}

export const farmingSkills = {
    till_sow: defineSkill({
        id: 'till_sow',
        description: '把脚边的泥土/草方块犁成耕地并种下种子（需要锄头和种子，附近有怪时不做）。',
        tags: ['farming', 'farm', 'till', 'plant', '耕', '种地', '播种'],
        risk: 'low',
        schema: {
            type: 'object',
            properties: {
                x: { type: 'integer' },
                y: { type: 'integer' },
                z: { type: 'integer' },
                seed_name: { type: 'string', description: '默认 wheat_seeds；胡萝卜/马铃薯直接用 carrot / potato' },
            },
            required: ['x', 'y', 'z'],
            additionalProperties: false,
        },
        precheck(args, state) {
            if (!countMatching(state, HOE_RE)) return '背包里没有锄头（*_hoe），先合成一把再耕地';
            const seedName = String(args?.seed_name || SEED_NAME_DEFAULT).trim();
            if (inventoryCount(state, seedName) <= 0) return `背包里没有种子 ${seedName}（默认小麦种子 wheat_seeds）`;
            const near = nearHostile(state, 6);
            if (near) return `6 格内有 ${near.name}（${near.dist} 格），先清怪或走开再种地`;
            return null;
        },
        async run(ctx, args, { signal } = {}) {
            const payload = {
                x: Math.floor(Number(args.x)),
                y: Math.floor(Number(args.y)),
                z: Math.floor(Number(args.z)),
                seed_name: String(args.seed_name || SEED_NAME_DEFAULT).trim(),
            };
            const res = await ctx.bus.run('till_and_sow', payload, { priority: 50, timeoutMs: 60000, signal });
            return { text: textOf(res) };
        },
        verify(before, after, args, result) {
            const text = textOf(result);
            const seedName = String(args?.seed_name || SEED_NAME_DEFAULT).trim();
            const crop = SEED_CROP[seedName] || seedName;
            const done = notFailed(text) && /耕地|种下/.test(text);
            return {
                ok: done,
                reason: done
                    ? `已在 (${args.x},${args.y},${args.z}) 处理 ${crop}：${text.slice(0, 100)}`
                    : `耕地/播种未确认：${text.slice(0, 120) || '工具没有返回内容'}`,
            };
        },
    }),

    harvest: defineSkill({
        id: 'harvest',
        description: '收成熟的小麦：优先用热加载插件 wheat_bread_auto（收割+补种+存面包），插件不可用时回退手动收割。',
        tags: ['farming', 'harvest', 'wheat', '收麦', '收割', '农场'],
        risk: 'low',
        schema: {
            type: 'object',
            properties: {
                radius: { type: 'integer', minimum: 4, maximum: 32, description: '收割半径，默认 12' },
            },
            additionalProperties: false,
        },
        async run(ctx, args, { signal } = {}) {
            const radius = clampInt(args?.radius, 4, 32, 12);
            const pluginRes = await ctx.bus.run('use_plugin',
                { plugin_name: 'wheat_bread_auto', params: { radius } },
                { priority: 50, timeoutMs: 120000, signal });
            const pluginText = textOf(pluginRes);
            if (!MISSING_PLUGIN_RE.test(pluginText)) return { text: pluginText };
            // Plugin not loaded: harvest mature wheat by hand and walk over the drops.
            ctx.log?.(`[farming] wheat_bread_auto 不可用，回退手动收割：${pluginText.slice(0, 80)}`);
            const collectRes = await ctx.bus.run('collect_blocks',
                { block_name: 'wheat', count: 8 },
                { priority: 50, timeoutMs: 60000, signal });
            const collectText = textOf(collectRes);
            let pickText = '';
            try {
                const pickRes = await ctx.bus.run('pickup_nearby_items',
                    { radius: 6 },
                    { priority: 50, timeoutMs: 30000, signal });
                pickText = textOf(pickRes);
            } catch {}
            return {
                text: `插件 wheat_bread_auto 未找到，改为手动收割：${collectText}${pickText ? `；${pickText}` : ''}`,
                fellBack: true,
            };
        },
        verify(before, after, args, result) {
            const wheatDelta = inventoryDelta(before, after, 'wheat');
            const seedDelta = inventoryDelta(before, after, 'wheat_seeds');
            const ok = wheatDelta > 0 || seedDelta < 0;
            return {
                ok,
                reason: `小麦背包变化 ${wheatDelta >= 0 ? '+' : ''}${wheatDelta}，种子变化 ${seedDelta >= 0 ? '+' : ''}${seedDelta}`,
            };
        },
    }),

    breed: defineSkill({
        id: 'breed',
        description: '用对应食物把附近同类动物引到一起繁殖（牛/羊用小麦，猪用胡萝卜/马铃薯/甜菜根，鸡用种子）。',
        tags: ['farming', 'breed', 'animal', '繁殖', '养殖', '动物'],
        risk: 'low',
        schema: {
            type: 'object',
            properties: {
                animal: { type: 'string', enum: ANIMALS },
                count: { type: 'integer', minimum: 1, maximum: 4, description: '想要配对的动物对数量，默认 1' },
            },
            required: ['animal'],
            additionalProperties: false,
        },
        precheck(args, state) {
            const animal = String(args?.animal || '').trim().toLowerCase();
            const foods = BREED_FOOD[animal];
            if (!foods) return `不支持的动物 ${args?.animal}（只支持 ${ANIMALS.join('/')}）`;
            const have = foods.filter(f => inventoryCount(state, f) > 0);
            if (!have.length) return `背包里没有可喂 ${animal} 的食物（需要 ${foods.join('/')}）`;
            return null;
        },
        async run(ctx, args, { signal } = {}) {
            const animal = String(args.animal || '').trim().toLowerCase();
            const res = await ctx.bus.run('use_plugin',
                { plugin_name: 'lure_and_breed', params: { animal } },
                { priority: 50, timeoutMs: 120000, signal });
            return { text: textOf(res) };
        },
        verify(before, after, args, result) {
            const text = textOf(result);
            const ok = notFailed(text) && /繁殖|已配对|baby|幼崽/i.test(text);
            return {
                ok,
                reason: ok
                    ? `${args.animal} 繁殖确认：${text.slice(0, 100)}`
                    : `${args.animal} 繁殖未确认：${text.slice(0, 120) || '插件没有返回内容'}`,
            };
        },
    }),
};
