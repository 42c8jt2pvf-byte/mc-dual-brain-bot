// 热加载纯生存插件：shoot
//
// 体层没有 use_item 工具，弓/弩/三叉戟/盾牌只能通过 Mineflayer 原生 API
// 完成。这里不发明 bot.shoot()，只做三件确定性的事：
//   shoot   —— equip(hand) -> lookAt -> activateItem 蓄力 -> deactivateItem
//   trident —— equip(hand) -> activateItem -> 500ms -> deactivateItem
//   shield  —— equip(off-hand) -> activateItem(true) 持续 duration -> deactivateItem
//
// 找不到目标/没箭/没武器/体层不支持副手都返回中文原因，不抛异常；真正的
// 命中结论交给 brain 的 verify 看世界状态，插件只报告能确认的战果。

export const meta = {
    name: 'shoot',
    version: 1,
    description: '纯生存远程/防御插件：弓弩蓄力射击、投掷三叉戟、副手举盾格挡；支持 shoot/trident/shield 三种动作。',
};

const ARROW_RE = /^(arrow|spectral_arrow|tipped_arrow)$/;
const BOW_CHARGE_MS = 1000;
const CROSSBOW_CHARGE_MS = 1250;
const TRIDENT_CHARGE_MS = 500;
const ARROW_FLIGHT_MS = 150;
const MAX_TARGET_DIST = 32;

const sleep = (ms) => new Promise(r => setTimeout(r, Math.max(0, Number(ms) || 0)));

function baseName(name) {
    return String(name || '').toLowerCase().replace(/^minecraft:/, '');
}

/** 允许传 bot.inventory、items() 数组或纯 {name: count} 映射。 */
function toItemList(inventory) {
    if (!inventory) return [];
    if (Array.isArray(inventory)) return inventory;
    if (typeof inventory.items === 'function') {
        try { return inventory.items() || []; } catch { return []; }
    }
    if (Array.isArray(inventory.items)) return inventory.items;
    if (typeof inventory === 'object') {
        return Object.entries(inventory)
            .filter(([, count]) => typeof count === 'number')
            .map(([name, count]) => ({ name, count }));
    }
    return [];
}

/** 射击次数收敛到 1..10，默认 1。 */
export function clampCount(value, min = 1, max = 10) {
    const n = Math.round(Number(value));
    if (!Number.isFinite(n)) return min;
    return Math.max(min, Math.min(max, n));
}

/** 从背包挑远程武器；显式 preferred 时没有就返回 null，否则弓优先、弩其次。 */
export function pickWeapon(inventory, preferred) {
    const items = toItemList(inventory);
    const find = (name) => items.find(item =>
        baseName(item?.name) === name && Number(item?.count ?? 1) > 0) || null;
    const pref = String(preferred || '').toLowerCase();
    if (pref === 'bow' || pref === 'crossbow') return find(pref);
    return find('bow') || find('crossbow') || null;
}

function isArrow(item) {
    return ARROW_RE.test(baseName(item?.name));
}

function countArrows(items) {
    return items.filter(isArrow).reduce((sum, item) => sum + Math.max(0, Number(item?.count) || 0), 0);
}

function chargeMs(weaponName) {
    return baseName(weaponName) === 'crossbow' ? CROSSBOW_CHARGE_MS : BOW_CHARGE_MS;
}

function distanceBetween(bot, entity) {
    const a = bot?.entity?.position;
    const b = entity?.position;
    if (!a || !b) return 0;
    if (typeof b.distanceTo === 'function') {
        try { return b.distanceTo(a); } catch {}
    }
    if (typeof a.distanceTo === 'function') {
        try { return a.distanceTo(b); } catch {}
    }
    return Math.hypot(
        Number(a.x || 0) - Number(b.x || 0),
        Number(a.y || 0) - Number(b.y || 0),
        Number(a.z || 0) - Number(b.z || 0),
    );
}

function findTarget(bot, target) {
    const want = baseName(target);
    if (!want) return null;
    const match = (e) => Boolean(e) && (baseName(e.name) === want || baseName(e.type) === want);
    if (typeof bot?.nearestEntity === 'function') {
        try {
            const found = bot.nearestEntity(match);
            if (found) return found;
        } catch {}
    }
    return Object.values(bot?.entities || {})
        .filter(match)
        .sort((a, b) => distanceBetween(bot, a) - distanceBetween(bot, b))[0] || null;
}

function entityById(bot, id) {
    if (id === undefined || id === null) return null;
    const map = bot?.entities;
    if (!map) return null;
    if (map[id]) return map[id];
    return Object.values(map).find(e => e?.id === id) || null;
}

function healthOf(entity) {
    const h = Number(entity?.health);
    return Number.isFinite(h) ? h : null;
}

function cancelled(ctx) {
    return Boolean(ctx?.signal?.isCancelled);
}

async function aimAt(bot, target) {
    const p = target?.position;
    let aim = p;
    try {
        const height = Number(target?.height);
        if (typeof p?.offset === 'function') {
            aim = p.offset(0, (Number.isFinite(height) && height > 0 ? height : 1.8) * 0.8, 0);
        }
    } catch {}
    await bot.lookAt(aim);
}

function durationOf(value) {
    const n = Math.round(Number(value));
    if (!Number.isFinite(n)) return 2000;
    return Math.max(500, Math.min(5000, n));
}

async function doShoot(bot, params, ctx) {
    const targetName = String(params.target ?? params.entity_type ?? '').trim();
    if (!targetName) return 'shoot 缺少目标 target（例如 zombie），未射击。';

    const pref = String(params.weapon || '').toLowerCase();
    if (pref && pref !== 'bow' && pref !== 'crossbow') {
        return `不支持的 weapon=${params.weapon}，shoot 只能用 bow 或 crossbow。`;
    }

    const items = toItemList(bot?.inventory);
    const weapon = pickWeapon(items, pref);
    if (!weapon) {
        const what = pref ? `${pref}（背包里没有）` : '弓或弩';
        return `背包里没有${what}，无法射击。`;
    }
    const arrows = countArrows(items);
    if (arrows <= 0) return `背包里没有箭，无法用 ${baseName(weapon.name)} 射击。`;

    const count = clampCount(params.count);
    const target = findTarget(bot, targetName);
    if (!target) return `附近没有找到 ${targetName}，未射击。`;
    if (distanceBetween(bot, target) > MAX_TARGET_DIST) {
        return `${targetName} 距离超过 ${MAX_TARGET_DIST} 格，超出射击范围，未射击。`;
    }
    if (typeof bot.equip !== 'function') return '当前体层不支持 equip，无法装备远程武器。';
    if (typeof bot.lookAt !== 'function') return '当前体层不支持 lookAt，无法瞄准目标。';
    if (typeof bot.activateItem !== 'function' || typeof bot.deactivateItem !== 'function') {
        return '当前体层不支持 activateItem/deactivateItem，无法蓄力射击。';
    }

    const wait = typeof ctx?.sleep === 'function' ? ctx.sleep : sleep;
    const weaponName = baseName(weapon.name);
    await bot.equip(weapon, 'hand');

    let shots = 0;
    let hits = 0;
    let kills = 0;
    let vanished = 0;

    for (let i = 0; i < count; i += 1) {
        if (cancelled(ctx)) break;
        const current = findTarget(bot, targetName);
        if (!current) {
            if (i === 0) return `附近没有找到 ${targetName}，未射击。`;
            vanished += 1;
            break;
        }

        await aimAt(bot, current);
        const beforeHp = healthOf(current);
        const id = current.id;
        bot.activateItem();
        await wait(chargeMs(weaponName));
        bot.deactivateItem();
        shots += 1;

        // 箭有飞行时间，等一小会儿再看目标血量/存活；不把「射出」当成「命中」。
        await wait(ARROW_FLIGHT_MS);
        const after = entityById(bot, id);
        if (!after) {
            vanished += 1;
            break;
        }
        const afterHp = healthOf(after);
        if (beforeHp !== null && afterHp !== null && afterHp < beforeHp) {
            hits += 1;
            if (afterHp <= 0) {
                kills += 1;
                break;
            }
        }
    }

    const left = Math.max(0, arrows - shots);
    const parts = [`已向 ${targetName} 射箭 ${shots} 次（${weaponName}）`];
    if (hits > 0) parts.push(hits > 1 ? `确认命中 ${hits} 次` : '确认命中');
    if (kills > 0) parts.push(`击杀 ${kills} 个`);
    if (vanished > 0 && kills === 0) parts.push('目标已不在视野');
    if (shots === 0) parts.push('未射出箭（可能被中止）');
    parts.push(`剩余箭约 ${left} 支`);
    return `${parts.join('，')}。`;
}

async function doTrident(bot, params, ctx) {
    const items = toItemList(bot?.inventory);
    const trident = items.find(item => baseName(item?.name) === 'trident' && Number(item?.count ?? 1) > 0);
    if (!trident) return '背包里没有三叉戟，无法投掷。';

    const targetName = String(params.target ?? params.entity_type ?? '').trim();
    let target = null;
    if (targetName) {
        target = findTarget(bot, targetName);
        if (!target) return `附近没有找到 ${targetName}，未投掷三叉戟。`;
        if (typeof bot.lookAt !== 'function') return '当前体层不支持 lookAt，无法瞄准目标。';
        await aimAt(bot, target);
    }
    if (typeof bot.equip !== 'function') return '当前体层不支持 equip，无法装备三叉戟。';
    if (typeof bot.activateItem !== 'function' || typeof bot.deactivateItem !== 'function') {
        return '当前体层不支持 activateItem/deactivateItem，无法投掷三叉戟。';
    }

    const wait = typeof ctx?.sleep === 'function' ? ctx.sleep : sleep;
    await bot.equip(trident, 'hand');
    bot.activateItem();
    await wait(TRIDENT_CHARGE_MS);
    bot.deactivateItem();
    return targetName ? `已向 ${targetName} 投掷三叉戟。` : '已投掷三叉戟。';
}

async function doShield(bot, params, ctx) {
    const items = toItemList(bot?.inventory);
    const shield = items.find(item => baseName(item?.name) === 'shield' && Number(item?.count ?? 1) > 0);
    if (!shield) return '背包里没有盾牌，无法格挡。';
    if (typeof bot.equip !== 'function') return '当前体层不支持 equip，无法把盾牌放到副手。';

    const duration = durationOf(params.duration_ms);
    try {
        await bot.equip(shield, 'off-hand');
    } catch (err) {
        return `无法把盾牌装备到副手（当前体层/MC 版本可能不支持 off-hand）：${err?.message || err}，未格挡。`;
    }
    if (typeof bot.activateItem !== 'function' || typeof bot.deactivateItem !== 'function') {
        return '当前体层不支持 activateItem/deactivateItem，无法举盾格挡。';
    }

    const wait = typeof ctx?.sleep === 'function' ? ctx.sleep : sleep;
    try {
        bot.activateItem(true);
    } catch (err) {
        return `当前体层不支持副手举盾（activateItem(true)）：${err?.message || err}，未格挡。`;
    }
    try {
        await wait(duration);
    } finally {
        try { bot.deactivateItem(); } catch {}
    }
    return `已举盾格挡 ${duration} 毫秒。`;
}

export async function run(bot, params = {}, ctx = {}) {
    if (!bot) return 'shoot 插件没有拿到 bot 实例，未执行。';
    const action = String(params.action || 'shoot').toLowerCase();
    try {
        if (action === 'shoot') return await doShoot(bot, params, ctx);
        if (action === 'trident') return await doTrident(bot, params, ctx);
        if (action === 'shield') return await doShield(bot, params, ctx);
        return `未知动作 ${action}，shoot 插件只支持 shoot/trident/shield。`;
    } catch (err) {
        return `shoot 插件执行异常：${err?.message || err}`;
    }
}
