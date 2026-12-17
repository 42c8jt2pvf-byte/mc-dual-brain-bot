// Combat skills.
//
// Minecraft rules encoded here: creepers are never a melee target, a bot at
// <=6 HP against several mobs must eat or run, three mobs at <=12 HP is a
// losing fight, and "正在攻击" is only enough when the bot is still alive.

import {
    defineSkill, hostiles, nearestHostile, notFailed, textOf,
} from './_core.mjs';

const CREEPER = /creeper/i;
const FOOD_RE = /(bread|cooked_|beef|porkchop|mutton|chicken|cod|salmon|apple|carrot|potato|beetroot|melon_slice|sweet_berries|glow_berries|dried_kelp|golden_apple)/;

const THREAT_RANGE = 16;      // mobs further out are not part of this fight
const CREEPER_BLAST = 6;      // creeper explosion radius (+ a little grace)
const EAT_THRESHOLD = 6;      // fight on an empty stomach = no regen

const hpOf = (state) => Number(state?.health ?? 20);
const foodOf = (state) => Number(state?.food ?? 20);

function hasFood(state) {
    const inv = state?.inventory || {};
    return Object.keys(inv).some(k => FOOD_RE.test(k) && Number(inv[k]) > 0);
}

function within(state, maxDist = THREAT_RANGE) {
    return hostiles(state).filter(e => Number(e?.dist ?? 999) <= maxDist);
}

function ofType(state, name) {
    const wanted = String(name || '').toLowerCase();
    if (!wanted) return [];
    return hostiles(state)
        .filter(e => String(e?.name || '').toLowerCase() === wanted)
        .sort((a, b) => Number(a?.dist ?? 999) - Number(b?.dist ?? 999));
}

function nearestOfType(state, name) {
    return ofType(state, name)[0] || null;
}

function nearestCreeper(state) {
    return nearestOfType(state, 'creeper');
}

/** Returns {refuse, why} — a non-null refuse means: do not call attack_entity. */
function combatGate(state, targetType) {
    const hp = hpOf(state);
    const near = within(state, THREAT_RANGE);
    const creeper = nearestCreeper(state);
    const creeperDist = creeper ? Number(creeper.dist ?? 999) : null;
    const targetIsCreeper = CREEPER.test(String(targetType || ''));

    // A creeper in melee range is an explosion, not a fight.
    if (targetIsCreeper) {
        return { refuse: `目标是苦力怕${creeperDist === null ? '，距离未知' : `（${creeperDist} 格）`}，近战会被炸；建议 flee 拉开 ${CREEPER_BLAST + 10} 格或远程打` };
    }
    if (creeper && creeperDist !== null && creeperDist <= CREEPER_BLAST) {
        return { refuse: `身边 ${creeperDist} 格有苦力怕，贴身会连环爆炸；先 flee 拉开距离` };
    }
    if (hp <= EAT_THRESHOLD && near.length > 1) {
        return { refuse: `血量 ${hp}（<=${EAT_THRESHOLD}）且附近 ${near.length} 只敌对，先 eat 回血或 flee，不要硬拼` };
    }
    if (near.length >= 3 && hp <= 12) {
        return { refuse: `附近 ${near.length} 只敌对且血量 ${hp}（<=12），先 flee 拉开再逐个打` };
    }
    return { refuse: null };
}

export const combatSkills = {
    attack: defineSkill({
        id: 'attack',
        description: '攻击附近指定类型的敌对生物；苦力怕不近战，残血/多怪时先拒绝并建议吃或跑。',
        tags: ['combat', 'attack', '打怪', '战斗'],
        risk: 'high',
        schema: {
            type: 'object',
            properties: { entity_type: { type: 'string', description: '例如 zombie / skeleton / spider（creeper 会被拒绝）' } },
            required: ['entity_type'],
            additionalProperties: false,
        },
        precheck(args, state) {
            return combatGate(state, args?.entity_type).refuse;
        },
        async run(ctx, args, { signal } = {}) {
            const type = String(args.entity_type || '');
            const state = await ctx.body.getState({ fresh: true });
            const gate = combatGate(state, type);
            if (gate.refuse) return { text: `不开战：${gate.refuse}`, refused: true };

            const notes = [];
            // Low hunger stops natural regeneration: eat once before engaging.
            if (foodOf(state) <= EAT_THRESHOLD && hasFood(state)) {
                try {
                    const eaten = await ctx.bus.run('eat_food', {}, { priority: 50, timeoutMs: 20_000, signal });
                    notes.push(`开战前补给：${textOf(eaten).slice(0, 60)}`);
                } catch (err) {
                    notes.push(`开战前补给失败：${err?.message || err}`);
                }
            }
            const res = await ctx.bus.run('attack_entity', { entity_type: type },
                { priority: 60, timeoutMs: 30_000, signal });
            notes.push(textOf(res).slice(0, 120) || 'attack_entity 无返回');
            return { text: notes.join('；') };
        },
        verify(before, after, args, result) {
            const name = String(args?.entity_type || '');
            const wasNear = ofType(before, name).length;
            const nowNear = ofType(after, name).length;
            const hp = hpOf(after);
            const engaged = /正在攻击|已迎战/.test(textOf(result)) && hp > 0;
            return {
                ok: nowNear < wasNear || engaged,
                reason: `${name || '目标'} 附近数量 ${wasNear}->${nowNear}，血量 ${before?.health}->${after?.health}`,
            };
        },
    }),

    defend: defineSkill({
        id: 'defend',
        tool: 'defend_self',
        description: '装备武器迎战身边的敌对生物；血掉到危险线时明确提示撤退。',
        tags: ['combat', 'defend', '被咬', '自卫', '还击'],
        risk: 'high',
        schema: { type: 'object', properties: {}, additionalProperties: false },
        verify(before, after, args, result) {
            const text = textOf(result);
            const beforeNear = nearestHostile(before);
            const afterNear = nearestHostile(after);
            const wasDist = beforeNear ? Number(beforeNear.dist ?? 999) : null;
            const nowDist = afterNear ? Number(afterNear.dist ?? 999) : null;
            const hpBefore = hpOf(before);
            const hpAfter = hpOf(after);

            const backedOff = wasDist !== null && (nowDist === null || nowDist > wasDist);
            const healthKept = hpAfter >= hpBefore;
            const fought = /已迎战|正在还击|已击退|已清理/.test(text) && notFailed(text) && hpAfter > 0;

            let reason = `最近敌对距离 ${wasDist ?? '无'}->${nowDist ?? '无'}，血量 ${hpBefore}->${hpAfter}`;
            if (hpAfter <= 4) reason += `；血量 ${hpAfter} 撑不住，需要撤退（flee）到安全处或先 eat`;
            return { ok: backedOff || healthKept || fought, reason };
        },
    }),

    fight_or_flee: defineSkill({
        id: 'fight_or_flee',
        description: '看现场决定打还是跑：苦力怕/多怪/残血就跑，否则迎战；会把决策和真实动作一起说出来。',
        tags: ['combat', 'decision', '抉择', '打还是跑'],
        risk: 'medium',
        schema: {
            type: 'object',
            properties: { entity_type: { type: 'string', description: '可选，想处理的怪；省略则看最近的敌对' } },
            additionalProperties: false,
        },
        async run(ctx, args, { signal } = {}) {
            const state = await ctx.body.getState({ fresh: true });
            const hp = hpOf(state);
            const food = foodOf(state);
            const type = String(args?.entity_type || '');
            const near = within(state, THREAT_RANGE);
            const creeper = nearestCreeper(state);
            const nearest = nearestHostile(state);
            const target = type && !CREEPER.test(type) ? type : String(nearest?.name || 'zombie');

            let choice;
            let why;
            if (CREEPER.test(type)) {
                choice = 'flee';
                why = '目标是苦力怕，近战会被炸';
            } else if (creeper) {
                choice = 'flee';
                why = `附近 ${creeper.dist ?? '?'} 格有苦力怕，贴身会爆炸`;
            } else if (near.length >= 3) {
                choice = 'flee';
                why = `附近 ${near.length} 只敌对，打不过`;
            } else if (hp <= 8) {
                choice = 'flee';
                why = `血量 ${hp}（<=8），先保命`;
            } else if (!near.length && !type) {
                choice = 'none';
                why = `附近 ${THREAT_RANGE} 格内没有敌对，不用打`;
            } else {
                choice = 'attack';
                why = `附近 ${near.length || 1} 只敌对，血量 ${hp} 可以打`;
            }

            if (choice === 'flee') {
                const res = await ctx.bus.run('move_away', { distance: 16 },
                    { priority: 70, timeoutMs: 25_000, signal });
                return { text: `决策 flee：${why}；${textOf(res).slice(0, 100)}`, choice, target };
            }
            if (choice === 'none') {
                return { text: `决策 none：${why}`, choice, target };
            }

            const notes = [`决策 attack：${why}`];
            if (food <= EAT_THRESHOLD && hasFood(state)) {
                try {
                    const eaten = await ctx.bus.run('eat_food', {}, { priority: 50, timeoutMs: 20_000, signal });
                    notes.push(`先补给：${textOf(eaten).slice(0, 60)}`);
                } catch (err) {
                    notes.push(`补给失败：${err?.message || err}`);
                }
            }
            const res = await ctx.bus.run('attack_entity', { entity_type: target },
                { priority: 60, timeoutMs: 30_000, signal });
            notes.push(textOf(res).slice(0, 100) || 'attack_entity 无返回');
            return { text: notes.join('；'), choice, target };
        },
        verify(before, after, args, result) {
            const text = textOf(result);
            const choice = result?.choice || (/远离|撤离|flee/.test(text) ? 'flee' : 'attack');
            const countBefore = within(before, THREAT_RANGE).length;
            const countAfter = within(after, THREAT_RANGE).length;
            const nearBefore = nearestHostile(before);
            const nearAfter = nearestHostile(after);
            const distBefore = nearBefore ? Number(nearBefore.dist ?? 999) : null;
            const distAfter = nearAfter ? Number(nearAfter.dist ?? 999) : null;
            const hpBefore = hpOf(before);
            const hpAfter = hpOf(after);

            if (choice === 'none') {
                return { ok: countAfter === 0, reason: `决策 none，附近敌对 ${countBefore}->${countAfter}` };
            }
            if (choice === 'flee') {
                const pulledBack = countAfter < countBefore
                    || (distBefore !== null && (distAfter === null || distAfter > distBefore));
                return {
                    ok: hpAfter > 0 && pulledBack,
                    reason: `决策 flee：敌对 ${countBefore}->${countAfter}，最近距离 ${distBefore ?? '无'}->${distAfter ?? '无'}，血量 ${hpBefore}->${hpAfter}`,
                };
            }
            const type = String(result?.target || args?.entity_type || '');
            const sameBefore = ofType(before, type).length;
            const sameAfter = ofType(after, type).length;
            const engaged = /正在攻击|已迎战/.test(text) && hpAfter > 0;
            return {
                ok: hpAfter > 0 && (sameAfter < sameBefore || engaged),
                reason: `决策 attack：${type || '目标'} 数量 ${sameBefore}->${sameAfter}，血量 ${hpBefore}->${hpAfter}`,
            };
        },
    }),
};
