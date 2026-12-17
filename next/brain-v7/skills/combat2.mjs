// 远程与防御技能。
//
// combat.mjs 已经覆盖近战 attack/defend/fight_or_flee；这一组补齐原版的
// 远程武器、盾牌、走位风筝、苦力怕/末影人规避、袭击防守、宠物协战和
// Boss 准备。远程与盾牌依赖体层的热加载插件 shoot（体层没有 use_item），
// 其余动作仍然只调用既有 body 工具，并坚持看世界状态验收。

import {
    defineSkill, hostiles, notFailed, textOf,
} from './_core.mjs';

const THREAT_RANGE = 16;
const CREEPER_RANGE = 10;     // 8 格是危险线，10 格内提前拉开
const CREEPER_SAFE = 10;
const ENDERMAN_SAFE = 8;
const KITE_LOOPS = 6;

const ARROW_RE = /^(arrow|spectral_arrow|tipped_arrow)$/;
const MELEE_RE = /^(wooden|stone|iron|golden|diamond|netherite)_(sword|axe)$|^mace$|^trident$/;
const FOOD_RE = /(bread|cooked_|beef|porkchop|mutton|chicken|cod|salmon|apple|carrot|potato|beetroot|melon_slice|sweet_berries|glow_berries|dried_kelp|golden_apple)/;
const BLOCK_RE = /(dirt|grass_block|stone|cobblestone|deepslate|planks|_log|glass|sand|gravel|netherrack|obsidian|wool|terracotta|tuff|calcite|end_stone)/;

const PLUGIN_MISSING_RE = /未找到热加载插件|没有这个插件|插件.*不存在/;
const PLUGIN_FAIL_RE = /未找到热加载插件|没有这个插件|插件.*不存在|失败|异常|报错|不支持|无法|超时/;

const hpOf = (state) => Number(state?.health ?? 20);
const foodOf = (state) => Number(state?.food ?? 20);
const distOf = (entity) => Number(entity?.dist ?? 999);

function clampInt(value, min, max, fallback) {
    const n = Math.round(Number(value));
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, n));
}

function baseName(name) {
    return String(name || '').toLowerCase().replace(/^minecraft:/, '');
}

function normEntity(name) {
    return baseName(name).replace(/\s+/g, '_');
}

/** 背包里所有匹配的堆叠数量之和（state.inventory 是 name->count）。 */
function totalMatching(state, re) {
    let total = 0;
    for (const [name, count] of Object.entries(state?.inventory || {})) {
        if (re.test(baseName(name))) total += Math.max(0, Number(count) || 0);
    }
    return total;
}

function hasItem(state, name) {
    return totalMatching(state, new RegExp(`^${baseName(name)}$`)) > 0;
}

function arrowCount(state) {
    return totalMatching(state, ARROW_RE);
}

function foodItemCount(state) {
    return totalMatching(state, FOOD_RE);
}

function blockCount(state) {
    return totalMatching(state, BLOCK_RE);
}

function hasShield(state) {
    return hasItem(state, 'shield');
}

function hasMace(state) {
    return hasItem(state, 'mace');
}

function hasTrident(state) {
    return hasItem(state, 'trident');
}

function pickRangedWeapon(state, preferred) {
    const pref = String(preferred || '').toLowerCase();
    if (pref === 'bow') return hasItem(state, 'bow') ? 'bow' : null;
    if (pref === 'crossbow') return hasItem(state, 'crossbow') ? 'crossbow' : null;
    if (hasItem(state, 'bow')) return 'bow';
    if (hasItem(state, 'crossbow')) return 'crossbow';
    return null;
}

function entitiesOfType(state, name) {
    const wanted = normEntity(name);
    if (!wanted) return [];
    return (state?.nearbyEntities || [])
        .filter(e => normEntity(e?.name) === wanted)
        .sort((a, b) => distOf(a) - distOf(b));
}

function nearestOfType(state, name) {
    return entitiesOfType(state, name)[0] || null;
}

function nearestCreeper(state) {
    return nearestOfType(state, 'creeper');
}

function hostilesWithin(state, range = THREAT_RANGE) {
    return (hostiles(state) || []).filter(e => distOf(e) <= range);
}

function nearestHostileWithin(state, range = THREAT_RANGE) {
    return hostilesWithin(state, range).sort((a, b) => distOf(a) - distOf(b))[0] || null;
}

/** 读 toolDurability 里的 `name:87%`，没有则返回 null。 */
function durabilityOf(state, name) {
    for (const row of state?.toolDurability || []) {
        const [item, pct] = String(row).split(':');
        if (baseName(item) === baseName(name)) return Number(String(pct).replace('%', ''));
    }
    return null;
}

function pluginMissing(text) {
    return PLUGIN_MISSING_RE.test(String(text || ''));
}

function pluginBroken(text) {
    return PLUGIN_FAIL_RE.test(String(text || ''));
}

function rangedProblem(state, args) {
    const pref = String(args?.weapon || '');
    if (pref && pref !== 'bow' && pref !== 'crossbow') return 'weapon 只能是 bow 或 crossbow';
    const weapon = pickRangedWeapon(state, pref);
    if (!weapon) {
        return pref ? `背包里没有 ${pref}，无法远程攻击` : '背包里没有弓或弩，先合成弓/弩再远程攻击';
    }
    if (arrowCount(state) <= 0) return `背包里没有箭（${weapon} 需要箭），先补充箭再远程攻击`;
    return null;
}

function attackVerdict(before, after, type, result) {
    const was = entitiesOfType(before, type).length;
    const now = entitiesOfType(after, type).length;
    const hp = hpOf(after);
    const text = textOf(result);
    const engaged = /正在攻击|已迎战/.test(text) && notFailed(text) && hp > 0;
    return {
        ok: hp > 0 && (now < was || engaged),
        reason: `${type || '目标'} 附近数量 ${was}->${now}，血量 ${before?.health}->${after?.health}`,
    };
}

async function useShootPlugin(ctx, params, { signal, timeoutMs = 120_000, priority = 60 } = {}) {
    const res = await ctx.bus.run('use_plugin', { plugin_name: 'shoot', params },
        { priority, timeoutMs, signal });
    return textOf(res);
}

export const combat2Skills = {
    ranged_attack: defineSkill({
        id: 'ranged_attack',
        description: '用弓/弩远程攻击指定生物；需要弓或弩和箭，通过热加载插件 shoot 蓄力射击。',
        tags: ['combat', 'ranged', 'bow', 'crossbow', '远程', '射箭', '弓', '弩'],
        risk: 'high',
        schema: {
            type: 'object',
            properties: {
                entity_type: { type: 'string', description: '目标生物名，例如 zombie / skeleton' },
                weapon: { type: 'string', enum: ['bow', 'crossbow'], description: '首选武器，省略则用背包里现成的' },
                count: { type: 'integer', minimum: 1, maximum: 10, description: '射击次数，默认 1' },
            },
            required: ['entity_type'],
            additionalProperties: false,
        },
        precheck(args, state) {
            return rangedProblem(state, args);
        },
        async run(ctx, args, { signal } = {}) {
            const state = await ctx.body.getState({ fresh: true });
            const problem = rangedProblem(state, args);
            if (problem) return { text: `不开火：${problem}`, refused: true };

            const type = String(args.entity_type || '');
            const weapon = pickRangedWeapon(state, args.weapon);
            const count = clampInt(args.count, 1, 10, 1);
            const text = await useShootPlugin(ctx, { action: 'shoot', target: type, weapon, count }, { signal });
            return { text: `远程攻击 ${type}（${weapon} x${count}）：${text}`, weapon, count };
        },
        verify(before, after, args, result) {
            const type = String(args?.entity_type || '');
            const text = textOf(result);
            const was = entitiesOfType(before, type).length;
            const now = entitiesOfType(after, type).length;
            const hp = hpOf(after);
            const hit = /命中|射中|射杀|击杀/.test(text);
            const ok = hp > 0 && !pluginMissing(text) && !pluginBroken(text) && (now < was || (hit && notFailed(text)));
            return {
                ok,
                reason: `${type || '目标'} 数量 ${was}->${now}，血量 ${before?.health}->${after?.health}${pluginMissing(text) ? '；热加载插件 shoot 不存在' : ''}`,
            };
        },
    }),

    shield_block: defineSkill({
        id: 'shield_block',
        description: '副手举盾格挡一段时间；需要盾牌，通过热加载插件 shoot 的 shield 动作持续举盾。',
        tags: ['combat', 'shield', 'block', '盾牌', '格挡', '防御'],
        risk: 'medium',
        schema: {
            type: 'object',
            properties: {
                duration_ms: { type: 'integer', minimum: 500, maximum: 5000, description: '格挡时长（毫秒），默认 2000' },
            },
            additionalProperties: false,
        },
        precheck(args, state) {
            if (!hasShield(state)) return '背包里没有盾牌，先合成盾牌再格挡';
            return null;
        },
        async run(ctx, args, { signal } = {}) {
            const state = await ctx.body.getState({ fresh: true });
            if (!hasShield(state)) return { text: '不开盾：背包里没有盾牌，先合成盾牌', refused: true };
            const duration = clampInt(args?.duration_ms, 500, 5000, 2000);
            const text = await useShootPlugin(ctx, { action: 'shield', duration_ms: duration },
                { signal, timeoutMs: 30_000 });
            return { text: `举盾格挡 ${duration}ms：${text}`, duration_ms: duration };
        },
        verify(before, after, args, result) {
            const text = textOf(result);
            const hpBefore = hpOf(before);
            const hpAfter = hpOf(after);
            const blocked = /格挡/.test(text);
            const ok = blocked && notFailed(text) && !pluginMissing(text) && hpAfter > 0 && hpAfter >= hpBefore;
            return {
                ok,
                reason: `格挡文本 ${blocked ? '有' : '无'}，血量 ${hpBefore}->${hpAfter}${blocked && hpAfter < hpBefore ? '（格挡期间仍掉血）' : ''}`,
            };
        },
    }),

    trident_throw: defineSkill({
        id: 'trident_throw',
        description: '投掷三叉戟攻击目标；需要三叉戟，通过热加载插件 shoot 的 trident 动作蓄力投出。',
        tags: ['combat', 'trident', '三叉戟', '投掷', '远程'],
        risk: 'high',
        schema: {
            type: 'object',
            properties: {
                entity_type: { type: 'string', description: '目标生物名，例如 drowned / zombie' },
            },
            required: ['entity_type'],
            additionalProperties: false,
        },
        precheck(args, state) {
            if (!hasTrident(state)) return '背包里没有三叉戟，无法投掷';
            return null;
        },
        async run(ctx, args, { signal } = {}) {
            const state = await ctx.body.getState({ fresh: true });
            if (!hasTrident(state)) return { text: '不投掷：背包里没有三叉戟', refused: true };
            const type = String(args.entity_type || '');
            const text = await useShootPlugin(ctx, { action: 'trident', target: type },
                { signal, timeoutMs: 30_000 });
            return { text: `向 ${type} 投掷三叉戟：${text}` };
        },
        verify(before, after, args, result) {
            const type = String(args?.entity_type || '');
            const text = textOf(result);
            const was = entitiesOfType(before, type).length;
            const now = entitiesOfType(after, type).length;
            const durBefore = durabilityOf(before, 'trident');
            const durAfter = durabilityOf(after, 'trident');
            const used = durBefore !== null && durAfter !== null && durAfter < durBefore;
            const hit = /命中|射中|射杀|击杀/.test(text) && notFailed(text);
            const hp = hpOf(after);
            const ok = hp > 0 && !pluginMissing(text) && !pluginBroken(text) && (now < was || hit || used);
            return {
                ok,
                reason: `${type || '目标'} 数量 ${was}->${now}，三叉戟耐久 ${durBefore ?? '无'}->${durAfter ?? '无'}，血量 ${before?.health}->${after?.health}`,
            };
        },
    }),

    mace_smash: defineSkill({
        id: 'mace_smash',
        description: '重锤落地重击：体层没有跳跃原语，直接按近战 attack_entity 结算并标注落地重击。',
        tags: ['combat', 'mace', '重锤', '落地重击', '近战'],
        risk: 'high',
        schema: {
            type: 'object',
            properties: {
                entity_type: { type: 'string', description: '目标生物名，例如 zombie / skeleton' },
            },
            required: ['entity_type'],
            additionalProperties: false,
        },
        precheck(args, state) {
            if (!hasMace(state)) return '背包里没有重锤（mace），无法落地重击';
            return null;
        },
        async run(ctx, args, { signal } = {}) {
            const state = await ctx.body.getState({ fresh: true });
            if (!hasMace(state)) return { text: '不重击：背包里没有重锤（mace）', refused: true };
            const type = String(args.entity_type || '');
            const res = await ctx.bus.run('attack_entity', { entity_type: type },
                { priority: 60, timeoutMs: 30_000, signal });
            return { text: `落地重击 ${type}（体层无跳跃工具，按近战落地结算）：${textOf(res).slice(0, 120)}` };
        },
        verify(before, after, args, result) {
            return attackVerdict(before, after, String(args?.entity_type || ''), result);
        },
    }),

    crit_attack: defineSkill({
        id: 'crit_attack',
        description: '暴击攻击：MC 暴击需要下落攻击，体层没有跳跃工具，按普通攻击结算并在原因里注明。',
        tags: ['combat', 'crit', '暴击', '跳劈', '近战'],
        risk: 'high',
        schema: {
            type: 'object',
            properties: {
                entity_type: { type: 'string', description: '目标生物名，例如 zombie / skeleton' },
            },
            required: ['entity_type'],
            additionalProperties: false,
        },
        async run(ctx, args, { signal } = {}) {
            const type = String(args.entity_type || '');
            const res = await ctx.bus.run('attack_entity', { entity_type: type },
                { priority: 60, timeoutMs: 30_000, signal });
            return { text: `暴击 ${type}（体层无跳跃，按普通攻击结算）：${textOf(res).slice(0, 120)}` };
        },
        verify(before, after, args, result) {
            return attackVerdict(before, after, String(args?.entity_type || ''), result);
        },
    }),

    kite: defineSkill({
        id: 'kite',
        description: '走位风筝：目标比设定距离远就追击攻击，贴太近就 move_away 拉开，最多循环 6 次。',
        tags: ['combat', 'kite', '风筝', '走位', '拉扯'],
        risk: 'medium',
        schema: {
            type: 'object',
            properties: {
                entity_type: { type: 'string', description: '要风筝的生物名，例如 zombie / skeleton' },
                distance: { type: 'integer', minimum: 6, maximum: 16, description: '想保持的距离（格），默认 8' },
            },
            required: ['entity_type'],
            additionalProperties: false,
        },
        async run(ctx, args, { signal } = {}) {
            const type = String(args.entity_type || '');
            const desired = clampInt(args.distance, 6, 16, 8);
            const notes = [];
            let state = await ctx.body.getState({ fresh: true });

            for (let i = 0; i < KITE_LOOPS; i += 1) {
                const target = nearestOfType(state, type);
                if (!target) {
                    notes.push(i === 0 ? `附近没有 ${type}` : `${type} 已不在附近`);
                    break;
                }
                const d = distOf(target);
                if (d > desired) {
                    const res = await ctx.bus.run('attack_entity', { entity_type: type },
                        { priority: 60, timeoutMs: 30_000, signal });
                    notes.push(`距离 ${d} 格（>${desired}）→ 攻击：${textOf(res).slice(0, 60)}`);
                } else if (d < desired) {
                    const res = await ctx.bus.run('move_away', { distance: desired },
                        { priority: 70, timeoutMs: 25_000, signal });
                    notes.push(`距离 ${d} 格（<${desired}）→ 拉开：${textOf(res).slice(0, 60)}`);
                } else {
                    notes.push(`距离 ${d} 格正好保持，结束走位`);
                    break;
                }
                if (hpOf(state) <= 0) {
                    notes.push('血量归零，停止走位');
                    break;
                }
                state = await ctx.body.getState({ fresh: true });
            }
            return { text: notes.join('；') || `没有可风筝的 ${type}`, desired, type };
        },
        verify(before, after, args, result) {
            const type = String(args?.entity_type || '');
            const target = nearestOfType(after, type);
            const finalDist = target ? distOf(target) : null;
            const hp = hpOf(after);
            const ok = hp > 0 && (finalDist === null || finalDist >= 4);
            return {
                ok,
                reason: `风筝后 ${type || '目标'} 距离 ${finalDist ?? '已消失'}，血量 ${before?.health}->${after?.health}`,
            };
        },
    }),

    creeper_avoid: defineSkill({
        id: 'creeper_avoid',
        description: '发现 10 格内的苦力怕就 move_away 拉开到安全距离，避免被贴身爆炸。',
        tags: ['combat', 'creeper', 'avoid', '苦力怕', '规避', '爆炸'],
        risk: 'medium',
        schema: { type: 'object', properties: {}, additionalProperties: false },
        async run(ctx, args, { signal } = {}) {
            let state = await ctx.body.getState({ fresh: true });
            const notes = [];
            for (let i = 0; i < 2; i += 1) {
                const creeper = nearestCreeper(state);
                if (!creeper) {
                    notes.push(i === 0 ? '附近没有苦力怕，无需规避' : '苦力怕已离开视野');
                    break;
                }
                const d = distOf(creeper);
                if (d > CREEPER_RANGE) {
                    notes.push(i === 0
                        ? `最近苦力怕在 ${d} 格（>${CREEPER_RANGE}），无需移动`
                        : `已拉开到 ${d} 格`);
                    break;
                }
                const res = await ctx.bus.run('move_away', { distance: 12 },
                    { priority: 80, timeoutMs: 25_000, signal });
                notes.push(`苦力怕 ${d} 格 → 拉开：${textOf(res).slice(0, 60)}`);
                state = await ctx.body.getState({ fresh: true });
            }
            return { text: notes.join('；') };
        },
        verify(before, after, args, result) {
            const was = nearestCreeper(before);
            const now = nearestCreeper(after);
            const hpAfter = hpOf(after);
            if (!was) return { ok: hpAfter > 0, reason: `行动前附近没有苦力怕，血量 ${after?.health}` };
            if (!now) return { ok: hpAfter > 0, reason: `苦力怕已消失，血量 ${before?.health}->${after?.health}` };
            const dBefore = distOf(was);
            const dAfter = distOf(now);
            const ok = hpAfter > 0 && (dAfter > dBefore || dAfter >= CREEPER_SAFE);
            return {
                ok,
                reason: `最近苦力怕距离 ${dBefore}->${dAfter}，血量 ${before?.health}->${after?.health}`,
            };
        },
    }),

    raid_defense: defineSkill({
        id: 'raid_defense',
        description: '袭击防守：附近敌对 >=4 先 move_away 后退找窄口，否则 defend_self 迎战；不假装守住。',
        tags: ['combat', 'raid', '袭击', '防守', '村庄'],
        risk: 'high',
        schema: { type: 'object', properties: {}, additionalProperties: false },
        async run(ctx, args, { signal } = {}) {
            const state = await ctx.body.getState({ fresh: true });
            const near = hostilesWithin(state, THREAT_RANGE);
            if (!near.length) return { text: `附近 ${THREAT_RANGE} 格内没有敌对，无需防守袭击` };

            if (near.length >= 4) {
                const res = await ctx.bus.run('move_away', { distance: 16 },
                    { priority: 80, timeoutMs: 25_000, signal });
                return {
                    text: `袭击者 ${near.length} 只（>=4），先后退找窄口：${textOf(res).slice(0, 100)}`,
                    mode: 'retreat',
                };
            }
            const res = await ctx.bus.run('defend_self', { range: 12 },
                { priority: 70, timeoutMs: 30_000, signal });
            return {
                text: `袭击者 ${near.length} 只（<4），原地迎战：${textOf(res).slice(0, 100)}`,
                mode: 'defend',
            };
        },
        verify(before, after, args, result) {
            const beforeNear = hostilesWithin(before, THREAT_RANGE);
            const afterNear = hostilesWithin(after, THREAT_RANGE);
            const nearBefore = nearestHostileWithin(before, THREAT_RANGE);
            const nearAfter = nearestHostileWithin(after, THREAT_RANGE);
            const dBefore = nearBefore ? distOf(nearBefore) : null;
            const dAfter = nearAfter ? distOf(nearAfter) : null;
            const hp = hpOf(after);
            const pulledBack = dBefore !== null && (dAfter === null || dAfter > dBefore);
            const ok = hp > 0 && (afterNear.length < beforeNear.length || pulledBack
                || (beforeNear.length === 0 && afterNear.length === 0));
            return {
                ok,
                reason: `敌对 ${beforeNear.length}->${afterNear.length}，最近距离 ${dBefore ?? '无'}->${dAfter ?? '无'}，血量 ${before?.health}->${after?.health}`,
            };
        },
    }),

    wolf_attack: defineSkill({
        id: 'wolf_attack',
        description: '宠物协战：体层没有指挥驯服狼的接口，当前按玩家近战 attack_entity 结算并注明限制。',
        tags: ['combat', 'wolf', 'pet', '狼', '宠物', '协战'],
        risk: 'high',
        schema: {
            type: 'object',
            properties: {
                entity_type: { type: 'string', description: '要攻击的生物名，例如 zombie / skeleton' },
            },
            required: ['entity_type'],
            additionalProperties: false,
        },
        async run(ctx, args, { signal } = {}) {
            const type = String(args.entity_type || '');
            const res = await ctx.bus.run('attack_entity', { entity_type: type },
                { priority: 60, timeoutMs: 30_000, signal });
            return {
                text: `狼协战需体层支持，当前按玩家近战 ${type}：${textOf(res).slice(0, 120)}`,
                wolf_support: false,
            };
        },
        verify(before, after, args, result) {
            return attackVerdict(before, after, String(args?.entity_type || ''), result);
        },
    }),

    enderman_avoid: defineSkill({
        id: 'enderman_avoid',
        description: '末影人规避：体层没有视线控制，不直视靠保持 8 格以上距离，太近就 move_away。',
        tags: ['combat', 'enderman', 'avoid', '末影人', '规避'],
        risk: 'medium',
        schema: { type: 'object', properties: {}, additionalProperties: false },
        async run(ctx, args, { signal } = {}) {
            let state = await ctx.body.getState({ fresh: true });
            const notes = [];
            for (let i = 0; i < 2; i += 1) {
                const enderman = nearestOfType(state, 'enderman');
                if (!enderman) {
                    notes.push(i === 0 ? '附近没有末影人' : '末影人已离开视野');
                    break;
                }
                const d = distOf(enderman);
                if (d >= ENDERMAN_SAFE) {
                    notes.push(i === 0
                        ? `末影人在 ${d} 格（>=${ENDERMAN_SAFE}），保持距离，不直视`
                        : `已拉开到 ${d} 格`);
                    break;
                }
                const res = await ctx.bus.run('move_away', { distance: 12 },
                    { priority: 80, timeoutMs: 25_000, signal });
                notes.push(`末影人 ${d} 格（<${ENDERMAN_SAFE}）→ 拉开（体层无视线控制，不直视）：${textOf(res).slice(0, 60)}`);
                state = await ctx.body.getState({ fresh: true });
            }
            return { text: notes.join('；') };
        },
        verify(before, after, args, result) {
            const was = nearestOfType(before, 'enderman');
            const now = nearestOfType(after, 'enderman');
            const hp = hpOf(after);
            if (!was) return { ok: hp > 0, reason: `行动前附近没有末影人，血量 ${after?.health}` };
            if (!now) return { ok: hp > 0, reason: `末影人已消失，血量 ${before?.health}->${after?.health}` };
            const dBefore = distOf(was);
            const dAfter = distOf(now);
            const ok = hp > 0 && (dAfter > dBefore || dAfter >= ENDERMAN_SAFE);
            return {
                ok,
                reason: `末影人距离 ${dBefore}->${dAfter}，血量 ${before?.health}->${after?.health}`,
            };
        },
    }),

    blaze_fight: defineSkill({
        id: 'blaze_fight',
        description: '打烈焰人：有盾或远程装备才开战；优先通过 shoot 插件远程，失败再退回近战。',
        tags: ['combat', 'blaze', '烈焰人', '下界', '远程'],
        risk: 'high',
        schema: { type: 'object', properties: {}, additionalProperties: false },
        precheck(args, state) {
            const ranged = pickRangedWeapon(state) && arrowCount(state) > 0;
            if (!ranged && !hasShield(state)) {
                return '背包里既没有盾牌，也没有弓/弩加箭，打烈焰人会被远程消耗；先准备装备';
            }
            return null;
        },
        async run(ctx, args, { signal } = {}) {
            const state = await ctx.body.getState({ fresh: true });
            const weapon = pickRangedWeapon(state);
            const arrows = arrowCount(state);
            const notes = [];

            if (weapon && arrows > 0) {
                const text = await useShootPlugin(ctx, { action: 'shoot', target: 'blaze', weapon, count: 3 },
                    { signal, timeoutMs: 60_000 });
                notes.push(`远程（${weapon}）：${text.slice(0, 100)}`);
                if (pluginMissing(text) || pluginBroken(text)) {
                    const res = await ctx.bus.run('attack_entity', { entity_type: 'blaze' },
                        { priority: 60, timeoutMs: 30_000, signal });
                    notes.push(`远程不可用，退回近战：${textOf(res).slice(0, 100)}`);
                }
            } else {
                notes.push(hasShield(state) ? '没有可用远程，举盾近战' : '没有远程装备，直接近战');
                const res = await ctx.bus.run('attack_entity', { entity_type: 'blaze' },
                    { priority: 60, timeoutMs: 30_000, signal });
                notes.push(textOf(res).slice(0, 100));
            }
            return { text: notes.join('；') };
        },
        verify(before, after, args, result) {
            const text = textOf(result);
            const was = entitiesOfType(before, 'blaze').length;
            const now = entitiesOfType(after, 'blaze').length;
            const hp = hpOf(after);
            const hit = /命中|射中|射杀|击杀|正在攻击|已迎战/.test(text) && notFailed(text);
            return {
                ok: hp > 0 && !pluginMissing(text) && (now < was || hit),
                reason: `烈焰人数量 ${was}->${now}，血量 ${before?.health}->${after?.health}`,
            };
        },
    }),

    boss_prepare: defineSkill({
        id: 'boss_prepare',
        description: 'Boss 准备只读清单：检查血量、饱食度、武器、盾、弓/弩、箭、方块和食物，只报告不行动。',
        tags: ['combat', 'boss', 'prepare', 'Boss', '准备', '清单'],
        risk: 'low',
        schema: { type: 'object', properties: {}, additionalProperties: false },
        async run(ctx) {
            const state = await ctx.body.getState({ fresh: true });
            const hp = hpOf(state);
            const food = foodOf(state);
            const melee = totalMatching(state, MELEE_RE);
            const rangedWeapon = pickRangedWeapon(state);
            const arrows = arrowCount(state);
            const shield = hasShield(state);
            const blocks = blockCount(state);
            const foodItems = foodItemCount(state);

            const checks = [
                { key: 'health', label: '血量', ok: hp >= 16, text: `血量 ${hp}/20（要求 >=16）` },
                { key: 'food', label: '饱食度', ok: food >= 16, text: `饱食度 ${food}/20（要求 >=16）` },
                { key: 'weapon', label: '近战武器', ok: melee > 0, text: melee > 0 ? `近战武器 ${melee} 件` : '近战武器（剑/斧/重锤/三叉戟）' },
                { key: 'shield', label: '盾牌', ok: shield, text: '盾牌' },
                { key: 'bow', label: '弓/弩', ok: Boolean(rangedWeapon), text: rangedWeapon ? `弓/弩 ${rangedWeapon}` : '弓/弩' },
                { key: 'arrows', label: '箭', ok: arrows > 0, text: arrows > 0 ? `箭 ${arrows} 支` : '箭' },
                { key: 'blocks', label: '方块', ok: blocks > 0, text: blocks > 0 ? `方块 ${blocks} 个` : '方块' },
                { key: 'food_items', label: '携带食物', ok: foodItems > 0, text: foodItems > 0 ? `携带食物 ${foodItems} 个` : '携带食物' },
            ];
            const missing = checks.filter(c => !c.ok).map(c => c.label);
            const lines = checks.map(c => `- ${c.text} ${c.ok ? '✔' : '缺'}`);
            const verdict = missing.length ? `还缺：${missing.join('、')}，先补齐再打 Boss。` : '清单齐全，可以准备出发。';
            return {
                text: ['Boss 准备清单（只读检查）：', ...lines, verdict].join('\n'),
                ready: missing.length === 0,
                missing,
                checks,
            };
        },
        verify(before, after, args, result) {
            const text = textOf(result);
            return { ok: text.trim().length > 0, reason: text.slice(0, 160) || '没有返回 Boss 准备清单' };
        },
    }),
};
