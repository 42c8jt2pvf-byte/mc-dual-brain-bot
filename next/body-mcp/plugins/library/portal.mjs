// portal —— 维度传送门热加载插件。
//
// kind: nether / end
//   下界：找 nether_portal 方块，走进门里等维度变化。
//   末地：找 end_portal / end_gateway，技能只负责走进去；
//         末影之眼和激活框架必须提前做好，这里不负责激活。
//
// 约束：
//   - 不用任何命令传送（禁止 /tp、/execute 等）；
//   - 最多等 15 秒（params.wait_ms 可缩短，仅供调试）；
//   - 没有门/维度没变都返回中文原因，不抛异常。

export const meta = {
    name: 'portal',
    version: 1,
    description: '维度传送门：走到下界门/末地门里并等待维度变化，参数 {kind: nether|end, x?, y?, z?, wait_ms?}',
};

const KIND_LABELS = { nether: '下界', end: '末地' };
const PORTAL_NAMES = {
    nether: ['nether_portal'],
    end: ['end_portal', 'end_gateway'],
};
const MAX_WAIT_MS = 15_000;

function clampInt(value, min, max, fallback) {
    const n = Math.round(Number(value));
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, n));
}

const sleep = (ms) => new Promise(r => setTimeout(r, Math.max(0, Number(ms) || 0)));

function dimensionOf(bot) {
    return String(bot?.game?.dimension || bot?.dimension || '').toLowerCase();
}

function isTargetDimension(kind, dimension) {
    const dim = String(dimension || '').toLowerCase();
    if (kind === 'nether') return /nether/.test(dim);
    // 原版维度 ID 是 minecraft:the_end；额外兼容只写 end 的测试/旧版本。
    return /the_end|(^|:)end$/.test(dim);
}

function matchesPortal(kind, block) {
    return Boolean(block?.name) && (PORTAL_NAMES[kind] || []).includes(block.name);
}

function vec(bot, x, y, z) {
    const origin = bot?.entity?.position;
    if (origin && typeof origin.offset === 'function') {
        return origin.offset(x - origin.x, y - origin.y, z - origin.z);
    }
    const Ctor = origin?.constructor;
    if (typeof Ctor === 'function' && Ctor !== Object) {
        try { return new Ctor(x, y, z); } catch {}
    }
    return { x, y, z };
}

function resolveTarget(bot, kind, params) {
    const label = KIND_LABELS[kind];
    const radius = clampInt(params.radius, 4, 64, 32);
    const hasCoords = params.x !== undefined && params.y !== undefined && params.z !== undefined;
    if (hasCoords) {
        const x = Math.floor(Number(params.x));
        const y = Math.floor(Number(params.y));
        const z = Math.floor(Number(params.z));
        let block = null;
        try { block = bot.blockAt(vec(bot, x, y, z)); } catch {}
        if (!block) return { error: `坐标 (${x},${y},${z}) 未加载，无法确认${label}传送门。` };
        if (!matchesPortal(kind, block)) {
            const need = kind === 'nether' ? 'nether_portal' : 'end_portal/end_gateway';
            return { error: `坐标 (${x},${y},${z}) 是 ${block.name}，不是${label}传送门（${need}）。` };
        }
        return { block };
    }
    if (typeof bot.findBlock !== 'function') return { error: '体层没有 findBlock，无法寻找传送门。' };
    const block = bot.findBlock({
        matching: b => matchesPortal(kind, b),
        maxDistance: radius,
    });
    if (!block) {
        return {
            error: kind === 'nether'
                ? `附近 ${radius} 格内未找到下界传送门（nether_portal）；需要先用黑曜石框架+打火石点燃。`
                : `附近 ${radius} 格内未找到末地传送门（end_portal）；需要先集齐末影之眼激活框架。`,
        };
    }
    return { block };
}

async function withTimeout(promise, ms, label) {
    let timer = null;
    try {
        return await Promise.race([
            promise,
            new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error(`${label}超时（${ms}ms）`)), ms);
            }),
        ]);
    } finally {
        if (timer) clearTimeout(timer);
    }
}

function center(point) {
    if (point && typeof point.offset === 'function') return point.offset(0.5, 0.1, 0.5);
    return { x: Number(point?.x ?? 0) + 0.5, y: Number(point?.y ?? 0) + 0.1, z: Number(point?.z ?? 0) + 0.5 };
}

async function lookAtBlock(bot, block) {
    if (typeof bot.lookAt !== 'function' || !block?.position) return;
    try { await bot.lookAt(center(block.position)); } catch {}
}

async function waitForDimension(bot, kind, deadline) {
    while (Date.now() < deadline) {
        if (isTargetDimension(kind, dimensionOf(bot))) return true;
        await sleep(200);
    }
    return isTargetDimension(kind, dimensionOf(bot));
}

/** 优先用 pathfinder 精确走到门里；失败时返回原因，由调用方退回控制状态。 */
async function tryPathfinder(bot, block, deadline) {
    const p = block?.position;
    if (!p) return { ok: false, reason: '传送门方块没有坐标。' };
    try {
        const mod = await import('mineflayer-pathfinder');
        const goals = mod?.goals || mod?.default?.goals;
        if (!bot.pathfinder?.goto || !goals?.GoalBlock) {
            return { ok: false, reason: '没有可用的 mineflayer-pathfinder' };
        }
        const budget = Math.max(1000, Math.min(10_000, deadline - Date.now()));
        await withTimeout(bot.pathfinder.goto(new goals.GoalBlock(p.x, p.y, p.z)), budget, '走进传送门');
        return { ok: true };
    } catch (err) {
        return { ok: false, reason: `寻路进入失败：${err?.message || err}` };
    }
}

/** 没有 pathfinder 时的兜底：朝传送门看并按住前进，直到维度变化或超时。 */
async function walkWithControls(bot, block, kind, deadline) {
    if (typeof bot.setControlState !== 'function') return false;
    await lookAtBlock(bot, block);
    let forward = false;
    try {
        bot.setControlState('forward', true);
        forward = true;
        while (Date.now() < deadline) {
            if (isTargetDimension(kind, dimensionOf(bot))) return true;
            await lookAtBlock(bot, block);
            await sleep(200);
        }
        return isTargetDimension(kind, dimensionOf(bot));
    } finally {
        if (forward) {
            try { bot.setControlState('forward', false); } catch {}
        }
        try { bot.setControlState('jump', false); } catch {}
    }
}

export async function run(bot, params = {}, ctx = {}) {
    try {
        const kind = String(params.kind || 'nether').toLowerCase();
        if (!KIND_LABELS[kind]) {
            return `未知传送门类型：${params.kind}（支持 nether / end）。`;
        }
        const label = KIND_LABELS[kind];
        const waitMs = clampInt(params.wait_ms, 1000, MAX_WAIT_MS, MAX_WAIT_MS);
        const dimBefore = dimensionOf(bot);
        if (isTargetDimension(kind, dimBefore)) {
            return `已经在${label}（维度 ${dimBefore}），无需再找传送门。`;
        }

        const target = resolveTarget(bot, kind, params);
        if (target.error) return target.error;
        const block = target.block;
        const p = block.position || {};
        const at = `(${Math.round(Number(p.x) || 0)},${Math.round(Number(p.y) || 0)},${Math.round(Number(p.z) || 0)})`;
        const deadline = Date.now() + waitMs;

        const path = await tryPathfinder(bot, block, deadline);
        if (path.ok) {
            await waitForDimension(bot, kind, deadline);
        } else {
            const arrived = await walkWithControls(bot, block, kind, deadline);
            if (!arrived) {
                // 控制状态也没能进去：把两条原因都带上，方便排查。
                ctx?.log?.(`[portal] ${path.reason || '控制状态进入失败'}`);
            }
        }

        const dimAfter = dimensionOf(bot);
        if (isTargetDimension(kind, dimAfter)) {
            return `已进入${label}（维度 ${dimAfter}）。`;
        }
        const route = path.ok ? '' : `；${path.reason}`;
        return `已走到${label}传送门 ${at}，但 ${Math.round(waitMs / 1000)} 秒内维度没有变化（仍是 ${dimAfter || '未知'}）${route}`;
    } catch (err) {
        return `传送门操作失败：${err?.message || err}`;
    }
}

export function dispose() {}
