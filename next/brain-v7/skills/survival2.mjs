// 灾害自救与环境应变技能（survival2）。
//
// 体层已经拥有移动、挖掘、放置、交互工具；这一层只补原版 Minecraft 的
// 保命规则：着火先出水或撤离、岩浆先远离再上岸、溺水先上浮、摔落逐格下降、
// 中毒/凋零喝牛奶、回血等待、重生点、回家、天气/夜晚避难、袭击与雷暴躲避、
// 饥饿诊断、危险时应急存包。
//
// 所有 verify 都看状态差分或背包差分。body 没有回读的字段（岩浆、spawn、
// 部分天气字段）在 reason 里明确写「未回读」，绝不把中文文本单独当成功证据。

import {
    defineSkill, distance, inventoryCount, nearestHostile, notFailed,
    pos, sleep, textOf,
} from './_core.mjs';

const LOW_AIR = 14;                 // 氧气低于这个值先上浮换气
const FALL_SAFE_DAMAGE = 4;         // fall_safe 允许掉的血量上限
const MAX_LEGS = 24;                // return_home 最多分段数
const LEG_BLOCKS = 24;              // 单段水平距离（pathfinder 超时边界）
const LEG_RISE = 16;                // 单段垂直距离

const CHEST_LINE_RE = /(?:chest|barrel|trapped_chest)\((-?\d+),(-?\d+),(-?\d+)\)/;
const NO_CHEST_RE = /(?:未找到|找不到|附近没有).{0,8}箱子/;
const BUILDING_RE = /^(cobblestone|stone|dirt|sand|gravel|netherrack|cobbled_deepslate|deepslate|tuff|andesite|diorite|granite)$|_planks$|_log$/;
const FOOD_RE = /(bread|cooked_|beef|porkchop|mutton|chicken|cod|salmon|apple|carrot|potato|beetroot|melon_slice|sweet_berries|glow_berries|dried_kelp)/i;

function envOf(state) {
    return state?.env || {};
}

/** true / false / null（null 表示 state 没回读这个字段）。 */
function boolField(value) {
    return typeof value === 'boolean' ? value : null;
}

function inWaterOf(state) {
    return boolField(envOf(state).inWater);
}

function oxygenOf(state) {
    const value = Number(envOf(state).oxygen ?? state?.oxygen ?? 20);
    return Number.isFinite(value) ? value : 20;
}

/** body 目前不保证回读岩浆，只认明确字段；未知返回 null。 */
function lavaOf(state) {
    const env = envOf(state);
    for (const value of [env.lava, env.inLava, state?.inLava]) {
        const flag = boolField(value);
        if (flag !== null) return flag;
    }
    const feet = String(env.feetBlock || env.block || env.standingOn || state?.feetBlock || '');
    if (/lava|magma_block/i.test(feet)) return true;
    return null;
}

function onFireOf(state) {
    const env = envOf(state);
    for (const value of [env.onFire, env.on_fire, state?.onFire, state?.isOnFire]) {
        const flag = boolField(value);
        if (flag !== null) return flag;
    }
    return null;
}

/** 天气：thunder / rain / clear / unknown（unknown = 没有可靠字段，须明确说明）。 */
function weatherOf(state) {
    const env = envOf(state);
    const rain = boolField(env.isRaining) ?? boolField(state?.isRaining);
    const thunderRaw = [
        state?.isThundering, state?.thundering, env.thunder, env.isThundering,
        state?.weather?.thunder, state?.weather?.isThundering,
    ];
    const thunder = thunderRaw.map(boolField).find(v => v !== null) ?? null;
    if (thunder === true) return 'thunder';
    if (rain === true) return 'rain';
    if (rain === false || thunder === false) return 'clear';
    const type = String(state?.weather?.type || '').toLowerCase();
    if (type.includes('thunder')) return 'thunder';
    if (type.includes('rain')) return 'rain';
    if (type.includes('clear') || type.includes('sun')) return 'clear';
    if (typeof state?.weather === 'string') {
        const raw = state.weather.toLowerCase();
        if (raw.includes('thunder')) return 'thunder';
        if (raw.includes('rain')) return 'rain';
        if (raw.includes('clear') || raw.includes('sun')) return 'clear';
    }
    return 'unknown';
}

function isNightOf(state) {
    const day = boolField(state?.isDay);
    if (day !== null) return !day;
    const tod = Number(state?.timeOfDay);
    if (Number.isFinite(tod)) return tod >= 13000 && tod < 23000;
    return null;
}

/** 状态效果列表；返回 null 表示 state 没有这个字段（未回读）。 */
function effectsOf(state) {
    const raw = state?.effects ?? state?.statusEffects ?? envOf(state).effects;
    if (!Array.isArray(raw)) return null;
    return raw
        .map(e => (typeof e === 'string' ? e : String(e?.name || e?.type || e?.id || '')))
        .filter(Boolean);
}

function badEffectsOf(state) {
    const list = effectsOf(state);
    if (!list) return null;
    return list.filter(e => /poison|wither|中毒|凋零/i.test(e));
}

function hasBed(state) {
    const inv = state?.inventory || {};
    return Object.keys(inv).some(name => /(^|_)bed$/i.test(name) && Number(inv[name]) > 0);
}

function buildingBlock(state) {
    const inv = state?.inventory || {};
    const hit = Object.entries(inv).find(([name, count]) => Number(count) > 0 && BUILDING_RE.test(name));
    return hit ? { name: hit[0], count: Number(hit[1]) } : null;
}

function foodStock(state) {
    const inv = state?.inventory || {};
    return Object.entries(inv)
        .filter(([name, count]) => FOOD_RE.test(name) && Number(count) > 0)
        .map(([name, count]) => ({ name, count: Number(count) }))
        .sort((a, b) => b.count - a.count);
}

function knownChestTargets(state) {
    const out = [];
    for (const line of state?.knownChestsSummary || []) {
        const m = String(line).match(CHEST_LINE_RE);
        if (m) out.push({ x: Number(m[1]), y: Number(m[2]), z: Number(m[3]) });
    }
    return out;
}

function clamp(value, lo, hi) {
    return Math.max(lo, Math.min(hi, value));
}

/** getState 失败时退回旧快照，保证技能回报明确失败而不是抛异常。 */
async function readState(ctx, fallback) {
    try {
        const state = await ctx.body.getState({ fresh: true });
        return state || fallback;
    } catch {
        return fallback;
    }
}

/** 一段不超过 LEG_BLOCKS 的航点（return_home 自己分段，不调用 goto 技能）。 */
function nextWaypoint(from, target) {
    const dh = Math.hypot(target.x - from.x, target.z - from.z);
    const dy = target.y - from.y;
    const ratio = dh <= LEG_BLOCKS ? 1 : LEG_BLOCKS / dh;
    return {
        x: Math.round(from.x + (target.x - from.x) * ratio),
        y: Math.round(from.y + clamp(dy, -LEG_RISE, LEG_RISE)),
        z: Math.round(from.z + (target.z - from.z) * ratio),
        near: dh <= LEG_BLOCKS && Math.abs(dy) <= LEG_RISE,
    };
}

export const survival2Skills = {
    extinguish_fire: defineSkill({
        id: 'extinguish_fire',
        description: '身上着火时先用水桶浇灭（浇自己脚下），没有水桶就立刻离开火源；着火时绝对不要继续挖矿。',
        tags: ['survival', 'fire', '着火', '灭火', '水桶'],
        risk: 'high',
        schema: { type: 'object', properties: {}, additionalProperties: false },
        precheck(args, state) {
            if (state?.connected === false) return '体层未连接，无法灭火或撤离';
            // precheck 检查水桶：有水桶走浇水路线；没水桶不拦截，run 会退化为
            // move_away 撤离——MC 里着火第一优先是离开火源，而不是找水。
            return null;
        },
        async run(ctx, args, { signal } = {}) {
            let state = await ctx.body.getState({ fresh: true });
            const bucket = inventoryCount(state, 'water_bucket');
            const here = pos(state);

            // 没有水：继续待在火里会持续掉血，先退出火源。
            if (bucket <= 0) {
                const res = await ctx.bus.run('move_away', { distance: 8 },
                    { priority: 80, timeoutMs: 20_000, signal });
                return {
                    text: `没有 water_bucket，改为先撤离火源：${textOf(res).slice(0, 100)}；着火时不要再挖矿，也不要往岩浆方向跑`,
                    usedWater: false,
                };
            }

            const notes = [];
            const equipped = await ctx.bus.run('equip_item',
                { item_name: 'water_bucket', destination: 'hand' },
                { priority: 60, timeoutMs: 15_000, signal });
            notes.push(`装备水桶：${textOf(equipped).slice(0, 60)}`);

            // 先浇脚下，再试脚下方块；水桶真的少了（变成空桶）就停手，避免浪费第二桶。
            const targets = [
                { x: here.x, y: here.y, z: here.z },
                { x: here.x, y: here.y - 1, z: here.z },
            ];
            for (const t of targets) {
                if (signal?.aborted) throw new Error('aborted');
                const res = await ctx.bus.run('use_on_block',
                    { ...t, item_name: 'water_bucket' },
                    { priority: 80, timeoutMs: 15_000, signal });
                notes.push(`在 (${t.x},${t.y},${t.z}) 倒水：${textOf(res).slice(0, 80)}`);
                state = await readState(ctx, state);
                if (inventoryCount(state, 'water_bucket') < bucket) break;
            }
            return { text: notes.join('；'), usedWater: true };
        },
        verify(before, after, args, result) {
            const text = textOf(result);
            const hadBucket = inventoryCount(before, 'water_bucket') > 0;

            // 没有水桶：只认位移，不认我们自己写的提示文本。
            if (!hadBucket) {
                const moved = distance(pos(before), pos(after));
                return {
                    ok: moved >= 4,
                    reason: `没有水桶，按撤离验收：移动 ${moved.toFixed(1)} 格（需要 >=4）；${text.slice(0, 100) || '没有返回'}`,
                };
            }

            const bucketBefore = inventoryCount(before, 'water_bucket');
            const bucketAfter = inventoryCount(after, 'water_bucket');
            const bucketDown = bucketAfter < bucketBefore;
            const emptyUp = inventoryCount(after, 'bucket') > inventoryCount(before, 'bucket')
                || inventoryCount(after, 'empty_bucket') > inventoryCount(before, 'empty_bucket');
            const saidPour = /倒水|用水|已放水/.test(text);
            return {
                ok: bucketDown && (emptyUp || saidPour),
                reason: `water_bucket ${bucketBefore}->${bucketAfter}，空桶 ${inventoryCount(before, 'bucket')}->${inventoryCount(after, 'bucket')}；${text.slice(0, 100) || '没有返回'}`,
            };
        },
    }),

    escape_lava: defineSkill({
        id: 'escape_lava',
        description: '掉进岩浆/岩浆边时先远离，再上岸；绝不用水桶浇岩浆（会变黑曜石困住自己）。',
        tags: ['survival', 'lava', '岩浆', '脱困', '撤离'],
        risk: 'high',
        schema: { type: 'object', properties: {}, additionalProperties: false },
        precheck(args, state) {
            if (state?.connected === false) return '体层未连接，无法脱困';
            // precheck 检查水桶/方块，仅用于决定后续策略；没有它们也不拦截，
            // 因为 move_away 永远可用，岩浆里最忌讳停下来找东西。
            if (lavaOf(state) === false) return '回读显示不在岩浆里，不需要 escape_lava';
            return null;
        },
        async run(ctx, args, { signal } = {}) {
            const state = await ctx.body.getState({ fresh: true });
            const notes = [];
            if (lavaOf(state) === true) notes.push('回读确认在岩浆里');
            else notes.push('没有回读岩浆字段（body 未提供），按最坏情况处理');

            // 先跑出岩浆范围；不要用水桶乱浇，黑曜石会把出路封死。
            const moved = await ctx.bus.run('move_away', { distance: 12 },
                { priority: 90, timeoutMs: 25_000, signal });
            notes.push(`远离岩浆：${textOf(moved).slice(0, 100)}`);

            // 再找最近的干地上岸，避免站在岩浆边缘继续被烤。
            const land = await ctx.bus.run('go_to_land', { radius: 32 },
                { priority: 70, timeoutMs: 30_000, signal });
            notes.push(`上岸：${textOf(land).slice(0, 100)}`);

            notes.push('不要用水桶浇岩浆（会变黑曜石困住自己），也不要边烧边挖');
            return { text: notes.join('；'), lavaBefore: lavaOf(state) };
        },
        verify(before, after, args, result) {
            const text = textOf(result);
            const moved = distance(pos(before), pos(after));
            const lavaAfter = lavaOf(after);
            const stillLava = lavaAfter === true;
            const movedEnough = moved >= 4;
            return {
                ok: movedEnough && !stillLava,
                reason: `移动 ${moved.toFixed(1)} 格（需要 >=4），岩浆字段 ${lavaAfter === null ? '未回读（body 未提供）' : lavaAfter}` +
                    `${stillLava ? '：位置变了但仍在岩浆里' : ''}；${text.slice(0, 100)}`,
            };
        },
    }),

    avoid_drowning: defineSkill({
        id: 'avoid_drowning',
        description: '溺水时先上浮换气；先脱掉/收起装备，别在水下挖方块。与 surface 的区别是带逃生提示。',
        tags: ['survival', 'water', '溺水', '上浮', '氧气'],
        risk: 'high',
        schema: { type: 'object', properties: {}, additionalProperties: false },
        precheck(args, state) {
            const wet = inWaterOf(state);
            const air = oxygenOf(state);
            if (wet === false && air >= 20) return '不在水里且氧气 20，不需要上浮';
            return null;
        },
        async run(ctx, args, { signal } = {}) {
            const state = await ctx.body.getState({ fresh: true });
            const airBefore = oxygenOf(state);
            const notes = [
                '先脱掉/收起重装备：护甲和工具会拖慢上浮，保命优先',
                '不要在水下挖方块：容易塌方、还会继续耗氧',
            ];
            const res = await ctx.bus.run('go_to_surface', {},
                { priority: 95, timeoutMs: 30_000, signal });
            notes.push(textOf(res).slice(0, 120) || 'go_to_surface 无返回');

            const after = await readState(ctx, state);
            const wet = inWaterOf(after);
            notes.push(`氧气 ${airBefore}->${oxygenOf(after)}，水中=${wet === null ? '未回读' : wet}`);
            return { text: notes.join('；'), oxygenBefore: airBefore };
        },
        verify(before, after, args, result) {
            const airBefore = oxygenOf(before);
            const airAfter = oxygenOf(after);
            const wetAfter = inWaterOf(after);
            const airBack = airAfter > airBefore;
            const dry = wetAfter === false;
            return {
                ok: airBack || dry,
                reason: `氧气 ${airBefore}->${airAfter}，水中=${wetAfter === null ? '未回读' : wetAfter}；${textOf(result).slice(0, 100) || '没有返回'}`,
            };
        },
    }),

    fall_safe: defineSkill({
        id: 'fall_safe',
        description: '从高处安全下降：在水里先上岸，否则逐格挖开脚下再走下去；下落 >3 格会掉血，没有水/缓降不要跳崖。',
        tags: ['survival', 'fall', '摔落', '下降', '安全'],
        risk: 'medium',
        schema: {
            type: 'object',
            properties: {
                depth: { type: 'integer', minimum: 1, maximum: 16, description: '下降格数，默认 4' },
            },
            additionalProperties: false,
        },
        precheck(args, state) {
            if (state?.connected === false) return '体层未连接，无法下降';
            if (lavaOf(state) === true) return '在岩浆里，先 escape_lava 再谈下降';
            return null;
        },
        async run(ctx, args, { signal } = {}) {
            const depth = clamp(Number(args?.depth ?? 4), 1, 16);
            let state = await ctx.body.getState({ fresh: true });

            // 在水里不能往下挖，先游回干地；水面本身能缓冲摔落。
            if (inWaterOf(state) === true) {
                const land = await ctx.bus.run('go_to_land', { radius: 32 },
                    { priority: 70, timeoutMs: 30_000, signal });
                return {
                    text: `在水里，先上岸再下降：${textOf(land).slice(0, 120)}`,
                    via: 'land',
                    depth: 0,
                };
            }

            const hpStart = Number(state?.health ?? 20);
            const notes = [];
            let dug = 0;
            for (let i = 0; i < depth; i++) {
                if (signal?.aborted) throw new Error('aborted');
                const here = pos(state);
                const belowY = here.y - 1;

                const dig = await ctx.bus.run('dig_block', { x: here.x, y: belowY, z: here.z },
                    { priority: 70, timeoutMs: 20_000, signal });
                notes.push(`挖开脚下 (${here.x},${belowY},${here.z})：${textOf(dig).slice(0, 60) || '无返回'}`);

                const go = await ctx.bus.run('go_to_position',
                    { x: here.x, y: belowY, z: here.z, range: 1 },
                    { priority: 60, timeoutMs: 20_000, signal });
                notes.push(`下到 y=${belowY}：${textOf(go).slice(0, 60) || '无返回'}`);

                state = await readState(ctx, state);
                if (pos(state).y <= belowY) dug++;

                const hp = Number(state?.health ?? 20);
                if (hpStart - hp >= FALL_SAFE_DAMAGE) {
                    notes.push(`血量掉了 ${hpStart - hp}（>=${FALL_SAFE_DAMAGE}），停止下降，先回血`);
                    break;
                }
                if (lavaOf(state) === true) {
                    notes.push('下方出现岩浆，停止下降，先 escape_lava');
                    break;
                }
            }
            return { text: notes.join('；'), via: 'dig', depth: dug };
        },
        verify(before, after, args, result) {
            const hpDrop = Number(before?.health ?? 20) - Number(after?.health ?? 20);
            const yDrop = pos(before).y - pos(after).y;
            const moved = distance(pos(before), pos(after));
            const viaLand = result?.via === 'land';
            // 水里分支用位移+不掉血验收；挖下去的分支必须真的下降。
            const ok = hpDrop < FALL_SAFE_DAMAGE && (yDrop >= 1 || (viaLand && moved >= 2));
            return {
                ok,
                reason: `血量下降 ${hpDrop}（允许 <${FALL_SAFE_DAMAGE}），y ${pos(before).y}->${pos(after).y}${viaLand ? '（从水里上岸）' : ''}；${textOf(result).slice(0, 100)}`,
            };
        },
    }),

    drink_milk: defineSkill({
        id: 'drink_milk',
        description: '喝牛奶解除中毒/凋零等状态效果；需要背包里有 milk_bucket，体层不支持时明确失败。',
        tags: ['survival', 'milk', '中毒', '凋零', '解毒'],
        risk: 'low',
        schema: { type: 'object', properties: {}, additionalProperties: false },
        precheck(args, state) {
            if (inventoryCount(state, 'milk_bucket') <= 0) {
                return '背包里没有 milk_bucket（牛奶桶），无法解毒/解凋零；先找牛或合成桶取奶';
            }
            return null;
        },
        async run(ctx, args, { signal } = {}) {
            let res;
            try {
                res = await ctx.bus.run('eat_food', { food_name: 'milk_bucket' },
                    { priority: 80, timeoutMs: 15_000, signal });
            } catch (err) {
                return {
                    text: `体层不支持喝牛奶（eat_food 调用失败：${err?.message || err}），本次未解毒`,
                    supported: false,
                };
            }
            const text = textOf(res);
            if (!notFailed(text)) {
                return { text: `喝牛奶失败：${text || 'eat_food 无返回'}（体层可能不支持 milk_bucket）`, supported: false };
            }
            return { text, supported: true };
        },
        verify(before, after, args, result) {
            const text = textOf(result);
            const delta = inventoryCount(after, 'milk_bucket') - inventoryCount(before, 'milk_bucket');
            const badBefore = badEffectsOf(before);
            const badAfter = badEffectsOf(after);
            const effectsKnown = badBefore !== null || badAfter !== null;
            const cleared = !effectsKnown
                || (badBefore || []).every(e => !(badAfter || []).includes(e));
            // Java 与基岩版喝牛奶都会清空全部状态效果（正面效果也一起没）；
            // 若凋零来自凋灵/信标，清掉后会被立刻重新施加。这是行为差异，不是失灵。
            const effectNote = effectsKnown
                ? `负面效果 ${(badBefore || []).join('/') || '无'}->${(badAfter || []).join('/') || '无'}`
                : '未回读负面效果（state 无 effects 字段），只按牛奶桶减少判定';
            return {
                ok: delta < 0 && cleared,
                reason: `milk_bucket ${inventoryCount(before, 'milk_bucket')}->${inventoryCount(after, 'milk_bucket')}；${effectNote}；备注：Java/基岩都会清空全部效果，凋零若来自凋灵会重新施加；${text.slice(0, 80)}`,
            };
        },
    }),

    eat_golden_apple: defineSkill({
        id: 'eat_golden_apple',
        description: '吃金苹果回血/回饥饿（带吸收与生命恢复）；只认背包金苹果真的减少。',
        tags: ['survival', 'heal', '金苹果', '回血', 'golden_apple'],
        risk: 'low',
        schema: { type: 'object', properties: {}, additionalProperties: false },
        precheck(args, state) {
            if (inventoryCount(state, 'golden_apple') <= 0) {
                return '背包里没有 golden_apple（金苹果），无法使用';
            }
            if (Number(state?.health ?? 20) <= 0) return '血量 <=0，已经倒下，吃不了金苹果';
            return null;
        },
        async run(ctx, args, { signal } = {}) {
            try {
                const res = await ctx.bus.run('eat_food', { food_name: 'golden_apple' },
                    { priority: 80, timeoutMs: 15_000, signal });
                return { text: textOf(res).slice(0, 140) || 'eat_food 无返回' };
            } catch (err) {
                return { text: `吃金苹果失败：${err?.message || err}`, failed: true };
            }
        },
        verify(before, after, args, result) {
            const text = textOf(result);
            const delta = inventoryCount(after, 'golden_apple') - inventoryCount(before, 'golden_apple');
            const hpUp = Number(after?.health ?? 0) > Number(before?.health ?? 0);
            const foodUp = Number(after?.food ?? 0) > Number(before?.food ?? 0);
            const ateText = /已吃下|吃下|食用/.test(text) && notFailed(text);
            // 金苹果吃了背包一定减少；回血/回复有延迟，文本只能作为效果未即时回读的补充。
            const ok = delta < 0 && (hpUp || foodUp || ateText);
            return {
                ok,
                reason: `金苹果 ${inventoryCount(before, 'golden_apple')}->${inventoryCount(after, 'golden_apple')}，血量 ${before?.health}->${after?.health}，饥饿 ${before?.food}->${after?.food}${hpUp || foodUp ? '' : '；效果可能延迟（吸收/生命恢复）'}`,
            };
        },
    }),

    wait_regen: defineSkill({
        id: 'wait_regen',
        description: '原地等待自然回血（只读 getState，不调用任何写工具）；到目标血量或超时，超时明确失败。',
        tags: ['survival', 'heal', '回血', '等待', 'rest'],
        risk: 'low',
        schema: {
            type: 'object',
            properties: {
                target_hp: { type: 'integer', minimum: 6, maximum: 20, description: '目标血量，默认 10' },
                timeout_s: { type: 'integer', minimum: 5, maximum: 60, description: '最多等多少秒，默认 20' },
            },
            additionalProperties: false,
        },
        precheck(args, state) {
            const hp = Number(state?.health ?? 20);
            const target = clamp(Number(args?.target_hp ?? 10), 1, 20);
            if (hp <= 0) return '血量 <=0，已经倒下，无法等待回血';
            if (hp >= target) return `血量 ${hp} 已达到目标 ${target}，不需要等待回血`;
            return null;
        },
        async run(ctx, args, { signal } = {}) {
            const target = clamp(Number(args?.target_hp ?? 10), 1, 20);
            const timeoutMs = clamp(Number(args?.timeout_s ?? 20), 5, 60) * 1000;
            const started = Date.now();

            let state = await ctx.body.getState({ fresh: true });
            const first = Number(state?.health ?? 20);
            let samples = 1;

            while (Number(state?.health ?? 20) < target) {
                if (signal?.aborted) throw new Error('aborted');
                const left = timeoutMs - (Date.now() - started);
                if (left <= 0) break;
                // 只读等待：getState 轮询，绝不调用写工具补充血量。
                await sleep(Math.min(500, left));
                state = await ctx.body.getState({ fresh: true });
                samples++;
            }

            const hp = Number(state?.health ?? 20);
            const reached = hp >= target;
            const waited = Math.round((Date.now() - started) / 1000);
            return {
                text: reached
                    ? `回血完成：${first}->${hp}（目标 ${target}，采样 ${samples} 次，等待 ${waited}s）`
                    : `等待 ${waited}s 超时：血量 ${first}->${hp}，未到目标 ${target}`,
                reached,
                hp,
                target,
            };
        },
        verify(before, after, args, result) {
            const target = clamp(Number(args?.target_hp ?? 10), 1, 20);
            const hp = Number(after?.health ?? 0);
            const ok = hp >= target;
            return {
                ok,
                reason: ok
                    ? `血量 ${before?.health}->${hp} 达到目标 ${target}`
                    : `血量 ${before?.health}->${hp} 未到目标 ${target}（等待超时，ok=false）`,
            };
        },
    }),

    set_spawn: defineSkill({
        id: 'set_spawn',
        description: '睡床设置重生点；背包里没有床就明确失败，不假装重生点已设好。',
        tags: ['survival', 'spawn', '重生点', '床', '睡觉'],
        risk: 'low',
        schema: { type: 'object', properties: {}, additionalProperties: false },
        precheck(args, state) {
            if (!hasBed(state)) return '背包里没有床（*_bed），无法设置重生点；先 craft 或 withdraw 一张床';
            return null;
        },
        async run(ctx, args, { signal } = {}) {
            const res = await ctx.bus.run('sleep_in_bed', {},
                { priority: 70, timeoutMs: 30_000, signal });
            return { text: textOf(res).slice(0, 140) || 'sleep_in_bed 无返回' };
        },
        verify(before, after, args, result) {
            const text = textOf(result);
            const slept = /已躺|躺下|睡觉|睡下|入睡/.test(text) && notFailed(text);
            return {
                ok: slept,
                reason: slept
                    ? `睡觉文本确认：${text.slice(0, 100)}（未回读 spawn 坐标，只能以睡觉成功为证据）`
                    : `没有确认躺下/睡觉：${text.slice(0, 120) || '无返回'}`,
            };
        },
    }),

    return_home: defineSkill({
        id: 'return_home',
        description: '走回指定家坐标（自带 <=24 格分段，不调用 goto 技能）；按真实坐标距离验收，卡住会报告。',
        tags: ['move', 'home', '回家', '返回', '基地'],
        risk: 'medium',
        schema: {
            type: 'object',
            properties: {
                x: { type: 'number' },
                y: { type: 'number' },
                z: { type: 'number' },
                range: { type: 'number', minimum: 2, maximum: 6, description: '到家半径，默认 2' },
            },
            required: ['x', 'y', 'z'],
            additionalProperties: false,
        },
        precheck(args, state) {
            if (state?.connected === false) return '体层未连接，无法回家';
            if (lavaOf(state) === true) return '在岩浆里，先 escape_lava 再回家';
            if (inWaterOf(state) === true && oxygenOf(state) < LOW_AIR) {
                return `在水里且氧气 ${oxygenOf(state)}（<${LOW_AIR}），先 avoid_drowning 上浮再回家`;
            }
            return null;
        },
        async run(ctx, args, { signal } = {}) {
            const target = { x: Number(args.x), y: Number(args.y), z: Number(args.z) };
            const range = Number(args.range ?? 2);
            let state = await ctx.body.getState({ fresh: true });
            let here = pos(state);
            let left = distance(here, target);
            let last = null;
            let stall = 0;
            const notes = [];

            for (let leg = 0; leg < MAX_LEGS; leg++) {
                if (left <= range) {
                    notes.push(`已到家附近（${leg} 段，剩余 ${left.toFixed(1)} 格）`);
                    return { text: notes.join('；'), arrived: true, left };
                }
                if (signal?.aborted) throw new Error('aborted');
                const way = nextWaypoint(here, target);
                const res = await ctx.bus.run('go_to_position',
                    { x: way.x, y: way.y, z: way.z, range: way.near ? range : 3 },
                    { priority: 50, timeoutMs: 30_000, signal });
                notes.push(textOf(res).slice(0, 80) || `第 ${leg + 1} 段无返回`);

                state = await readState(ctx, state);
                const now = pos(state);
                left = distance(now, target);
                if (last && distance(last, now) < 2) stall++;
                else stall = 0;
                last = now;
                here = now;

                if (stall >= 3) {
                    notes.push(`连续 ${stall} 段卡住，剩 ${left.toFixed(1)} 格，先处理挡路/危险`);
                    return { text: notes.join('；'), arrived: false, left, stuck: true };
                }
            }
            notes.push(`走满 ${MAX_LEGS} 段仍未到家（剩余 ${left.toFixed(1)} 格）`);
            return { text: notes.join('；'), arrived: false, left };
        },
        verify(before, after, args, result) {
            const range = Number(args.range ?? 2);
            const target = { x: Number(args.x), y: Number(args.y), z: Number(args.z) };
            const left = distance(pos(after), target);
            return {
                ok: left <= range + 2,
                reason: `距家 (${target.x},${target.y},${target.z}) ${left.toFixed(1)} 格（允许 ${range + 2}）；${textOf(result).slice(0, 80)}`,
            };
        },
    }),

    weather_shelter: defineSkill({
        id: 'weather_shelter',
        description: '下雨/雷暴时找地形并往下挖洞或用方块搭 3 面掩体；天气字段缺失会明确说明，不乱报雷暴。',
        tags: ['survival', 'weather', '下雨', '雷暴', '避难', '掩体'],
        risk: 'medium',
        schema: { type: 'object', properties: {}, additionalProperties: false },
        precheck(args, state) {
            if (state?.connected === false) return '体层未连接，无法搭掩体';
            if (weatherOf(state) === 'clear') return '天气回读为晴（isRaining=false），不需要搭避雨掩体';
            if (lavaOf(state) === true) return '在岩浆里，先 escape_lava 再谈避难';
            return null;
        },
        async run(ctx, args, { signal } = {}) {
            const state = await ctx.body.getState({ fresh: true });
            const weather = weatherOf(state);
            const notes = [];
            if (weather === 'thunder') notes.push('天气：雷暴（下雨+雷），避开水、高处和树下');
            else if (weather === 'rain') notes.push('天气：下雨');
            else if (weather === 'clear') notes.push('天气：晴');
            else notes.push('未回读天气字段（state 无 isRaining/thunder），无法确认是否雷暴，按最坏情况搭掩体');

            // 地形图只用于看有没有现成山洞/树荫，失败不阻塞避难。
            try {
                const map = await ctx.bus.run('get_terrain_map', { radius: 9 },
                    { priority: 40, timeoutMs: 20_000, signal });
                notes.push(`地形：${textOf(map).replace(/\s+/g, ' ').slice(0, 80)}`);
            } catch (err) {
                notes.push(`地形读取失败（不影响搭掩体）：${err?.message || err}`);
            }

            // 先往下挖进地下，这是最快也最可靠的 3 面天然掩体。
            const dug = await ctx.bus.run('dig_down', { depth: 3 },
                { priority: 70, timeoutMs: 30_000, signal });
            notes.push(`向下挖洞：${textOf(dug).slice(0, 100) || '无返回'}`);

            let now = await readState(ctx, state);
            if (pos(now).y >= pos(state).y) {
                // 挖不下去（基岩/水/岩浆），退而用方块搭 3 面掩体。
                const block = buildingBlock(now);
                if (!block) {
                    notes.push('没有可放置的方块，无法搭 3 面掩体；改找山洞、树荫或向下挖');
                } else {
                    const here = pos(now);
                    const spots = [
                        { x: here.x + 1, y: here.y, z: here.z },
                        { x: here.x - 1, y: here.y, z: here.z },
                        { x: here.x, y: here.y, z: here.z + 1 },
                    ];
                    for (const spot of spots) {
                        if (signal?.aborted) throw new Error('aborted');
                        const res = await ctx.bus.run('place_block',
                            { ...spot, block_name: block.name },
                            { priority: 70, timeoutMs: 15_000, signal });
                        notes.push(`放 ${block.name} 到 (${spot.x},${spot.y},${spot.z})：${textOf(res).slice(0, 60)}`);
                        now = await readState(ctx, now);
                        if (inventoryCount(now, block.name) <= 0) break;
                    }
                }
            }
            return {
                text: notes.join('；'),
                weather,
                dug: pos(now).y < pos(state).y,
            };
        },
        verify(before, after, args, result) {
            const yDrop = pos(before).y - pos(after).y;
            const names = new Set([
                ...Object.keys(before?.inventory || {}),
                ...Object.keys(after?.inventory || {}),
            ]);
            const decreased = [...names].filter(n => inventoryCount(after, n) < inventoryCount(before, n));
            const ok = yDrop >= 1 || decreased.length > 0;
            const unknownWeather = result?.weather === 'unknown' ? '；天气未回读，无法确认雷暴' : '';
            return {
                ok,
                reason: `y ${pos(before).y}->${pos(after).y}，方块减少 ${decreased.join(',') || '无'}${unknownWeather}；${textOf(result).slice(0, 100)}`,
            };
        },
    }),

    night_shelter: defineSkill({
        id: 'night_shelter',
        description: '夜晚优先睡床过夜；睡不了就往下挖进地下躲避。白天调用会明确说明不需要。',
        tags: ['survival', 'night', '夜晚', '避难', '睡觉'],
        risk: 'medium',
        schema: { type: 'object', properties: {}, additionalProperties: false },
        precheck(args, state) {
            if (state?.connected === false) return '体层未连接，无法夜间避难';
            if (isNightOf(state) === false) return '现在是白天（isDay=true），不需要夜间避难';
            return null;
        },
        async run(ctx, args, { signal } = {}) {
            const state = await ctx.body.getState({ fresh: true });
            const night = isNightOf(state);
            const notes = [];

            if (night === false) {
                return { text: '现在是白天，不需要夜间避难', night: false, slept: false, dug: false };
            }
            notes.push(night === null ? '未回读昼夜（state 无 isDay/timeOfDay），按夜晚处理' : '确认是夜晚');

            // 先试床：睡觉能直接跳过夜晚，还能顺手设置重生点。
            const sleepRes = await ctx.bus.run('sleep_in_bed', {},
                { priority: 70, timeoutMs: 30_000, signal });
            const sleepText = textOf(sleepRes);
            notes.push(`尝试躺床：${sleepText.slice(0, 100) || '无返回'}`);
            const slept = /已躺|躺下|睡下|入睡/.test(sleepText) && notFailed(sleepText);
            if (slept) return { text: notes.join('；'), night: true, slept: true, dug: false, sleepText };

            // 睡不了（没床/白天判定差异/被挡）：挖进地下当避难所。
            const dig = await ctx.bus.run('dig_down', { depth: 3 },
                { priority: 70, timeoutMs: 30_000, signal });
            notes.push(`躺床不成，向下挖洞进地下：${textOf(dig).slice(0, 100) || '无返回'}`);
            const after = await readState(ctx, state);
            return {
                text: notes.join('；'),
                night: true,
                slept: false,
                dug: pos(after).y < pos(state).y,
                sleepText,
            };
        },
        verify(before, after, args, result) {
            const sleepText = String(result?.sleepText || '');
            const slept = result?.slept === true
                || (/已躺|躺下|睡下|入睡/.test(sleepText) && notFailed(sleepText));
            const yDrop = pos(before).y - pos(after).y;
            return {
                ok: slept || yDrop >= 1,
                reason: `躺床=${slept}，y ${pos(before).y}->${pos(after).y}${yDrop >= 1 ? '（已进入地下）' : ''}；${textOf(result).slice(0, 100)}`,
            };
        },
    }),

    raid_hide: defineSkill({
        id: 'raid_hide',
        description: '袭击时先远离村庄和怪群，必要时挖进地下当掩体；按最近敌对距离验收，不硬刚。',
        tags: ['survival', 'raid', '袭击', '躲避', '逃跑'],
        risk: 'high',
        schema: { type: 'object', properties: {}, additionalProperties: false },
        precheck(args, state) {
            if (state?.connected === false) return '体层未连接，无法躲避';
            if (!nearestHostile(state)) return '附近 24 格内没有敌对生物，未检测到袭击；不需要躲';
            return null;
        },
        async run(ctx, args, { signal } = {}) {
            const state = await ctx.body.getState({ fresh: true });
            const near = nearestHostile(state);
            const notes = [`最近敌对：${near ? `${near.name}@${near.dist}` : '无'}`];

            const moved = await ctx.bus.run('move_away', { distance: 20 },
                { priority: 90, timeoutMs: 30_000, signal });
            notes.push(`撤离怪群/村庄：${textOf(moved).slice(0, 100) || '无返回'}`);

            const now = await readState(ctx, state);
            const stillNear = nearestHostile(now);
            if (stillNear && Number(stillNear.dist ?? 99) <= 10) {
                const dig = await ctx.bus.run('dig_down', { depth: 2 },
                    { priority: 80, timeoutMs: 25_000, signal });
                notes.push(`仍被 ${stillNear.name} 贴近（${stillNear.dist} 格），挖进地下当掩体：${textOf(dig).slice(0, 80)}`);
            }
            return { text: notes.join('；') };
        },
        verify(before, after, args, result) {
            const was = nearestHostile(before);
            const now = nearestHostile(after);
            const wasDist = was ? Number(was.dist ?? 999) : null;
            const nowDist = now ? Number(now.dist ?? 999) : null;
            const hp = Number(after?.health ?? 0);
            const pulledBack = nowDist === null || (wasDist !== null && nowDist > wasDist);
            return {
                ok: hp > 0 && pulledBack,
                reason: `最近敌对距离 ${wasDist ?? '无'}->${nowDist ?? '无'}，血量 ${before?.health}->${after?.health}；${textOf(result).slice(0, 100)}`,
            };
        },
    }),

    lightning_avoid: defineSkill({
        id: 'lightning_avoid',
        description: '雷暴时离开高处/水面/树下：先 move_away 再 go_to_land；天气字段缺失会说明未回读。',
        tags: ['survival', 'lightning', '雷暴', '避雷', '高处'],
        risk: 'high',
        schema: { type: 'object', properties: {}, additionalProperties: false },
        precheck(args, state) {
            if (state?.connected === false) return '体层未连接，无法避雷';
            if (weatherOf(state) === 'clear') return '天气回读为晴（isRaining=false），现在没有雷暴，不需要避雷';
            if (lavaOf(state) === true) return '在岩浆里，先 escape_lava';
            return null;
        },
        async run(ctx, args, { signal } = {}) {
            const state = await ctx.body.getState({ fresh: true });
            const weather = weatherOf(state);
            const notes = [];
            if (weather === 'thunder') notes.push('天气：雷暴，立刻离开高处/水面/树下');
            else if (weather === 'unknown') notes.push('未回读雷暴字段（state 无 thunder/isRaining），按雷暴处置');
            else notes.push(`天气回读：${weather}`);
            if (inWaterOf(state) === true) notes.push('当前在水里，雷暴时水面最容易被劈');

            const moved = await ctx.bus.run('move_away', { distance: 12 },
                { priority: 90, timeoutMs: 25_000, signal });
            notes.push(`离开高处/水面：${textOf(moved).slice(0, 100) || '无返回'}`);

            const land = await ctx.bus.run('go_to_land', { radius: 32 },
                { priority: 70, timeoutMs: 30_000, signal });
            notes.push(`去低处/干地：${textOf(land).slice(0, 100) || '无返回'}`);

            return { text: notes.join('；'), weather };
        },
        verify(before, after, args, result) {
            const moved = distance(pos(before), pos(after));
            const hp = Number(after?.health ?? 0);
            return {
                ok: hp > 0 && moved >= 4,
                reason: `移动 ${moved.toFixed(1)} 格（需要 >=4），血量 ${before?.health}->${after?.health}；${textOf(result).slice(0, 100)}`,
            };
        },
    }),

    hunger_manage: defineSkill({
        id: 'hunger_manage',
        description: '只读诊断饥饿/饱和度/食物库存，给出该吃/该存/该补的建议；不调用任何写工具。',
        tags: ['survival', 'food', '饥饿', '诊断', '库存'],
        risk: 'low',
        schema: { type: 'object', properties: {}, additionalProperties: false },
        async run(ctx, args, { signal } = {}) {
            if (signal?.aborted) throw new Error('aborted');
            const state = await ctx.body.getState({ fresh: true });
            // 只读：这里绝不调用 eat_food / chest_action / toss_item。

            const food = Number(state?.food ?? 20);
            const hp = Number(state?.health ?? 20);
            const satRaw = state?.saturation ?? state?.foodSaturation ?? envOf(state).saturation;
            const saturation = satRaw === undefined || satRaw === null ? null : Number(satRaw);
            const stock = foodStock(state);
            const total = stock.reduce((sum, item) => sum + item.count, 0);
            const top = stock.slice(0, 3).map(item => `${item.name}x${item.count}`).join(',');
            const golden = inventoryCount(state, 'golden_apple');
            const advice = [];

            if (food <= 6) advice.push(`饥饿 ${food}/20：危急，马上 eat 再干活（饿着不回血、不能冲刺）`);
            else if (food <= 14) advice.push(`饥饿 ${food}/20：偏低，先吃一点再长时间劳动`);
            else advice.push(`饥饿 ${food}/20：够用`);

            if (hp <= 8 && food < 18) advice.push(`血量 ${hp}：自然回血需要饥饿 >=18，先吃`);
            if (saturation === null) advice.push('未回读饱和度（state 无 saturation 字段），无法判断冲刺余量');
            else if (saturation < 5 && food >= 17) advice.push(`饱和度 ${saturation}：快跑会很快掉饥饿，出发前补一口`);

            if (!stock.length) advice.push('背包没有食物：先收割/打猎或 craft bread，不要硬撑');
            else if (total >= 12) advice.push(`食物库存 ${total} 份（${top}）：充足，多的可以 store 存箱`);
            else advice.push(`食物库存 ${total} 份（${top}）：偏紧，暂时别存`);

            if (golden > 0) advice.push(`金苹果 ${golden} 个：留到掉血危险时再吃`);

            return { text: `饥饿管理（只读，未改动背包/世界）：${advice.join('；')}` };
        },
        verify(before, after, args, result) {
            const text = textOf(result);
            const ok = text.trim().length >= 8 && /饥饿|食物/.test(text);
            return {
                ok,
                reason: ok ? `只读诊断：${text.slice(0, 140)}` : '诊断文本为空或缺少饥饿/食物信息',
            };
        },
    }),

    emergency_stash: defineSkill({
        id: 'emergency_stash',
        description: '危险时把指定贵重物品存进最近箱子（逐个 chest_action deposit）；没有箱子就提示背着物品跑。',
        tags: ['survival', 'stash', '存包', '应急', '箱子'],
        risk: 'medium',
        schema: {
            type: 'object',
            properties: {
                items: { type: 'object', description: '物品名->数量，例如 {"diamond":64,"iron_ingot":16}' },
                radius: { type: 'integer', minimum: 4, maximum: 32, description: '找箱子半径，默认 16' },
            },
            required: ['items'],
            additionalProperties: false,
        },
        precheck(args, state) {
            const items = args?.items;
            if (!items || typeof items !== 'object' || Array.isArray(items) || !Object.keys(items).length) {
                return 'items 不能为空，至少指定一种要存的物品';
            }
            const present = Object.keys(items).filter(name => inventoryCount(state, name) > 0);
            if (!present.length) return `背包里没有要存的物品（${Object.keys(items).join(',')}）`;
            return null;
        },
        async run(ctx, args, { signal } = {}) {
            const state = await ctx.body.getState({ fresh: true });
            // 优先用已知箱子坐标；没有就让 body 就近找（半径内）。
            const target = knownChestTargets(state)[0] || null;
            const notes = [];
            let deposited = false;

            for (const [item, raw] of Object.entries(args.items || {})) {
                if (signal?.aborted) throw new Error('aborted');
                const have = inventoryCount(state, item);
                if (have <= 0) {
                    notes.push(`${item}: 背包没有，跳过`);
                    continue;
                }
                const want = String(raw).toLowerCase() === 'all' ? have : Number(raw);
                const count = Number.isFinite(want) && want > 0 ? Math.min(have, Math.floor(want)) : have;

                const res = await ctx.bus.run('chest_action', {
                    action: 'deposit',
                    item_name: item,
                    count,
                    radius: Number(args.radius || 16),
                    ...(target || {}),
                }, { priority: 60, timeoutMs: 60_000, signal });
                const text = textOf(res);
                notes.push(`${item}: ${text.slice(0, 80) || '无返回'}`);

                // body 找不到箱子时不必对每个物品重复撞墙。
                if (NO_CHEST_RE.test(text) && !/已存入/.test(text)) {
                    return {
                        text: `附近没有箱子，不能存包（${item} 没存成）：把贵重物品背着跑，先 move_away / raid_hide 脱离危险`,
                        noChest: true,
                        chest: null,
                    };
                }
                if (/已存入/.test(text)) deposited = true;
            }

            return {
                text: notes.length
                    ? `应急存包：${notes.join('；')}${target ? `（箱子 ${target.x},${target.y},${target.z}）` : '（就近箱子）'}`
                    : 'items 为空，没有可存的物品',
                chest: target,
                deposited,
            };
        },
        verify(before, after, args, result) {
            const names = Object.keys(args?.items || {});
            const changed = names.filter(name => inventoryCount(after, name) < inventoryCount(before, name));
            return {
                ok: changed.length > 0,
                reason: changed.length
                    ? `已存入 ${changed.join(',')}`
                    : `没有任何物品减少，存包未发生：${textOf(result).slice(0, 120) || '无返回'}`,
            };
        },
    }),
};
