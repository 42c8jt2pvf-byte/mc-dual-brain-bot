// container —— 通用容器热加载插件。
//
// 覆盖原版常见容器：潜影盒（含 16 色）、末影箱、漏斗、投掷器、发射器、
// 箱子/陷阱箱、木桶。动作：list / withdraw / deposit / transfer / dispense / sort。
//
// 约定：
//   - kind=hopper/dropper 的 transfer 用 direction 表达方向：
//       in  = 把背包物品放进容器（背包减少）
//       out = 从容器取出物品（背包增加）
//   - kind=sort 等价于「找最近箱子并整理背包杂物」。
//   - 所有失败都返回中文原因字符串，不抛异常（body 的 use_plugin 直接展示）。
//   - 优先用 window.deposit / window.withdraw；窗口没有这两个方法时退回
//     bot.clickWindow 的 shift-click（整组移动）。

const KEEP_RE = /(_pickaxe|_axe|_shovel|_hoe|_sword|_helmet|_chestplate|_leggings|_boots|^bow$|_bow$|crossbow|shield|arrow|torch|lantern|bread|cooked_|beef|porkchop|mutton|chicken|cod$|salmon|apple|carrot|potato|beetroot|melon_slice|sweet_berries|glow_berries|dried_kelp|_seeds$|bucket|bed|lead|flint_and_steel|filled_map|^map$|compass|clock|saddle)/i;

const ACTIONS = ['list', 'withdraw', 'deposit', 'transfer', 'dispense', 'sort'];

const KIND_LABELS = {
    shulker_box: '潜影盒',
    ender_chest: '末影箱',
    hopper: '漏斗',
    dropper: '投掷器',
    dispenser: '发射器',
    chest: '箱子',
    barrel: '木桶',
    sort: '箱子（分类）',
};

export const meta = {
    name: 'container',
    version: 1,
    description: '通用容器：潜影盒/末影箱/漏斗/投掷器/发射器/箱子/木桶的 list/withdraw/deposit/transfer/sort，参数 {kind, action, item?, count?, x?, y?, z?}',
};

function clampInt(value, min, max, fallback) {
    const n = Math.round(Number(value));
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, n));
}

const sleep = (ms) => new Promise(r => setTimeout(r, Math.max(0, Number(ms) || 0)));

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

/** 用身体自带的位置对象构造坐标，避免插件硬依赖 vec3 包。 */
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

/** kind -> 方块名匹配。导出给测试直接核对映射。 */
export function matchesKind(kind, block) {
    const name = String(block?.name || '');
    if (!name) return false;
    switch (String(kind || '').toLowerCase()) {
        case 'shulker_box': return /shulker_box$/.test(name);
        case 'ender_chest': return name === 'ender_chest';
        case 'hopper': return name === 'hopper';
        case 'dropper': return name === 'dropper';
        case 'dispenser': return name === 'dispenser';
        case 'chest': return name === 'chest' || name === 'trapped_chest';
        case 'barrel': return name === 'barrel';
        // sort 不指定方块种类：箱子、木桶、潜影盒都可以当整理目标。
        case 'sort': return name === 'chest' || name === 'trapped_chest' || name === 'barrel' || /shulker_box$/.test(name);
        default: return false;
    }
}

function resolveTarget(bot, kind, params) {
    const label = KIND_LABELS[kind] || kind;
    const radius = clampInt(params.radius, 1, 32, 16);
    const hasCoords = params.x !== undefined && params.y !== undefined && params.z !== undefined;
    if (hasCoords) {
        const x = Math.floor(Number(params.x));
        const y = Math.floor(Number(params.y));
        const z = Math.floor(Number(params.z));
        let block = null;
        try { block = bot.blockAt(vec(bot, x, y, z)); } catch {}
        if (!block) return { error: `坐标 (${x},${y},${z}) 未加载，无法打开${label}。` };
        if (!matchesKind(kind, block)) {
            return { error: `坐标 (${x},${y},${z}) 是 ${block.name}，不是${label}。` };
        }
        return { block };
    }
    if (typeof bot.findBlock !== 'function') return { error: '体层没有 findBlock，无法寻找容器。' };
    const block = bot.findBlock({ matching: b => matchesKind(kind, b), maxDistance: radius });
    if (!block) return { error: `附近 ${radius} 格内未找到${label}。` };
    return { block };
}

async function approach(bot, block) {
    const p = block?.position;
    const me = bot?.entity?.position;
    if (!p || !me || typeof me.distanceTo !== 'function') return { note: '' };
    let dist = 99;
    try { dist = me.distanceTo(p); } catch {}
    if (dist <= 3.5) return { note: '' };
    // 骑在船/矿车上时先下来，避免服务端把交互算在载具上。
    if (bot.vehicle || bot.entity?.vehicle) {
        try { await bot.dismount?.(); } catch {}
        await sleep(100);
    }
    try {
        const mod = await import('mineflayer-pathfinder');
        const goals = mod?.goals || mod?.default?.goals;
        if (bot.pathfinder?.goto && goals?.GoalNear) {
            await withTimeout(
                bot.pathfinder.goto(new goals.GoalNear(p.x, p.y, p.z, 2)),
                20_000,
                '走向容器',
            );
            return { note: '' };
        }
        return { note: '没有可用的 mineflayer-pathfinder，直接尝试打开' };
    } catch (err) {
        return { note: `走向容器失败：${err?.message || err}` };
    }
}

async function openTarget(bot, block) {
    const opener = typeof bot.openContainer === 'function'
        ? bot.openContainer.bind(bot)
        : typeof bot.openBlock === 'function'
            ? bot.openBlock.bind(bot)
            : null;
    if (!opener) throw new Error('体层没有 openContainer/openBlock，无法打开容器');
    return await withTimeout(Promise.resolve(opener(block)), 15_000, '打开容器');
}

function containerItems(window) {
    if (typeof window?.containerItems === 'function') {
        try { return window.containerItems() || []; } catch { return []; }
    }
    if (Array.isArray(window?.slots)) {
        const start = Number.isInteger(window.containerStart) ? window.containerStart : 0;
        const end = Number.isInteger(window.containerEnd) ? window.containerEnd : window.slots.length;
        return window.slots.slice(start, end).filter(Boolean);
    }
    return [];
}

function inventoryItems(bot) {
    try { return bot.inventory?.items?.() || []; } catch { return []; }
}

function findItem(items, name) {
    return (items || []).find(it => it && it.name === name) || null;
}

function summarize(items) {
    const counts = {};
    for (const it of items || []) {
        if (!it?.name) continue;
        counts[it.name] = (counts[it.name] || 0) + Number(it.count || 0);
    }
    const text = Object.entries(counts).map(([k, v]) => `${k}x${v}`).join(', ');
    return text || '空';
}

/** shift-click 兜底：把窗口里第一个该物品的槽位整组移走。 */
async function clickMove(bot, window, name) {
    if (typeof bot.clickWindow !== 'function' || !Array.isArray(window?.slots)) {
        return { ok: false, reason: '窗口既没有 withdraw/deposit，也没有 clickWindow，无法移动物品。' };
    }
    const slot = window.slots.findIndex(it => it && it.name === name);
    if (slot < 0) return { ok: false, reason: `窗口里找不到 ${name} 的槽位。` };
    const stack = window.slots[slot];
    await bot.clickWindow(slot, 0, 1); // shift + left click：整组移动
    return { ok: true, moved: Number(stack.count || 0), note: 'clickWindow 整组移动' };
}

async function depositItem(bot, window, name, count) {
    const stack = findItem(inventoryItems(bot), name);
    if (!stack) return { ok: false, reason: `背包里没有 ${name}。` };
    const n = Math.min(Math.max(1, count), Number(stack.count || 1));
    if (typeof window?.deposit === 'function') {
        await window.deposit(stack.type, null, n);
        return { ok: true, moved: n };
    }
    return await clickMove(bot, window, name);
}

async function withdrawItem(bot, window, name, count) {
    const stack = findItem(containerItems(window), name);
    if (!stack) return { ok: false, reason: `容器里没有 ${name}。` };
    const n = Math.min(Math.max(1, count), Number(stack.count || 1));
    if (typeof window?.withdraw === 'function') {
        await window.withdraw(stack.type, null, n);
        return { ok: true, moved: n };
    }
    return await clickMove(bot, window, name);
}

function atLabel(block) {
    const p = block?.position || {};
    return `(${Math.round(Number(p.x) || 0)},${Math.round(Number(p.y) || 0)},${Math.round(Number(p.z) || 0)})`;
}

async function handleWindow(bot, window, action, params, block, label, at) {
    if (action === 'list') {
        return `容器 ${at} [${label}] 内容：${summarize(containerItems(window))}。`;
    }

    const item = String(params.item || '').trim();
    const count = clampInt(params.count, 1, 64, 16);

    if (action === 'sort') {
        let stacks = 0;
        let moved = 0;
        for (const stack of inventoryItems(bot)) {
            if (!stack || KEEP_RE.test(stack.name)) continue;
            try {
                const r = await depositItem(bot, window, stack.name, Number(stack.count || 1));
                if (!r.ok) continue;
                stacks++;
                moved += Number(r.moved || 0);
            } catch {
                // 容器满或服务端拒绝：停止继续塞，已存入的照实报告。
                break;
            }
        }
        if (stacks === 0) {
            return `容器 ${at} 分类完成：背包里都是随身工具/食物/种子/火把，没有可存入的杂物。`;
        }
        return `已整理容器 ${at} [${label}]：存入 ${stacks} 组共 ${moved} 件杂物，保留工具/食物/种子/火把。`;
    }

    if (action === 'transfer') {
        const direction = params.direction === 'out' ? 'out' : 'in';
        if (!item) return `${label} transfer 需要 item。`;
        if (direction === 'in') {
            const r = await depositItem(bot, window, item, count);
            return r.ok
                ? `已把 ${r.moved} 个 ${item} 存入${label} ${at}${r.note ? `（${r.note}）` : ''}。`
                : r.reason;
        }
        const r = await withdrawItem(bot, window, item, count);
        return r.ok
            ? `已从${label} ${at} 取出 ${r.moved} 个 ${item}${r.note ? `（${r.note}）` : ''}。`
            : r.reason;
    }

    if (action === 'withdraw') {
        if (!item) return 'withdraw 需要 item。';
        const r = await withdrawItem(bot, window, item, count);
        return r.ok
            ? `已从容器 ${at} 取出 ${r.moved} 个 ${item}${r.note ? `（${r.note}）` : ''}。`
            : r.reason;
    }

    if (action === 'deposit') {
        if (!item) return 'deposit 需要 item。';
        const r = await depositItem(bot, window, item, count);
        return r.ok
            ? `已存入 ${r.moved} 个 ${item} 到容器 ${at}${r.note ? `（${r.note}）` : ''}。`
            : r.reason;
    }

    return `未知容器动作：${action}（支持 ${ACTIONS.join(' / ')}）。`;
}

async function activateBlock(bot, block) {
    if (typeof bot.activateBlock === 'function') {
        await bot.activateBlock(block);
        return true;
    }
    if (typeof bot.activateItem === 'function') {
        await bot.activateItem();
        return true;
    }
    return false;
}

async function runDispense(bot, block, params, label, at) {
    const item = String(params.item || '').trim();
    const count = clampInt(params.count, 1, 64, 1);
    let moved = 0;
    let window;
    try {
        window = await openTarget(bot, block);
        if (item) {
            const r = await depositItem(bot, window, item, count);
            if (!r.ok) return r.reason;
            moved = Number(r.moved || count);
        }
    } catch (err) {
        return `打开${label} ${at} 失败：${err?.message || err}`;
    } finally {
        try { window?.close?.(); } catch {}
    }
    // 窗口关闭后再激活：服务端才会把这次点击算成“拉杆/按钮式”的方块交互。
    await sleep(80);
    const fired = await activateBlock(bot, block);
    if (!fired) return `已关闭${label} ${at}，但体层没有 activateBlock/activateItem，无法发射。`;
    return item
        ? `已启动${label} ${at}，放入并发射 ${moved} 个 ${item}。`
        : `已启动${label} ${at} 发射一次。`;
}

export async function run(bot, params = {}, ctx = {}) {
    try {
        const kind = String(params.kind || 'chest').toLowerCase();
        if (!KIND_LABELS[kind]) {
            return `未知容器类型：${params.kind}（支持 ${Object.keys(KIND_LABELS).join(' / ')}）。`;
        }
        let action = String(params.action || '').toLowerCase();
        if (!action) action = kind === 'sort' ? 'sort' : 'list';
        if (!ACTIONS.includes(action)) {
            return `未知容器动作：${action}（支持 ${ACTIONS.join(' / ')}）。`;
        }

        const target = resolveTarget(bot, kind, params);
        if (target.error) return target.error;
        const block = target.block;
        const label = KIND_LABELS[kind];
        const at = atLabel(block);

        const approachNote = await approach(bot, block);
        if (action === 'dispense') {
            return await runDispense(bot, block, params, label, at);
        }

        let window;
        try {
            window = await openTarget(bot, block);
            return await handleWindow(bot, window, action, params, block, label, at);
        } catch (err) {
            return `打开或操作${label} ${at} 失败：${err?.message || err}${approachNote.note ? `（${approachNote.note}）` : ''}`;
        } finally {
            try { window?.close?.(); } catch {}
        }
    } catch (err) {
        return `容器操作失败：${err?.message || err}`;
    }
}

export function dispose() {}
