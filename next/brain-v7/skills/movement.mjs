// Movement skills.
//
// The body owns pathfinding; this layer adds the Minecraft rules that keep a
// long walk honest: do not start swimming with low air, do not trust a Chinese
// "已到达" string, break long trips into short legs and detect being stuck.

import {
    defineSkill, distance, findEntity, notFailed, pos, textOf,
} from './_core.mjs';

const MAX_LEGS = 40;          // pathfinder goals beyond a few chunks time out
const LEG_BLOCKS = 24;        // horizontal cap per leg
const LEG_RISE = 16;          // vertical cap per leg (ladders/stairs handle the rest)
const STALL_LEGS = 3;         // consecutive legs moving < 2 blocks = stuck

const LOW_AIR = 14;

function envOf(state) {
    return state?.env || {};
}

function inWater(state) {
    return Boolean(envOf(state).inWater);
}

function inLava(state) {
    return Boolean(envOf(state).inLava);
}

function oxygenOf(state, fallback = 20) {
    return Number(envOf(state).oxygen ?? fallback);
}

function clamp(v, lo, hi) {
    return Math.max(lo, Math.min(hi, v));
}

/** One waypoint that always stays within LEG_BLOCKS of the current position. */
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

export const movementSkills = {
    goto: defineSkill({
        id: 'goto',
        description: '走到指定坐标附近；按每段 <=24 格分段寻路，连续卡住会停下来报告，不假装到达。',
        tags: ['move', 'path', '走', '前往', '导航'],
        risk: 'medium',
        schema: {
            type: 'object',
            properties: {
                x: { type: 'number' },
                y: { type: 'number' },
                z: { type: 'number' },
                range: { type: 'number', description: '到达半径，默认 2' },
            },
            required: ['x', 'y', 'z'],
            additionalProperties: false,
        },
        precheck(args, state) {
            // Swimming with low air: surfacing beats any long walk.
            if (inWater(state) && oxygenOf(state) < LOW_AIR) {
                return `正在水里且氧气 ${oxygenOf(state)}（<${LOW_AIR}），先 surface 上浮换气再移动`;
            }
            if (inLava(state)) return '正在岩浆里，先 surface/move_away 脱困再移动';
            return null;
        },
        async run(ctx, args, { signal } = {}) {
            const target = { x: Number(args.x), y: Number(args.y), z: Number(args.z) };
            const range = Number(args.range ?? 2);
            let state = await ctx.body.getState({ fresh: true });

            if (inWater(state) && oxygenOf(state) < LOW_AIR) {
                return { text: `放弃移动：在水里且氧气 ${oxygenOf(state)}（<${LOW_AIR}），先 surface 上浮` };
            }
            if (inLava(state)) return { text: '放弃移动：正在岩浆里，先脱困' };

            const start = pos(state);
            const notes = [];
            const dyStart = target.y - start.y;
            if (Math.abs(dyStart) > 20) {
                notes.push(`目标与当前高差 ${Math.round(dyStart)} 格，需要上下层，分段走（每段最多上升/下降 ${LEG_RISE} 格）`);
            }

            let here = start;
            let left = distance(here, target);
            let last = null;
            let stall = 0;
            let text = '';

            for (let leg = 0; leg < MAX_LEGS; leg++) {
                if (signal?.aborted) throw new Error('aborted');
                if (left <= range) {
                    notes.push(`已到达目标附近（${leg} 段，剩余 ${left.toFixed(1)} 格）`);
                    return { text: notes.join('；'), arrived: true, left };
                }
                const way = nextWaypoint(here, target);
                const res = await ctx.bus.run(
                    'go_to_position',
                    { x: way.x, y: way.y, z: way.z, range: way.near ? range : 3 },
                    { priority: 50, timeoutMs: 30_000, signal },
                );
                text = textOf(res);
                // Re-read the world: the tool's text alone never proves movement.
                state = await ctx.body.getState({ fresh: true });
                const after = pos(state);
                left = distance(after, target);
                if (left <= range) {
                    notes.push(`已到达目标附近（${leg + 1} 段，剩余 ${left.toFixed(1)} 格）`);
                    return { text: notes.join('；'), arrived: true, left };
                }
                if (last && distance(last, after) < 2) stall++;
                else stall = 0;
                last = after;
                here = after;
                if (stall >= STALL_LEGS) {
                    const hint = inWater(state) ? '；仍在水中，可先 surface 或 go_to_land' : '';
                    notes.push(`多段寻路卡住（连续 ${stall} 段位移 <2 格，剩 ${left.toFixed(1)} 格）${hint}；${text.slice(0, 100)}`);
                    return { text: notes.join('；'), stuck: true, left };
                }
            }
            notes.push(`走满 ${MAX_LEGS} 段仍未到达（剩余 ${left.toFixed(1)} 格）；${text.slice(0, 100)}`);
            return { text: notes.join('；'), arrived: false, left };
        },
        verify(before, after, args, result) {
            const range = Number(args.range ?? 2);
            const target = { x: Number(args.x), y: Number(args.y), z: Number(args.z) };
            const left = distance(pos(after), target);
            // Text is only a hint: success is decided by the coordinates.
            const hint = Math.abs(target.y - pos(before).y) > 20 && left > range + 2
                ? '；目标高差 >20，需要上下层，分段走'
                : '';
            return { ok: left <= range + 2, reason: `距目标 ${left.toFixed(1)} 格（允许 ${range + 2}）${hint}` };
        },
    }),

    goto_player: defineSkill({
        id: 'goto_player',
        tool: 'go_to_player',
        description: '走到某个在线玩家身边；玩家不在附近就判失败，不靠文本交差。',
        tags: ['move', 'player', '找玩家', '靠近'],
        risk: 'low',
        schema: {
            type: 'object',
            properties: {
                player_name: { type: 'string' },
                distance: { type: 'number', description: '停在离玩家多远，默认 2.5' },
            },
            required: ['player_name'],
            additionalProperties: false,
        },
        precheck(args, state) {
            if (inWater(state) && oxygenOf(state) < LOW_AIR) {
                return `正在水里且氧气 ${oxygenOf(state)}（<${LOW_AIR}），先 surface 再去找玩家`;
            }
            return null;
        },
        verify(before, after, args, result) {
            const distanceWanted = Number(args.distance ?? 2.5);
            const player = findEntity(after, args.player_name);
            if (!player) {
                return { ok: false, reason: `附近找不到玩家 ${args.player_name}；${textOf(result).slice(0, 80)}` };
            }
            const d = Number(player.dist ?? 999);
            return {
                ok: d <= distanceWanted + 2,
                reason: `距 ${args.player_name} ${d} 格（允许 ${distanceWanted + 2}）`,
            };
        },
    }),

    follow: defineSkill({
        id: 'follow',
        description: '跟着某个玩家走一小段时间；只跟看得见的玩家，跟丢就失败。',
        tags: ['move', 'follow', '跟随', '跟人'],
        risk: 'low',
        schema: {
            type: 'object',
            properties: {
                player_name: { type: 'string' },
                distance: { type: 'number', description: '保持距离，默认 3' },
                duration_s: { type: 'integer', minimum: 5, maximum: 60, description: '跟多久，默认 10 秒' },
            },
            required: ['player_name'],
            additionalProperties: false,
        },
        precheck(args, state) {
            if (!findEntity(state, args?.player_name)) return `附近找不到玩家 ${args?.player_name}，先 goto_player 再跟随`;
            return null;
        },
        async run(ctx, args, { signal } = {}) {
            const seconds = clamp(Number(args.duration_s ?? 10), 5, 60);
            const res = await ctx.bus.run('follow_player', {
                player_name: args.player_name,
                distance: Number(args.distance ?? 3),
                seconds,
            }, { priority: 50, timeoutMs: (seconds + 15) * 1000, signal });
            return { text: textOf(res) };
        },
        verify(before, after, args, result) {
            const wanted = Number(args.distance ?? 3);
            const was = findEntity(before, args.player_name);
            const now = findEntity(after, args.player_name);
            if (!now) return { ok: false, reason: `跟丢了 ${args.player_name}；${textOf(result).slice(0, 80)}` };
            const dNow = Number(now.dist ?? 999);
            const dWas = was ? Number(was.dist ?? 999) : null;
            const closer = dWas === null ? false : dNow < dWas;
            return {
                ok: closer || dNow <= wanted + 2,
                reason: `距 ${args.player_name} ${dWas === null ? '?' : dWas} -> ${dNow} 格（目标 <=${wanted + 2}）`,
            };
        },
    }),

    flee: defineSkill({
        id: 'flee',
        tool: 'move_away',
        description: '从当前位置往远处走，脱战或离开水/岩浆；位移和工具文本都对上才算成功。',
        tags: ['move', 'escape', '逃跑', '脱战', '远离'],
        risk: 'low',
        schema: {
            type: 'object',
            properties: {
                distance: { type: 'integer', minimum: 4, maximum: 32, description: '跑多远，默认 12' },
            },
            additionalProperties: false,
        },
        verify(before, after, args, result) {
            const wanted = Number(args.distance ?? 12);
            const needMoved = Math.min(4, wanted / 2);
            const moved = distance(pos(before), pos(after));
            const textOk = /已远离/.test(textOf(result));
            let ok = moved >= needMoved && textOk;

            // Standing in lava or deep water: getting out (or refilling air) matters more than distance.
            const danger = inLava(before) || inWater(before);
            let dangerNote = '';
            if (danger) {
                const safe = !inLava(after) && (!inWater(after) || oxygenOf(after) > oxygenOf(before));
                if (!safe) {
                    ok = false;
                    dangerNote = `；出发点${inLava(before) ? '在岩浆里' : '在水中'}，现在仍未脱险（水中=${inWater(after)}，氧气 ${oxygenOf(before)}->${oxygenOf(after)}）`;
                } else {
                    dangerNote = '；已离开危险环境';
                }
            }
            return {
                ok,
                reason: `移动 ${moved.toFixed(1)} 格（需要 >=${needMoved}），工具文本${textOk ? '已远离' : `「${textOf(result).slice(0, 40)}」`}${dangerNote}`,
            };
        },
    }),

    surface: defineSkill({
        id: 'surface',
        tool: 'go_to_surface',
        description: '向上走到露天水面/地表，用于溺水或困在地下；必须真的换到空气才认。',
        tags: ['move', 'escape', '上浮', '出水', '地表'],
        risk: 'medium',
        schema: { type: 'object', properties: {}, additionalProperties: false },
        verify(before, after, args, result) {
            const text = textOf(result);
            const saidReached = /已上行至|已在地表/.test(text) && notFailed(text);
            const outOfWater = !inWater(after);
            // Air must actually come back: identical oxygen while still submerged is not success.
            const airBack = oxygenOf(after) > oxygenOf(before);
            return {
                ok: saidReached && (airBack || outOfWater),
                reason: `${text.slice(0, 100) || '无返回'}；水中=${inWater(after)} 氧气 ${oxygenOf(before)}->${oxygenOf(after)}`,
            };
        },
    }),

    land: defineSkill({
        id: 'land',
        tool: 'go_to_land',
        description: '从水里游回最近的干地；上岸后用 inWater 复核，不只信文本。',
        tags: ['move', 'escape', '上岸', '水'],
        risk: 'medium',
        schema: {
            type: 'object',
            properties: { radius: { type: 'integer', minimum: 8, maximum: 96 } },
            additionalProperties: false,
        },
        verify(before, after, args, result) {
            const text = textOf(result);
            const dry = envOf(after).inWater === false;
            return {
                ok: dry || /已上岸/.test(text),
                reason: `${text.slice(0, 100) || '无返回'}；水中=${envOf(after).inWater}`,
            };
        },
    }),
};
