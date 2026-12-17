// vehicle —— 载具/骑乘热加载插件。
//
// kind: boat / minecart / horse / pig / strider
// action: place / board / travel / dismount
//
// 设计要点：
//   - 不依赖 mineflayer-pathfinder，也不依赖未安装的 mineflayer-boat：
//     travel 只用 lookAt + setControlState('forward') 驾驶，超时/到点就停。
//   - 船放在水面、矿车放在铁轨上：优先 bot.activateItem()（手持载具右键），
//     没有该 API 时退回 bot.placeBlock。
//   - 马/猪/炽足兽需要鞍；猪/炽足兽还需要对应的钓竿才能控制方向，
//     缺料直接返回明确原因，不假装骑乘成功。
//   - 所有失败返回中文字符串，不抛异常。

export const meta = {
    name: 'vehicle',
    version: 1,
    description: '载具与骑乘：船/矿车放置、上船、短途驾驶、下船；马/猪/炽足兽骑乘，参数 {kind, action, x?, y?, z?, place?}',
};

const LABELS = {
    boat: '船',
    minecart: '矿车',
    horse: '马',
    pig: '猪',
    strider: '炽足兽',
};

const CONTROL_ITEM = {
    pig: 'carrot_on_a_stick',
    strider: 'warped_fungus_on_a_stick',
};

function clampInt(value, min, max, fallback) {
    const n = Math.round(Number(value));
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, n));
}

const sleep = (ms) => new Promise(r => setTimeout(r, Math.max(0, Number(ms) || 0)));

function isRiding(bot) {
    return Boolean(bot?.vehicle || bot?.entity?.vehicle);
}

function entityDistance(bot, entity) {
    try { return bot.entity.position.distanceTo(entity.position); } catch { return 999; }
}

/** kind -> 实体名匹配。导出给测试直接核对。 */
export function matchesVehicleKind(kind, name) {
    const n = String(name || '').toLowerCase();
    switch (String(kind || '').toLowerCase()) {
        case 'boat': return /(^|_)boat$/.test(n) || /raft$/.test(n);
        case 'minecart': return /minecart$/.test(n);
        case 'horse': return /^(horse|donkey|mule|skeleton_horse|zombie_horse)$/.test(n);
        case 'pig': return n === 'pig';
        case 'strider': return n === 'strider';
        default: return false;
    }
}

function entityObjects(bot) {
    const all = bot?.entities;
    if (!all) return [];
    if (typeof all.values === 'function' && !Array.isArray(all)) return [...all.values()];
    return Object.values(all);
}

function findEntity(bot, kind, radius) {
    let best = null;
    for (const entity of entityObjects(bot)) {
        if (!entity || entity === bot.entity || !entity.position) continue;
        if (!matchesVehicleKind(kind, entity.name || entity.username)) continue;
        const dist = entityDistance(bot, entity);
        if (dist <= radius && (!best || dist < best.dist)) best = { entity, dist };
    }
    if (!best && typeof bot.nearestEntity === 'function') {
        try {
            const entity = bot.nearestEntity(e => {
                if (!e || !e.position) return false;
                if (!matchesVehicleKind(kind, e.name || e.username)) return false;
                return entityDistance(bot, e) <= radius;
            });
            if (entity) best = { entity, dist: entityDistance(bot, entity) };
        } catch {}
    }
    return best;
}

function inventoryItems(bot) {
    try { return bot.inventory?.items?.() || []; } catch { return []; }
}

function findItemByName(bot, name) {
    return inventoryItems(bot).find(it => it && it.name === name) || null;
}

function findItemByRe(bot, re) {
    return inventoryItems(bot).find(it => it && re.test(it.name)) || null;
}

function hasItem(bot, name) {
    return inventoryItems(bot).some(it => it && it.name === name);
}

async function equipHand(bot, item) {
    if (!item || typeof bot.equip !== 'function') return false;
    try {
        await bot.equip(item, 'hand');
        return true;
    } catch {
        return false;
    }
}

function center(point) {
    if (point && typeof point.offset === 'function') return point.offset(0.5, 0.2, 0.5);
    return { x: Number(point?.x ?? 0) + 0.5, y: Number(point?.y ?? 0) + 0.2, z: Number(point?.z ?? 0) + 0.5 };
}

async function lookAtPoint(bot, point) {
    if (typeof bot.lookAt !== 'function') return;
    try { await bot.lookAt(center(point)); } catch {}
}

function vec3Like(bot, x, y, z) {
    const origin = bot?.entity?.position;
    const Ctor = origin?.constructor;
    if (typeof Ctor === 'function' && Ctor !== Object) {
        try { return new Ctor(x, y, z); } catch {}
    }
    return { x, y, z };
}

async function tryPlaceAt(bot, block) {
    if (typeof bot.activateItem === 'function') {
        try {
            await bot.activateItem();
            return true;
        } catch {}
    }
    if (typeof bot.placeBlock === 'function' && block?.position) {
        try {
            const below = typeof block.position.offset === 'function'
                ? block.position.offset(0, -1, 0)
                : { x: block.position.x, y: block.position.y - 1, z: block.position.z };
            const ref = typeof bot.blockAt === 'function' ? bot.blockAt(below) : null;
            if (!ref) return false;
            await bot.placeBlock(ref, vec3Like(bot, 0, 1, 0));
            return true;
        } catch {}
    }
    return false;
}

async function waitForVehicleEntity(bot, kind, prefix) {
    const label = LABELS[kind] || kind;
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
        const found = findEntity(bot, kind, 5);
        if (found) return `${prefix}，并检测到 ${found.entity.name}。`;
        await sleep(200);
    }
    return `${prefix}，但 3 秒内没检测到${label}实体；可能被水冲走或放置被服务端拒绝。`;
}

async function placeVehicle(bot, kind, params) {
    const radius = clampInt(params.radius, 3, 16, 8);
    if (kind === 'boat') {
        const water = typeof bot.findBlock === 'function'
            ? bot.findBlock({
                matching: b => b && (b.name === 'water' || b.name === 'flowing_water'),
                maxDistance: radius,
            })
            : null;
        if (!water) return `附近 ${radius} 格内没有水面，无法放置船。`;
        const item = findItemByRe(bot, /(^|_)boat$|raft$/);
        if (!item) return '背包里没有船（boat 或 *_boat），无法放置。';
        await equipHand(bot, item);
        await lookAtPoint(bot, water.position);
        if (!await tryPlaceAt(bot, water)) return '附近有水面，但体层没有 activateItem/placeBlock，无法放置船。';
        const at = `${Math.round(Number(water.position?.x) || 0)},${Math.round(Number(water.position?.y) || 0)},${Math.round(Number(water.position?.z) || 0)}`;
        return await waitForVehicleEntity(bot, kind, `已在水面 (${at}) 放置船`);
    }
    if (kind === 'minecart') {
        const rail = typeof bot.findBlock === 'function'
            ? bot.findBlock({
                matching: b => b && /rail$/.test(b.name),
                maxDistance: radius,
            })
            : null;
        if (!rail) return `附近 ${radius} 格内没有铁轨，无法放置矿车。`;
        const item = findItemByRe(bot, /minecart$/);
        if (!item) return '背包里没有矿车（minecart），无法放置。';
        await equipHand(bot, item);
        await lookAtPoint(bot, rail.position);
        if (!await tryPlaceAt(bot, rail)) return '附近有铁轨，但体层没有 activateItem/placeBlock，无法放置矿车。';
        const at = `${Math.round(Number(rail.position?.x) || 0)},${Math.round(Number(rail.position?.y) || 0)},${Math.round(Number(rail.position?.z) || 0)}`;
        return await waitForVehicleEntity(bot, kind, `已在铁轨 (${at}) 放置矿车`);
    }
    return `${LABELS[kind]}不能用 place；请先找到实体再 board。`;
}

async function mountEntity(bot, entity) {
    if (typeof bot.mount === 'function') {
        await bot.mount(entity);
        return true;
    }
    if (typeof bot.activateEntity === 'function') {
        await bot.activateEntity(entity);
        return true;
    }
    return false;
}

async function waitUntilRiding(bot, ms = 2000) {
    if (isRiding(bot)) return true;
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
        await sleep(150);
        if (isRiding(bot)) return true;
    }
    return isRiding(bot);
}

async function boardVehicle(bot, kind, params) {
    const label = LABELS[kind] || kind;
    if (isRiding(bot)) return `已经骑乘在${label}上。`;
    const radius = clampInt(params.radius, 3, 32, 8);
    const found = findEntity(bot, kind, radius);
    if (!found) return `附近 ${radius} 格内没有可乘坐的${label}。`;
    const entity = found.entity;

    if (kind === 'horse') {
        const saddled = Boolean(entity.saddled);
        if (!saddled && !hasItem(bot, 'saddle')) {
            return '没有鞍（saddle），无法骑乘马；先找到/合成鞍。';
        }
        if (!saddled) {
            await equipHand(bot, findItemByName(bot, 'saddle'));
            try { if (typeof bot.useOn === 'function') await bot.useOn(entity); } catch {}
        }
    }

    if (kind === 'pig' || kind === 'strider') {
        const tack = CONTROL_ITEM[kind];
        if (!entity.saddled && !hasItem(bot, 'saddle')) {
            return `没有鞍（saddle），无法骑乘${label}；先给${label}装鞍。`;
        }
        if (!hasItem(bot, tack)) {
            return kind === 'pig'
                ? '没有胡萝卜钓竿（carrot_on_a_stick），骑猪无法控制方向。'
                : '没有诡异菌钓竿（warped_fungus_on_a_stick），骑炽足兽无法控制方向。';
        }
        if (!entity.saddled) {
            await equipHand(bot, findItemByName(bot, 'saddle'));
            try { if (typeof bot.useOn === 'function') await bot.useOn(entity); } catch {}
        }
        await equipHand(bot, findItemByName(bot, tack));
    }

    let mounted = false;
    try {
        mounted = await mountEntity(bot, entity);
    } catch (err) {
        return `上${label}失败：${err?.message || err}`;
    }
    if (!mounted) return `体层没有 mount/activateEntity，无法上${label}。`;
    const riding = await waitUntilRiding(bot);
    if (!riding) return `已尝试上${label}，但 2 秒内身体没有进入骑乘状态（可能被拒绝）。`;
    return `已上${label}（${entity.name || entity.username || kind}）。`;
}

async function travel(bot, kind, params, ctx) {
    const label = LABELS[kind] || kind;
    const x = Number(params.x);
    const y = Number(params.y);
    const z = Number(params.z);
    if (![x, y, z].every(Number.isFinite)) return `${label} travel 需要目标坐标 x/y/z。`;

    let placeNote = '';
    if (!isRiding(bot)) {
        if (params.place === true) {
            placeNote = await placeVehicle(bot, kind, params);
        }
        const boarded = await boardVehicle(bot, kind, params);
        if (!isRiding(bot)) return [placeNote, boarded].filter(Boolean).join('；');
    }

    if (kind === 'pig' || kind === 'strider') {
        const tack = CONTROL_ITEM[kind];
        const item = findItemByName(bot, tack);
        if (!item) {
            return `没有${kind === 'pig' ? '胡萝卜钓竿' : '诡异菌钓竿'}（${tack}），无法驾驶${label}。`;
        }
        await equipHand(bot, item);
    }

    const timeoutMs = clampInt(params.timeout_ms, 3000, 60_000, 20_000);
    const deadline = Date.now() + timeoutMs;
    let arrived = false;
    let aborted = false;
    let lastJump = 0;

    try {
        await lookAtPoint(bot, { x, y, z });
        if (typeof bot.setControlState === 'function') bot.setControlState('forward', true);
        if (kind === 'pig' || kind === 'strider') {
            // 钓竿需要“使用”一次才会给猪/炽足兽加速；失败不影响基本前进。
            try { await bot.activateItem?.(); } catch {}
        }
        while (Date.now() < deadline) {
            if (ctx?.signal?.isCancelled) {
                aborted = true;
                break;
            }
            const me = bot.entity?.position;
            if (!me) break;
            const left = Math.hypot(me.x - x, me.y - y, me.z - z);
            if (left <= 2) {
                arrived = true;
                break;
            }
            await lookAtPoint(bot, { x, y, z });
            if (kind === 'horse' && typeof bot.setControlState === 'function' && Date.now() - lastJump > 900) {
                lastJump = Date.now();
                bot.setControlState('jump', true);
                await sleep(120);
                bot.setControlState('jump', false);
            }
            await sleep(250);
        }
    } finally {
        if (typeof bot.setControlState === 'function') {
            for (const state of ['forward', 'jump', 'sprint']) {
                try { bot.setControlState(state, false); } catch {}
            }
        }
    }

    if (arrived) return `已到达 (${x},${y},${z}) 附近。`;
    const me = bot.entity?.position;
    const left = me ? Math.hypot(me.x - x, me.y - y, me.z - z) : NaN;
    if (aborted) return `驾驶${label}被中止，距目标 ${Number.isFinite(left) ? left.toFixed(1) : '?'} 格。`;
    return `驾驶${label}超时（${Math.round(timeoutMs / 1000)} 秒），距目标 ${Number.isFinite(left) ? left.toFixed(1) : '?'} 格。`;
}

async function dismountVehicle(bot, kind) {
    const label = LABELS[kind] || kind;
    if (!isRiding(bot)) return `当前没有骑乘${label}。`;
    if (typeof bot.dismount === 'function') {
        await bot.dismount();
        return `已从${label}上下来。`;
    }
    const vehicle = bot.vehicle || bot.entity?.vehicle;
    if (vehicle && typeof vehicle.dismount === 'function') {
        await vehicle.dismount();
        return `已从${label}上下来。`;
    }
    return `体层没有 dismount，无法从${label}下来。`;
}

export async function run(bot, params = {}, ctx = {}) {
    try {
        const kind = String(params.kind || 'boat').toLowerCase();
        if (!LABELS[kind]) {
            return `未知载具类型：${params.kind}（支持 ${Object.keys(LABELS).join(' / ')}）。`;
        }
        const action = String(params.action || 'board').toLowerCase();
        switch (action) {
            case 'place':
                return await placeVehicle(bot, kind, params);
            case 'board':
                return await boardVehicle(bot, kind, params);
            case 'travel':
                return await travel(bot, kind, params, ctx);
            case 'dismount':
                return await dismountVehicle(bot, kind);
            default:
                return `未知载具动作：${action}（支持 place / board / travel / dismount）。`;
        }
    } catch (err) {
        return `载具操作失败：${err?.message || err}`;
    }
}

export function dispose() {}
