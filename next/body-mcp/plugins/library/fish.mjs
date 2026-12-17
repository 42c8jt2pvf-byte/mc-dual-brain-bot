// 热加载钓鱼插件（body-mcp plugins/library/fish.mjs）。
//
// mineflayer 4.39 自带 fishing 插件，已经暴露 bot.fish()：它内部负责装备鱼竿、
// 抛竿、等待 fish 事件和收杆。这里不再自己 activateItem，也不监听 bot.fish
// 事件，避免和自带状态机抢同一个钩子。插件只做四件事：
//   1. 参数钳制（count 1..5，radius 4..32）；
//   2. 找附近水面并走到 3 格内（有 pathfinder 用 pathfinder，没有就短距离挪）；
//   3. 循环 await bot.fish()，每次之间停 800ms；
//   4. 超时/断线/异常都收杆并返回中文原因，不吞异常。
//
// 纯函数 pickWaterBlock / clampParams 单独导出，便于测试。

export const meta = {
    name: 'fish',
    version: 1,
    description: '自动钓鱼：找水面、走到岸边、装备鱼竿并用 bot.fish() 循环，支持 {count:1-5, radius:4-32}',
};

const CAST_TIMEOUT_MS = 30000;   // 单次等待上钩的上限（bot.fish 自己也可能 reject）
const RETRY_DELAY_MS = 800;      // 钓到一条后稍等再抛下一次
const NEAR_WATER = 3;            // 离水面多少格内可以下竿
const WATER_NAMES = new Set(['water', 'flowing_water']);

function clampInt(value, min, max, fallback) {
    const n = Math.round(Number(value));
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, n));
}

const sleep = (ms) => new Promise(r => setTimeout(r, Math.max(0, Number(ms) || 0)));

/** 参数钳制：非法值回到默认 1 / 16，超出范围截断。 */
export function clampParams(params = {}) {
    const p = params && typeof params === 'object' ? params : {};
    return {
        count: clampInt(p.count, 1, 5, 1),
        radius: clampInt(p.radius, 4, 32, 16),
    };
}

/**
 * 从方块列表里挑一格可下竿的水面：同一水柱里 y 最高的那格才是水面；
 * 同高度时优先水源（water）而不是流动水。没有水返回 null。
 */
export function pickWaterBlock(blocks) {
    const list = (Array.isArray(blocks) ? blocks : [])
        .filter(b => b && b.position && WATER_NAMES.has(b.name));
    if (!list.length) return null;
    return list.reduce((best, b) => {
        if (b.position.y > best.position.y) return b;
        if (b.position.y === best.position.y && best.name !== 'water' && b.name === 'water') return b;
        return best;
    }, list[0]);
}

function isWater(name) {
    return WATER_NAMES.has(String(name || ''));
}

function distance(a, b) {
    if (a && typeof a.distanceTo === 'function') return a.distanceTo(b);
    return Math.hypot(
        Number(a?.x || 0) - Number(b?.x || 0),
        Number(a?.y || 0) - Number(b?.y || 0),
        Number(a?.z || 0) - Number(b?.z || 0),
    );
}

/** 兼容真实 Vec3 和测试里的普通对象。 */
function offsetPos(p, dx, dy, dz) {
    if (p && typeof p.offset === 'function') return p.offset(dx, dy, dz);
    return { x: Number(p?.x || 0) + dx, y: Number(p?.y || 0) + dy, z: Number(p?.z || 0) + dz };
}

function findRod(bot) {
    try {
        const items = typeof bot.inventory?.items === 'function' ? bot.inventory.items() : [];
        return (items || []).find(i => i && i.name === 'fishing_rod') || null;
    } catch {
        return null;
    }
}

/** 找附近水面方块：优先 findBlocks（拿多个候选），退回 findBlock。 */
function findWaterBlocks(bot, radius) {
    const matching = b => isWater(b?.name);
    const out = [];
    if (typeof bot.findBlocks === 'function') {
        let positions = [];
        try {
            positions = bot.findBlocks({ matching, maxDistance: radius, count: 32 }) || [];
        } catch {
            positions = [];
        }
        for (const p of positions) {
            try {
                const b = typeof bot.blockAt === 'function' ? bot.blockAt(p) : null;
                if (b) out.push(b);
            } catch {}
        }
    }
    if (!out.length && typeof bot.findBlock === 'function') {
        try {
            const b = bot.findBlock({ matching, maxDistance: radius });
            if (b) out.push(b);
        } catch {}
    }
    return out;
}

/** 过滤掉上表面还是水的格子（水下格不能下竿）。 */
function surfaceBlocks(bot, blocks) {
    const out = [];
    for (const b of blocks) {
        let above = null;
        try {
            above = typeof bot.blockAt === 'function' ? bot.blockAt(offsetPos(b.position, 0, 1, 0)) : null;
        } catch {}
        if (!above || !isWater(above.name)) out.push(b);
    }
    return out;
}

async function loadGoalNear() {
    try {
        const mod = await import('mineflayer-pathfinder');
        return mod?.goals?.GoalNear || null;
    } catch {
        return null;
    }
}

async function reelIn(bot) {
    try {
        if (typeof bot.deactivateItem === 'function') await bot.deactivateItem();
    } catch {}
}

/**
 * 走到水面 NEAR_WATER 格内。有 pathfinder 就用 GoalNear；没有 pathfinder
 * 只做一次短距离前挪，仍然太远就诚实失败，不盲目下水。
 */
async function approachWater(bot, target) {
    const dist = () => distance(bot.entity.position, target);
    if (dist() <= NEAR_WATER) return { ok: true, how: 'already-near' };

    if (bot.pathfinder && typeof bot.pathfinder.goto === 'function') {
        const GoalNear = await loadGoalNear();
        if (!GoalNear) {
            return { ok: false, reason: 'bot.pathfinder 在，但拿不到 mineflayer-pathfinder 的 GoalNear，无法安全走到水边' };
        }
        try {
            await bot.pathfinder.goto(new GoalNear(target.x, target.y, target.z, NEAR_WATER));
        } catch (err) {
            return { ok: false, reason: `走到水边失败：${err?.message || err}` };
        }
        if (dist() <= NEAR_WATER + 1) return { ok: true, how: 'pathfinder' };
        return { ok: false, reason: `寻路结束但仍离水面 ${dist().toFixed(1)} 格` };
    }

    if (typeof bot.lookAt === 'function' && typeof bot.setControlState === 'function') {
        const p = bot.entity.position;
        const d = Math.max(dist(), 0.001);
        try {
            await bot.lookAt(offsetPos(p, (target.x - p.x) / d * 2, 0, (target.z - p.z) / d * 2), true);
            bot.setControlState('forward', true);
            await sleep(700);
        } finally {
            try {
                bot.setControlState('forward', false);
            } catch {}
        }
        if (dist() <= NEAR_WATER + 1) return { ok: true, how: 'short-walk' };
        return { ok: false, reason: `没有 pathfinder，只走近了一段，仍离水面 ${dist().toFixed(1)} 格` };
    }

    return { ok: false, reason: '没有 pathfinder，也不会短距离移动，走不到水边' };
}

/** 给 bot.fish() 套一层超时；超时后由调用方收杆。 */
function withTimeout(fn, ms, message) {
    let timer = null;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms);
    });
    return Promise.race([Promise.resolve().then(fn), timeout])
        .finally(() => {
            if (timer) clearTimeout(timer);
        });
}

export async function run(bot, params = {}, ctx = {}) {
    if (!bot || !bot.entity || !bot.entity.position) {
        return '钓鱼失败：body 未连接，拿不到玩家位置。';
    }
    const { count, radius } = clampParams(params);

    const rod = findRod(bot);
    if (!rod) return '钓鱼失败：背包里没有鱼竿（fishing_rod），先合成一根再钓。';
    if (typeof bot.fish !== 'function') {
        return '钓鱼失败：当前 mineflayer 没有 bot.fish()（fishing 插件未启用），不能安全抛竿。';
    }

    const blocks = findWaterBlocks(bot, radius);
    if (!blocks.length) return `钓鱼失败：附近 ${radius} 格没有水面，换个靠近水的位置再钓。`;
    const water = pickWaterBlock(surfaceBlocks(bot, blocks));
    if (!water) return `钓鱼失败：附近 ${radius} 格没有可下竿的水面（只有水下格或流动水）。`;

    const approach = await approachWater(bot, water.position);
    if (!approach.ok) return `钓鱼失败：${approach.reason}`;

    try {
        await bot.lookAt(offsetPos(water.position, 0.5, 1.2, 0.5), true);
    } catch {}
    try {
        await bot.equip(rod, 'hand');
    } catch (err) {
        return `钓鱼失败：装备鱼竿失败：${err?.message || err}`;
    }

    let caught = 0;
    const notes = [];
    for (let i = 0; i < count; i++) {
        if (ctx?.signal?.isCancelled) {
            await reelIn(bot);
            notes.push('动作被 stop_action 取消');
            break;
        }
        try {
            await withTimeout(() => bot.fish(), CAST_TIMEOUT_MS, '等待鱼上钩超时（30 秒）');
            caught += 1;
        } catch (err) {
            await reelIn(bot);
            notes.push(err?.message || String(err) || '钓鱼异常');
            break;
        }
        if (caught < count) await sleep(RETRY_DELAY_MS);
    }

    if (caught >= count) return `已钓到 ${caught} 条鱼。`;
    if (caught > 0) {
        return `已钓到 ${caught} 条鱼（目标 ${count}，${notes[0] || '中途停止'}，已收杆）。`;
    }
    return `钓鱼失败：${notes[0] || '一条也没钓到'}（已收杆）。`;
}
