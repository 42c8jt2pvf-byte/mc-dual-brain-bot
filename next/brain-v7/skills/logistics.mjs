// 容器物流与维度探索技能。
//
// 体层（body-mcp）负责真实交互：container / vehicle / portal / station 四个
// 热加载插件。这一层只做三件事：
//   1. 把参数收敛成插件认识的形状（kind/action/item/count/x/y/z）；
//   2. 补上 Minecraft 规则（没有拴绳不拴宠物、没有荧光石不充能、成书 GUI 不存在）；
//   3. 可证伪验收：背包数量、坐标位移、维度名没有变化就不算成功。
//
// 特别注意：body 的 getState 快照目前没有 dimension 字段；这里同时读
// state.env.dimension / state.dimension，读不到时只信插件返回的明确文本。

import {
    defineSkill, inventoryCount, freeSlots, notFailed, textOf, pos, distance,
} from './_core.mjs';

const PLUGIN_TIMEOUT_MS = 120_000;
const TRAVEL_TIMEOUT_MS = 90_000;
const PORTAL_TIMEOUT_MS = 60_000;
const MAP_RE = /(^|_)filled_map$|^map$/;
const MISSING_PLUGIN_RE = /未找到热加载插件|没有这个插件|找不到插件|插件.*不存在/;

function clampInt(value, min, max, fallback) {
    const n = Math.round(Number(value));
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, n));
}

function coordArgs(args) {
    if (args?.x === undefined || args?.y === undefined || args?.z === undefined) return {};
    return { x: Math.floor(Number(args.x)), y: Math.floor(Number(args.y)), z: Math.floor(Number(args.z)) };
}

function fmtDelta(delta) {
    return `${delta >= 0 ? '+' : ''}${delta}`;
}

/** 背包里真正发生变化的物品名（增或减）。 */
function changedItems(before, after) {
    const names = new Set([
        ...Object.keys(before?.inventory || {}),
        ...Object.keys(after?.inventory || {}),
    ]);
    return [...names].filter(n => inventoryCount(before, n) !== inventoryCount(after, n));
}

function mapCount(state) {
    return Object.entries(state?.inventory || {})
        .reduce((sum, [name, n]) => (MAP_RE.test(name) ? sum + Number(n || 0) : sum), 0);
}

function dimensionOf(state) {
    return String(state?.env?.dimension ?? state?.dimension ?? '').toLowerCase();
}

function movedBlocks(before, after) {
    return distance(pos(before), pos(after));
}

/** 容器类动作的通用验收：list 看文本，withdraw/deposit 看背包数量。 */
function containerVerify(label) {
    return function verify(before, after, args, result) {
        const text = textOf(result);
        const item = String(args?.item || '').trim();
        if (args?.action === 'list') {
            const ok = text.trim().length > 0 && notFailed(text);
            return {
                ok,
                reason: ok
                    ? `${label}内容：${text.slice(0, 100)}`
                    : `查看${label}失败：${text.slice(0, 120) || '没有返回内容'}`,
            };
        }
        const delta = inventoryCount(after, item) - inventoryCount(before, item);
        const ok = args?.action === 'withdraw' ? delta > 0 : delta < 0;
        return {
            ok,
            reason: ok
                ? `${label} ${item} 背包变化 ${fmtDelta(delta)}（${args?.action}）`
                : `${label} ${item} 背包变化 ${fmtDelta(delta)}，文本成功但背包没变：${text.slice(0, 100)}`,
        };
    };
}

/** 漏斗/投掷器的 in=存入容器（背包减少），out=从容器取出（背包增加）。 */
function transferVerify(label) {
    return function verify(before, after, args, result) {
        const text = textOf(result);
        const item = String(args?.item || '').trim();
        const dir = args?.direction === 'out' ? 'out' : 'in';
        const delta = inventoryCount(after, item) - inventoryCount(before, item);
        const ok = dir === 'in' ? delta < 0 : delta > 0;
        return {
            ok,
            reason: ok
                ? `${label} ${item} 背包变化 ${fmtDelta(delta)}（${dir}）`
                : `${label} ${item} 背包变化 ${fmtDelta(delta)}，方向 ${dir} 未发生真实转移：${text.slice(0, 100)}`,
        };
    };
}

/** 船/矿车的验收：真实位移达标，或插件明确说「已到达」。 */
function travelVerify(label, minMoved) {
    return function verify(before, after, args, result) {
        const text = textOf(result);
        const moved = movedBlocks(before, after);
        const arrived = /已到达/.test(text);
        const ok = moved >= minMoved || arrived;
        return {
            ok,
            reason: ok
                ? `${label}位移 ${moved.toFixed(1)} 格${arrived ? '（插件报告已到达）' : ''}`
                : `${label}位移只有 ${moved.toFixed(1)} 格（<${minMoved}）且没有「已到达」：${text.slice(0, 100)}`,
        };
    };
}

/** 传送门验收：文本明确进入，或维度从旧值变成目标维度。 */
function portalVerify(kind) {
    const label = kind === 'nether' ? '下界' : '末地';
    const targetDimRe = kind === 'nether' ? /nether/ : /the_end|(^|:)end$/;
    const enterTextRe = kind === 'nether' ? /已进入下界|进入了下界/ : /已进入末地|进入了末地/;
    return function verify(before, after, args, result) {
        const text = textOf(result);
        const beforeDim = dimensionOf(before);
        const afterDim = dimensionOf(after);
        const dimChanged = Boolean(afterDim) && targetDimRe.test(afterDim) && afterDim !== beforeDim;
        const textOk = enterTextRe.test(text) && notFailed(text);
        const ok = textOk || dimChanged;
        return {
            ok,
            reason: ok
                ? `已进入${label}（维度 ${afterDim || beforeDim || '未知'}）`
                : `没有进入${label}：插件「${text.slice(0, 100)}」，维度 ${beforeDim || '未知'} -> ${afterDim || '未知'}`,
        };
    };
}

/** 解析 body `villager_trade(action=list)` 的文本：[0] emeraldx1 -> breadx6 */
function parseTrades(text) {
    const out = [];
    for (const line of String(text || '').split(/\r?\n/)) {
        const m = line.match(/\[(\d+)\]\s*([a-z0-9_]+)x(\d+)\s*->\s*([a-z0-9_]+)x(\d+)/i);
        if (m) {
            out.push({
                index: Number(m[1]),
                input: m[2],
                inputCount: Number(m[3]),
                output: m[4],
                outputCount: Number(m[5]),
            });
        }
    }
    return out;
}

export const logisticsSkills = {
    shulker_box: defineSkill({
        id: 'shulker_box',
        description: '与潜影盒交互：list 查看、withdraw 取出、deposit 存入；需要 x/y/z 指定已放置的潜影盒，不传坐标则由插件找最近的。',
        tags: ['logistics', 'container', 'shulker', '潜影盒', '存取'],
        risk: 'low',
        schema: {
            type: 'object',
            properties: {
                action: { type: 'string', enum: ['list', 'withdraw', 'deposit'] },
                item: { type: 'string', description: 'withdraw/deposit 必填的物品 ID' },
                count: { type: 'integer', minimum: 1, maximum: 64 },
                x: { type: 'integer' },
                y: { type: 'integer' },
                z: { type: 'integer' },
            },
            required: ['action'],
            additionalProperties: false,
        },
        precheck(args) {
            if (args.action !== 'list' && !String(args.item || '').trim()) return 'withdraw/deposit 必须给 item';
            return null;
        },
        async run(ctx, args, { signal } = {}) {
            const payload = {
                kind: 'shulker_box',
                action: args.action,
                count: clampInt(args.count, 1, 64, 16),
                ...coordArgs(args),
            };
            if (args.item) payload.item = String(args.item).trim();
            const res = await ctx.bus.run('use_plugin',
                { plugin_name: 'container', params: payload },
                { priority: 50, timeoutMs: PLUGIN_TIMEOUT_MS, signal });
            return { text: textOf(res) };
        },
        verify: containerVerify('潜影盒'),
    }),

    ender_chest: defineSkill({
        id: 'ender_chest',
        description: '与末影箱交互：list 查看、withdraw 取出、deposit 存入；末影箱内容全维度共享，插件会找最近的末影箱。',
        tags: ['logistics', 'container', 'ender_chest', '末影箱', '存取'],
        risk: 'low',
        schema: {
            type: 'object',
            properties: {
                action: { type: 'string', enum: ['list', 'withdraw', 'deposit'] },
                item: { type: 'string' },
                count: { type: 'integer', minimum: 1, maximum: 64 },
            },
            required: ['action'],
            additionalProperties: false,
        },
        precheck(args) {
            if (args.action !== 'list' && !String(args.item || '').trim()) return 'withdraw/deposit 必须给 item';
            return null;
        },
        async run(ctx, args, { signal } = {}) {
            const payload = {
                kind: 'ender_chest',
                action: args.action,
                count: clampInt(args.count, 1, 64, 16),
            };
            if (args.item) payload.item = String(args.item).trim();
            const res = await ctx.bus.run('use_plugin',
                { plugin_name: 'container', params: payload },
                { priority: 50, timeoutMs: PLUGIN_TIMEOUT_MS, signal });
            return { text: textOf(res) };
        },
        verify: containerVerify('末影箱'),
    }),

    hopper_transfer: defineSkill({
        id: 'hopper_transfer',
        description: '与指定坐标的漏斗转移物品：direction=in 存入漏斗（背包减少），out 从漏斗取出（背包增加）。',
        tags: ['logistics', 'container', 'hopper', '漏斗', '传输'],
        risk: 'low',
        schema: {
            type: 'object',
            properties: {
                x: { type: 'integer' },
                y: { type: 'integer' },
                z: { type: 'integer' },
                item: { type: 'string' },
                count: { type: 'integer', minimum: 1, maximum: 64 },
                direction: { type: 'string', enum: ['in', 'out'], description: 'in=存进漏斗，out=从漏斗取出，默认 in' },
            },
            required: ['x', 'y', 'z', 'item', 'count'],
            additionalProperties: false,
        },
        async run(ctx, args, { signal } = {}) {
            const res = await ctx.bus.run('use_plugin', {
                plugin_name: 'container',
                params: {
                    kind: 'hopper',
                    action: 'transfer',
                    direction: args.direction === 'out' ? 'out' : 'in',
                    item: String(args.item).trim(),
                    count: clampInt(args.count, 1, 64, 1),
                    ...coordArgs(args),
                },
            }, { priority: 50, timeoutMs: PLUGIN_TIMEOUT_MS, signal });
            return { text: textOf(res) };
        },
        verify: transferVerify('漏斗'),
    }),

    dropper_transfer: defineSkill({
        id: 'dropper_transfer',
        description: '与指定坐标的投掷器转移物品：direction=in 存入（背包减少），out 从投掷器取出（背包增加）。',
        tags: ['logistics', 'container', 'dropper', '投掷器', '传输'],
        risk: 'low',
        schema: {
            type: 'object',
            properties: {
                x: { type: 'integer' },
                y: { type: 'integer' },
                z: { type: 'integer' },
                item: { type: 'string' },
                count: { type: 'integer', minimum: 1, maximum: 64 },
                direction: { type: 'string', enum: ['in', 'out'] },
            },
            required: ['x', 'y', 'z', 'item', 'count'],
            additionalProperties: false,
        },
        async run(ctx, args, { signal } = {}) {
            const res = await ctx.bus.run('use_plugin', {
                plugin_name: 'container',
                params: {
                    kind: 'dropper',
                    action: 'transfer',
                    direction: args.direction === 'out' ? 'out' : 'in',
                    item: String(args.item).trim(),
                    count: clampInt(args.count, 1, 64, 1),
                    ...coordArgs(args),
                },
            }, { priority: 50, timeoutMs: PLUGIN_TIMEOUT_MS, signal });
            return { text: textOf(res) };
        },
        verify: transferVerify('投掷器'),
    }),

    dispenser_use: defineSkill({
        id: 'dispenser_use',
        description: '把物品放进指定发射器并启动一次；验收看背包里该物品是否真的减少。',
        tags: ['logistics', 'container', 'dispenser', '发射器', '发射'],
        risk: 'low',
        schema: {
            type: 'object',
            properties: {
                x: { type: 'integer' },
                y: { type: 'integer' },
                z: { type: 'integer' },
                item: { type: 'string' },
                count: { type: 'integer', minimum: 1, maximum: 64 },
            },
            required: ['x', 'y', 'z', 'item'],
            additionalProperties: false,
        },
        async run(ctx, args, { signal } = {}) {
            const res = await ctx.bus.run('use_plugin', {
                plugin_name: 'container',
                params: {
                    kind: 'dispenser',
                    action: 'dispense',
                    item: String(args.item).trim(),
                    count: clampInt(args.count, 1, 64, 1),
                    ...coordArgs(args),
                },
            }, { priority: 50, timeoutMs: PLUGIN_TIMEOUT_MS, signal });
            return { text: textOf(res) };
        },
        verify(before, after, args, result) {
            const item = String(args?.item || '').trim();
            const delta = inventoryCount(after, item) - inventoryCount(before, item);
            return {
                ok: delta < 0,
                reason: delta < 0
                    ? `发射器消耗 ${item} ${Math.abs(delta)} 个`
                    : `${item} 背包变化 ${fmtDelta(delta)}，发射器没有真的消耗：${textOf(result).slice(0, 100)}`,
            };
        },
    }),

    item_sort: defineSkill({
        id: 'item_sort',
        description: '把背包杂物分类进附近容器，保留工具/食物/种子/火把；container 插件不可用时回退 chest_organizer。',
        tags: ['logistics', 'sort', '分类', '整理', '容器'],
        risk: 'low',
        schema: {
            type: 'object',
            properties: {
                radius: { type: 'integer', minimum: 4, maximum: 24, description: '搜索容器半径，默认 8' },
            },
            additionalProperties: false,
        },
        async run(ctx, args, { signal } = {}) {
            const radius = clampInt(args?.radius, 4, 24, 8);
            const res = await ctx.bus.run('use_plugin',
                { plugin_name: 'container', params: { kind: 'sort', action: 'sort', radius } },
                { priority: 50, timeoutMs: PLUGIN_TIMEOUT_MS, signal });
            const text = textOf(res);
            if (!MISSING_PLUGIN_RE.test(text)) return { text, fellBack: false };
            // container 插件不存在：回退旧的整理语义（只调整箱插件，不互调技能）。
            const fb = await ctx.bus.run('use_plugin',
                { plugin_name: 'chest_organizer', params: { radius } },
                { priority: 50, timeoutMs: PLUGIN_TIMEOUT_MS, signal });
            return {
                text: `container 插件不可用，回退 chest_organizer：${textOf(fb)}`,
                fellBack: true,
                firstError: text.slice(0, 160),
            };
        },
        verify(before, after, args, result) {
            const text = textOf(result);
            const slotsUp = freeSlots(after) > freeSlots(before);
            const moved = changedItems(before, after)
                .filter(n => inventoryCount(after, n) < inventoryCount(before, n));
            const ok = slotsUp || moved.length > 0;
            return {
                ok,
                reason: ok
                    ? `已分类：${moved.join(',') || '无物品减少'}，空位 ${freeSlots(before)}->${freeSlots(after)}`
                    : `背包与空位都没有变化，分类未发生（空位 ${freeSlots(before)}->${freeSlots(after)}）：${text.slice(0, 100)}`,
            };
        },
    }),

    boat_travel: defineSkill({
        id: 'boat_travel',
        description: '坐船前往目标坐标；place=true 时先在水面放船再上船。验收看真实位移 >=16 格或插件报告已到达。',
        tags: ['vehicle', 'boat', '船', '航行', 'travel'],
        risk: 'medium',
        schema: {
            type: 'object',
            properties: {
                x: { type: 'integer' },
                y: { type: 'integer' },
                z: { type: 'integer' },
                place: { type: 'boolean', description: '没有现成船时是否先放船，默认 false' },
            },
            required: ['x', 'y', 'z'],
            additionalProperties: false,
        },
        async run(ctx, args, { signal } = {}) {
            const res = await ctx.bus.run('use_plugin', {
                plugin_name: 'vehicle',
                params: {
                    kind: 'boat',
                    action: 'travel',
                    place: args.place === true,
                    ...coordArgs(args),
                },
            }, { priority: 50, timeoutMs: TRAVEL_TIMEOUT_MS, signal });
            return { text: textOf(res) };
        },
        verify: travelVerify('船', 16),
    }),

    minecart_travel: defineSkill({
        id: 'minecart_travel',
        description: '坐矿车前往目标坐标；place_rail=true 时允许插件在铁轨上放矿车。验收看真实位移。',
        tags: ['vehicle', 'minecart', '矿车', '铁轨', 'travel'],
        risk: 'medium',
        schema: {
            type: 'object',
            properties: {
                x: { type: 'integer' },
                y: { type: 'integer' },
                z: { type: 'integer' },
                place_rail: { type: 'boolean', description: '是否允许先放矿车，默认 false' },
            },
            required: ['x', 'y', 'z'],
            additionalProperties: false,
        },
        async run(ctx, args, { signal } = {}) {
            const res = await ctx.bus.run('use_plugin', {
                plugin_name: 'vehicle',
                params: {
                    kind: 'minecart',
                    action: 'travel',
                    place: args.place_rail === true,
                    ...coordArgs(args),
                },
            }, { priority: 50, timeoutMs: TRAVEL_TIMEOUT_MS, signal });
            return { text: textOf(res) };
        },
        // 矿车在短铁轨上也能有真实位移，门槛比船低。
        verify: travelVerify('矿车', 8),
    }),

    nether_portal: defineSkill({
        id: 'nether_portal',
        description: '走进下界传送门并等待维度变化；light=true 时先手持打火石点燃黑曜石框架。',
        tags: ['portal', 'nether', '下界', '地狱门', '维度'],
        risk: 'high',
        schema: {
            type: 'object',
            properties: {
                x: { type: 'integer' },
                y: { type: 'integer' },
                z: { type: 'integer' },
                light: { type: 'boolean', description: '是否用 flint_and_steel 点燃框架，默认 false' },
            },
            required: ['x', 'y', 'z'],
            additionalProperties: false,
        },
        precheck(args, state) {
            if (args.light === true && inventoryCount(state, 'flint_and_steel') <= 0) {
                return 'light=true 但背包里没有 flint_and_steel（打火石），无法点燃黑曜石框架';
            }
            return null;
        },
        async run(ctx, args, { signal } = {}) {
            let ignite = '';
            if (args.light === true) {
                const igniteRes = await ctx.bus.run('use_on_block', {
                    x: Math.floor(Number(args.x)),
                    y: Math.floor(Number(args.y)),
                    z: Math.floor(Number(args.z)),
                    item_name: 'flint_and_steel',
                }, { priority: 50, timeoutMs: 30_000, signal });
                ignite = textOf(igniteRes);
            }
            const res = await ctx.bus.run('use_plugin', {
                plugin_name: 'portal',
                params: { kind: 'nether', ...coordArgs(args) },
            }, { priority: 50, timeoutMs: PORTAL_TIMEOUT_MS, signal });
            return { text: textOf(res), ignite };
        },
        verify: portalVerify('nether'),
    }),

    end_portal: defineSkill({
        id: 'end_portal',
        description: '走进已激活的末地传送门并等待维度变化；末影之眼/框架必须提前准备好，本技能不负责激活。',
        tags: ['portal', 'end', '末地', '末影之眼', '维度'],
        risk: 'high',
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
            const res = await ctx.bus.run('use_plugin', {
                plugin_name: 'portal',
                params: { kind: 'end', ...coordArgs(args) },
            }, { priority: 50, timeoutMs: PORTAL_TIMEOUT_MS, signal });
            return { text: textOf(res) };
        },
        verify: portalVerify('end'),
    }),

    respawn_anchor: defineSkill({
        id: 'respawn_anchor',
        description: '手持荧光石给重生锚充能（最多 4 次）；验收看 glowstone 是否真的减少。',
        tags: ['portal', 'respawn_anchor', '重生锚', '荧光石', '充能'],
        risk: 'low',
        schema: {
            type: 'object',
            properties: {
                x: { type: 'integer' },
                y: { type: 'integer' },
                z: { type: 'integer' },
                charge: { type: 'integer', minimum: 1, maximum: 4, description: '充能次数，默认 1' },
            },
            required: ['x', 'y', 'z'],
            additionalProperties: false,
        },
        precheck(args, state) {
            if (inventoryCount(state, 'glowstone') <= 0) return '背包里没有 glowstone（荧光石），无法给重生锚充能';
            return null;
        },
        async run(ctx, args, { signal } = {}) {
            const want = clampInt(args.charge, 1, 4, 1);
            const state = await ctx.body.getState({ fresh: true }).catch(() => null);
            const have = inventoryCount(state, 'glowstone');
            // 快照读不到时按请求次数尝试，让 body 自己报缺料。
            const times = state ? Math.min(want, have) : want;
            const out = [];
            for (let i = 0; i < times; i++) {
                if (signal?.aborted) throw new Error('aborted');
                const res = await ctx.bus.run('use_on_block', {
                    x: Math.floor(Number(args.x)),
                    y: Math.floor(Number(args.y)),
                    z: Math.floor(Number(args.z)),
                    item_name: 'glowstone',
                }, { priority: 50, timeoutMs: 20_000, signal });
                out.push(textOf(res));
            }
            return { text: out.length ? out.join(' | ') : '背包里没有 glowstone，未充能。' };
        },
        verify(before, after, args, result) {
            const delta = inventoryCount(after, 'glowstone') - inventoryCount(before, 'glowstone');
            return {
                ok: delta < 0,
                reason: delta < 0
                    ? `重生锚已充能：glowstone ${fmtDelta(delta)}`
                    : `glowstone 背包变化 ${fmtDelta(delta)}，没有真的消耗：${textOf(result).slice(0, 100)}`,
            };
        },
    }),

    villager_trade: defineSkill({
        id: 'villager_trade',
        description: '与最近村民交易：先列出交易，按 item（产物或输入物品）挑选索引，再执行 count 次；验收看文本与背包是否同时变化。',
        tags: ['trade', 'villager', '村民', '交易', '绿宝石'],
        risk: 'medium',
        schema: {
            type: 'object',
            properties: {
                profession: { type: 'string', description: '期望职业；体层只认最近村民，此字段仅用于记录' },
                item: { type: 'string', description: '交易产物或输入物品名，例如 bread / emerald' },
                count: { type: 'integer', minimum: 1, maximum: 8, description: '交易次数，默认 1' },
            },
            additionalProperties: false,
        },
        async run(ctx, args, { signal } = {}) {
            if (args.profession) ctx.log?.(`[logistics] villager_trade 期望职业 ${args.profession}，体层只能交易最近村民`);
            const listRes = await ctx.bus.run('villager_trade',
                { action: 'list' },
                { priority: 50, timeoutMs: 30_000, signal });
            const listText = textOf(listRes);
            const trades = parseTrades(listText);
            if (!trades.length) {
                return { text: listText.trim() || '村民没有返回交易列表。', trades: [] };
            }
            const wanted = String(args.item || '').trim();
            let pick = null;
            if (wanted) {
                pick = trades.find(t => t.output === wanted) || trades.find(t => t.input === wanted) || null;
                if (!pick) {
                    return {
                        text: `该村民没有与 ${wanted} 相关的交易：${listText.slice(0, 140)}`,
                        trades,
                    };
                }
            } else {
                pick = trades[0];
            }
            const count = clampInt(args.count, 1, 8, 1);
            const tradeRes = await ctx.bus.run('villager_trade',
                { action: 'trade', trade_index: pick.index, count },
                { priority: 50, timeoutMs: 60_000, signal });
            return { text: textOf(tradeRes), trades, tradeIndex: pick.index };
        },
        verify(before, after, args, result) {
            const text = textOf(result);
            const traded = /已完成.*交易|交易成功|已完成交易/.test(text);
            const changed = changedItems(before, after);
            const ok = traded && changed.length > 0;
            return {
                ok,
                reason: ok
                    ? `已完成交易，背包变化：${changed.join(',')}`
                    : `交易未落实：文本「${text.slice(0, 100)}」，背包变化 ${changed.length} 类`,
            };
        },
    }),

    lead_pet: defineSkill({
        id: 'lead_pet',
        description: '用拴绳拴住指定动物；没有 lead 时直接拒绝，验收看拴绳减少或文本明确「拴住」。',
        tags: ['lead', 'pet', '拴绳', '宠物', '动物'],
        risk: 'low',
        schema: {
            type: 'object',
            properties: {
                animal: { type: 'string', description: '动物实体名，例如 cow / sheep / wolf / horse' },
            },
            required: ['animal'],
            additionalProperties: false,
        },
        precheck(args, state) {
            if (inventoryCount(state, 'lead') <= 0) return '背包里没有 lead（拴绳），无法拴宠物';
            return null;
        },
        async run(ctx, args, { signal } = {}) {
            const res = await ctx.bus.run('interact_entity', {
                entity_type: String(args.animal).trim(),
                item_name: 'lead',
            }, { priority: 50, timeoutMs: 30_000, signal });
            return { text: textOf(res) };
        },
        verify(before, after, args, result) {
            const text = textOf(result);
            const delta = inventoryCount(after, 'lead') - inventoryCount(before, 'lead');
            const led = /拴住|牵住/.test(text) && notFailed(text);
            const ok = delta < 0 || led;
            return {
                ok,
                reason: ok
                    ? `已尝试拴住 ${args.animal}（lead ${fmtDelta(delta)}）`
                    : `没有拴住 ${args.animal}：lead 变化 ${fmtDelta(delta)}，文本「${text.slice(0, 100)}」`,
            };
        },
    }),

    map_create: defineSkill({
        id: 'map_create',
        description: '在制图台创建/补全地图（station 插件 cartography.create）；验收看背包里地图数量是否增加。',
        tags: ['map', 'cartography', '制图', '地图', 'station'],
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
        async run(ctx, args, { signal } = {}) {
            const params = { kind: 'cartography', action: 'create', ...coordArgs(args) };
            const res = await ctx.bus.run('use_plugin',
                { plugin_name: 'station', params },
                { priority: 50, timeoutMs: PLUGIN_TIMEOUT_MS, signal });
            return { text: textOf(res) };
        },
        verify(before, after, args, result) {
            const delta = mapCount(after) - mapCount(before);
            return {
                ok: delta > 0,
                reason: delta > 0
                    ? `地图增加 ${delta} 张`
                    : `地图数量没有增加（${mapCount(before)}->${mapCount(after)}）：${textOf(result).slice(0, 100)}`,
            };
        },
    }),

    book_write: defineSkill({
        id: 'book_write',
        description: '不支持：体层没有成书 GUI，无法写书名/作者；请改用告示牌或聊天。本技能不会调用任何写操作。',
        tags: ['book', 'write', '成书', '写书', 'unsupported'],
        risk: 'low',
        schema: {
            type: 'object',
            properties: {
                title: { type: 'string', description: '书名（仅用于报告，不会真的写入）' },
                author: { type: 'string' },
            },
            required: ['title'],
            additionalProperties: false,
        },
        precheck() {
            return '体层没有成书 GUI，无法写书名/作者；改用告示牌（sign_place）或聊天，不要执行 book_write';
        },
        async run(ctx, args) {
            const title = String(args?.title || '').trim();
            return {
                text: `体层无成书 GUI，无法写入成书《${title || '(未命名)'}》；请改用告示牌（place_block + use_on_block）或聊天记录。`,
                unsupported: true,
            };
        },
        verify() {
            return {
                ok: false,
                reason: '体层无成书 GUI，没有可证伪的写入结果；请不要伪造成功，改用告示牌或聊天。',
            };
        },
    }),
};
