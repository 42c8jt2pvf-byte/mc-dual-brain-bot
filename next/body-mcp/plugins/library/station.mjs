// station 热加载插件：原版工作站 GUI 动作。
//
// 已核对的 mineflayer 4.39.1 API：
//   bot.openBlock(block) 返回 window；
//   专用方法只有 openEnchantmentTable / openAnvil / openContainer|openChest|openDispenser；
//   熔炉窗口支持 minecraft:furnace|blast_furnace|smoker（lib/plugins/furnace.js）。
// 酿造台/切石机/锻造台/织布机/制图台/砂轮没有专用方法，统一 openBlock +
// bot.transfer / bot.clickWindow；版本缺 API 时明确返回「当前版本不支持」并关窗。
//
// 所有 action 都先做能核对的真实操作，再返回中文结果；失败不吞异常，由 run
// 统一转成「某某操作失败：原因」，并在 finally 里关窗口。

import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
let pathfinderGoals = null;
try {
    pathfinderGoals = require('mineflayer-pathfinder').goals;
} catch {}

export const meta = {
    name: 'station',
    version: 1,
    description: '工作站 GUI：附魔/铁砧修复与改名/酿造/切石/锻造/砂轮/织布/制图/高炉/烟熏炉/药水，参数 {kind, action, ...}',
    params: {
        kind: 'anvil|enchant|brew|stonecutter|smithing|grindstone|loom|cartography|blast_furnace|smoker|potion',
        action: 'anvil:repair|rename；enchant:enchant；brew:brew；stonecutter:cut；smithing:upgrade；grindstone:disenchant；loom:apply；cartography:extend|lock；blast_furnace/smoker:smelt；potion:drink',
    },
};

const BLOCK_NAMES = {
    anvil: ['anvil', 'chipped_anvil', 'damaged_anvil'],
    enchant: ['enchanting_table'],
    brew: ['brewing_stand'],
    stonecutter: ['stonecutter'],
    smithing: ['smithing_table'],
    grindstone: ['grindstone'],
    loom: ['loom'],
    cartography: ['cartography_table'],
    blast_furnace: ['blast_furnace'],
    smoker: ['smoker'],
    potion: null,
};

const LABELS = {
    anvil: '铁砧',
    enchant: '附魔台',
    brew: '酿造台',
    stonecutter: '切石机',
    smithing: '锻造台',
    grindstone: '砂轮',
    loom: '织布机',
    cartography: '制图台',
    blast_furnace: '高炉',
    smoker: '烟熏炉',
    potion: '药水',
};

const DEFAULT_ACTIONS = {
    anvil: 'repair',
    enchant: 'enchant',
    brew: 'brew',
    stonecutter: 'cut',
    smithing: 'upgrade',
    grindstone: 'disenchant',
    loom: 'apply',
    cartography: 'extend',
    blast_furnace: 'smelt',
    smoker: 'smelt',
    potion: 'drink',
};

const ALLOWED_ACTIONS = {
    anvil: ['repair', 'rename'],
    enchant: ['enchant'],
    brew: ['brew'],
    stonecutter: ['cut'],
    smithing: ['upgrade'],
    grindstone: ['disenchant'],
    loom: ['apply'],
    cartography: ['extend', 'lock'],
    blast_furnace: ['smelt'],
    smoker: ['smelt'],
    potion: ['drink'],
};

const WINDOW_TYPES = {
    anvil: /^minecraft:(chipped_|damaged_)?anvil/,
    enchant: /^minecraft:enchant/,
    brew: /^minecraft:brewing_stand/,
    stonecutter: /^minecraft:stonecutter/,
    smithing: /^minecraft:smithing/,
    grindstone: /^minecraft:grindstone/,
    loom: /^minecraft:loom/,
    cartography: /^minecraft:cartography/,
    blast_furnace: /^minecraft:blast_furnace/,
    smoker: /^minecraft:smoker/,
};

const FUEL_NAMES = [
    'coal', 'charcoal', 'blaze_rod', 'blaze_powder', 'lava_bucket',
    'oak_planks', 'birch_planks', 'spruce_planks', 'jungle_planks',
    'acacia_planks', 'dark_oak_planks', 'mangrove_planks', 'cherry_planks',
    'oak_log', 'birch_log', 'spruce_log', 'jungle_log', 'acacia_log',
    'dark_oak_log', 'mangrove_log', 'cherry_log', 'stick',
];

export function stationBlockName(kind) {
    const names = BLOCK_NAMES[String(kind || '').trim().toLowerCase()];
    return Array.isArray(names) ? names[0] : null;
}

export function clampCount(n) {
    const value = Math.round(Number(n));
    if (!Number.isFinite(value)) return 1;
    return Math.max(1, Math.min(64, value));
}

function normalizeKind(value) {
    const kind = String(value || '').trim().toLowerCase();
    return Object.prototype.hasOwnProperty.call(BLOCK_NAMES, kind) ? kind : '';
}

function labelOf(kind) {
    return LABELS[kind] || kind;
}

function aborted(ctx) {
    return Boolean(ctx?.signal?.aborted || ctx?.isCancelled === true);
}

async function sleepMs(ms, ctx) {
    const end = Date.now() + Math.max(0, Number(ms) || 0);
    while (Date.now() < end) {
        if (aborted(ctx)) return;
        await new Promise(resolve => setTimeout(resolve, Math.min(200, Math.max(0, end - Date.now()))));
    }
}

function withTimeout(promise, ms, message) {
    let timer = null;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), Math.max(1, Number(ms) || 1));
    });
    return Promise.race([Promise.resolve(promise), timeout])
        .finally(() => {
            if (timer) clearTimeout(timer);
        });
}

function findStationBlock(bot, kind, params = {}) {
    const names = BLOCK_NAMES[kind];
    if (!Array.isArray(names)) return null;
    const hasCoords = ['x', 'y', 'z'].every(key => Number.isFinite(Number(params[key])));
    if (hasCoords && typeof bot.blockAt === 'function') {
        const block = bot.blockAt({
            x: Math.floor(Number(params.x)),
            y: Math.floor(Number(params.y)),
            z: Math.floor(Number(params.z)),
        });
        return block && names.includes(block.name) ? block : null;
    }
    if (typeof bot.findBlock !== 'function') return null;
    const radius = Math.max(3, Math.min(32, Number(params.radius) || 16));
    return bot.findBlock({
        matching: block => Boolean(block && names.includes(block.name)),
        maxDistance: radius,
    }) || null;
}

async function approachStation(bot, block, ctx) {
    const target = block?.position;
    if (!target || !bot?.entity?.position) return;
    const distance = () => {
        try { return bot.entity.position.distanceTo(target); } catch { return 99; }
    };
    if (distance() <= 3) return;

    if (bot.pathfinder?.goto && pathfinderGoals?.GoalNear) {
        try {
            await withTimeout(
                bot.pathfinder.goto(new pathfinderGoals.GoalNear(target.x, target.y, target.z, 2)),
                15_000,
                '走到工作站超时',
            );
            return;
        } catch {}
    }
    if (typeof bot.setControlState !== 'function') return;
    for (let i = 0; i < 60 && !aborted(ctx); i++) {
        if (distance() <= 3) break;
        try { await bot.lookAt?.(target); } catch {}
        try { bot.setControlState('forward', true); } catch {}
        await sleepMs(180, ctx);
        try { bot.setControlState('forward', false); } catch {}
        if (distance() > 24) break;
    }
    try { bot.setControlState('forward', false); } catch {}
}

async function openStationWindow(bot, block, kind) {
    if (kind === 'enchant' && typeof bot.openEnchantmentTable === 'function') {
        return bot.openEnchantmentTable(block);
    }
    if (kind === 'anvil' && typeof bot.openAnvil === 'function') {
        return bot.openAnvil(block);
    }
    if ((kind === 'blast_furnace' || kind === 'smoker') && typeof bot.openFurnace === 'function') {
        return bot.openFurnace(block);
    }
    if (typeof bot.openBlock === 'function') return bot.openBlock(block);
    if (typeof bot.openContainer === 'function') return bot.openContainer(block);
    throw new Error('当前 mineflayer 版本不支持打开工作站窗口（缺 openBlock/openContainer）');
}

function assertWindowType(win, kind) {
    const expected = WINDOW_TYPES[kind];
    if (expected && win?.type && !expected.test(String(win.type))) {
        throw new Error(`打开的窗口类型是 ${win.type}，不是${labelOf(kind)}`);
    }
}

async function closeWindow(bot, win) {
    const target = win || bot?.currentWindow;
    if (!target) return;
    try {
        if (typeof target.close === 'function') await target.close();
        else if (typeof bot.closeWindow === 'function') await bot.closeWindow(target);
    } catch {}
    try {
        if (bot.currentWindow === target) bot.currentWindow = null;
    } catch {}
}

function findInventoryItem(bot, name) {
    try {
        return (bot.inventory?.items?.() || []).find(item => item && item.name === name) || null;
    } catch {
        return null;
    }
}

function isPotionName(name) {
    return /(^|_)(splash_|lingering_)?potion$/.test(String(name || '')) || name === 'water_bottle';
}

function potionSummary(item) {
    const parts = [];
    if (!item) return '';
    parts.push(String(item.name || ''));
    try {
        if (item.componentMap?.has?.('potion_contents')) {
            const data = item.componentMap.get('potion_contents')?.data;
            if (typeof data === 'string') parts.push(data);
            else if (data && typeof data === 'object') {
                if (data.potion) parts.push(String(data.potion));
                if (Array.isArray(data.custom_effects)) {
                    parts.push(...data.custom_effects.map(effect => String(effect?.id || effect?.effect || effect)));
                }
            }
        }
    } catch {}
    try {
        if (Array.isArray(item.components)) {
            for (const component of item.components) {
                if (String(component?.type || '').includes('potion')) {
                    parts.push(JSON.stringify(component.data));
                }
            }
        }
    } catch {}
    try {
        const legacy = item?.nbt?.value?.Potion?.value;
        if (legacy) parts.push(String(legacy));
        const custom = item?.nbt?.value?.custom_potion_effects;
        if (custom) parts.push(JSON.stringify(custom));
    } catch {}
    try {
        if (item.customName) parts.push(String(item.customName));
    } catch {}
    return parts.filter(Boolean).join(' ');
}

function findPotionItem(bot, wanted) {
    const items = (bot.inventory?.items?.() || []).filter(item => item && isPotionName(item.name));
    if (!items.length) return null;
    const target = String(wanted || '').trim().toLowerCase();
    if (!target) return items[0];
    return items.find(item => item.name === target)
        || items.find(item => potionSummary(item).toLowerCase().includes(target.replace(/_/g, ' ')))
        || items[0];
}

function countInventory(bot, name) {
    try {
        return (bot.inventory?.items?.() || [])
            .filter(item => item && item.name === name)
            .reduce((sum, item) => sum + Number(item.count || 0), 0);
    } catch {
        return 0;
    }
}

function countInWindow(win, name) {
    return (win?.slots || [])
        .filter(item => item && item.name === name)
        .reduce((sum, item) => sum + Number(item.count || 0), 0);
}

function inventoryRange(bot, win) {
    const length = win?.slots?.length || 0;
    const start = Number.isInteger(win?.inventoryStart)
        ? win.inventoryStart
        : Math.max(0, length - 36);
    const end = Number.isInteger(win?.inventoryEnd) ? win.inventoryEnd : length;
    return { start, end: Math.max(start, end) };
}

function findItemSlot(win, name, start, end) {
    const slots = win?.slots || [];
    for (let i = Math.max(0, start); i < Math.min(end, slots.length); i++) {
        if (slots[i]?.name === name && Number(slots[i].count) > 0) return i;
    }
    return -1;
}

/** 把背包里的物品放进工作站指定槽位；优先 bot.transfer，退回 clickWindow。 */
async function ensureItemInSlot(bot, win, itemName, count, destSlot) {
    const need = Math.max(1, Number(count) || 1);
    const current = win?.slots?.[destSlot];
    if (current?.name === itemName && Number(current.count) >= need) return current;
    if (current && current.name !== itemName) {
        throw new Error(`目标槽位已有 ${current.name}，无法放入 ${itemName}`);
    }
    const source = findInventoryItem(bot, itemName);
    if (!source) throw new Error(`背包里没有 ${itemName}`);
    const moveCount = Math.min(need, Number(source.count) || 1);
    const { start, end } = inventoryRange(bot, win);

    if (typeof bot.transfer === 'function') {
        try {
            await bot.transfer({
                window: win,
                itemType: source.type,
                metadata: source.metadata,
                nbt: source.nbt || undefined,
                count: moveCount,
                sourceStart: start,
                sourceEnd: end,
                destStart: destSlot,
                destEnd: destSlot + 1,
            });
        } catch {
            // 继续尝试 clickWindow；两种方式都失败才报错。
        }
    }

    const moved = win?.slots?.[destSlot];
    if (moved?.name === itemName && Number(moved.count) >= moveCount) return moved;

    if (typeof bot.clickWindow === 'function') {
        const sourceSlot = findItemSlot(win, itemName, start, end);
        if (sourceSlot >= 0) {
            await bot.clickWindow(sourceSlot, 0, 0);
            for (let i = 0; i < moveCount; i++) {
                await bot.clickWindow(destSlot, 1, 0);
            }
            await bot.clickWindow(sourceSlot, 0, 0);
            const placed = win?.slots?.[destSlot];
            if (placed?.name === itemName) return placed;
        }
    }
    throw new Error(`当前版本不支持把 ${itemName} 放进工作站槽位（缺 bot.transfer/clickWindow）`);
}

/** 取回工作站产物；优先 bot.putAway（shift-click），再 clickWindow，最后 withdraw。 */
async function takeFromSlot(bot, win, slot) {
    const item = win?.slots?.[slot];
    if (!item) return null;
    if (typeof bot.putAway === 'function') {
        await bot.putAway(slot);
        return item;
    }
    if (typeof bot.clickWindow === 'function') {
        await bot.clickWindow(slot, 0, 1);
        return item;
    }
    if (typeof win.withdraw === 'function') {
        await win.withdraw(item.type, item.metadata, item.count, item.nbt);
        return item;
    }
    throw new Error('当前版本不支持从工作站取回物品（缺 bot.putAway/clickWindow/withdraw）');
}

async function waitForSlot(win, slot, timeoutMs, ctx) {
    const end = Date.now() + Math.max(0, Number(timeoutMs) || 0);
    while (Date.now() < end) {
        if (aborted(ctx)) return null;
        if (win?.slots?.[slot]) return win.slots[slot];
        await sleepMs(200, ctx);
    }
    return win?.slots?.[slot] || null;
}

function durabilityOf(item) {
    try {
        if (!item || !item.maxDurability) return null;
        const used = Number(item.durabilityUsed);
        if (!Number.isFinite(used)) return null;
        return { used, max: Number(item.maxDurability), left: Number(item.maxDurability) - used };
    } catch {
        return null;
    }
}

/** 保留 Item 原型（enchants/durabilityUsed 等 getter）的单件副本。 */
function singleItem(item) {
    return Object.assign(Object.create(Object.getPrototypeOf(item)), item, { count: 1 });
}

function roman(value) {
    const n = Math.max(1, Math.min(10, Math.round(Number(value) || 1)));
    return ['I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X'][n - 1];
}

function enchantList(item) {
    try {
        return Array.isArray(item?.enchants) ? item.enchants : [];
    } catch {
        return [];
    }
}

function describeEnchants(item) {
    return enchantList(item)
        .map((enchant) => {
            const name = String(enchant?.name || enchant?.id || 'unknown').replace(/^minecraft:/, '');
            return `${name} ${roman(enchant?.lvl || enchant?.level || 1)}`;
        })
        .join('、');
}

function xpLevel(bot) {
    const level = Number(bot?.experience?.level);
    return Number.isFinite(level) ? level : null;
}

function pickFuel(bot) {
    const items = bot.inventory?.items?.() || [];
    for (const name of FUEL_NAMES) {
        if (items.some(item => item.name === name)) return name;
    }
    const generic = items.find(item => /_planks$|_log$|_wood$/.test(item.name));
    return generic?.name || '';
}

function fuelUnits(name) {
    if (name === 'coal' || name === 'charcoal') return 8;
    if (name === 'blaze_rod') return 12;
    if (/_planks$/.test(name) || /_log$|_wood$/.test(name)) return 1.5;
    if (name === 'stick') return 0.5;
    if (name === 'lava_bucket') return 100;
    return 1;
}

function sendItemName(bot, name) {
    if (typeof bot.supportFeature === 'function' && bot.supportFeature('useMCItemName')) {
        try {
            bot._client?.registerChannel?.('MC|ItemName', 'string');
            bot._client?.writeChannel?.('MC|ItemName', name);
            return true;
        } catch {}
    }
    if (bot?._client?.write) {
        try {
            bot._client.write('name_item', { name });
            return true;
        } catch {}
    }
    return false;
}

function sendDisplayedRecipe(bot, recipeId) {
    if (!bot?._client?.write) return false;
    try {
        bot._client.write('displayed_recipe', { recipeId });
        return true;
    } catch {
        return false;
    }
}

function pickEnchantChoice(win, level, ctx) {
    const requested = Math.max(1, Math.min(30, Math.round(Number(level) || 30)));
    const preferred = requested <= 8 ? 0 : requested <= 20 ? 1 : 2;
    const options = Array.isArray(win?.enchantments) ? win.enchantments : [];
    if (options[preferred] && Number(options[preferred].level) >= 0) return Promise.resolve(preferred);
    // 打开窗口后服务端属性可能晚一点到；先等最多 2 秒。
    const waitForOptions = async () => {
        for (let i = 0; i < 10; i++) {
            const latest = Array.isArray(win?.enchantments) ? win.enchantments : [];
            if (latest[preferred] && Number(latest[preferred].level) >= 0) return preferred;
            let best = -1;
            let bestLevel = -1;
            for (let index = 0; index < latest.length; index++) {
                const optionLevel = Number(latest[index]?.level);
                if (Number.isFinite(optionLevel) && optionLevel >= 0 && optionLevel > bestLevel) {
                    best = index;
                    bestLevel = optionLevel;
                }
            }
            if (best >= 0) return best;
            await sleepMs(200, ctx);
        }
        throw new Error('附魔台没有可用档位（检查青金石和书架）');
    };
    return waitForOptions();
}

// --- 独立 action -----------------------------------------------------------

export async function smeltIn(bot, win, block, params = {}, ctx = {}) {
    const itemName = String(params.item || '').trim();
    if (!itemName) throw new Error('缺少 item（原料）');
    const count = clampCount(params.count);
    const label = block?.name === 'smoker' ? '烟熏炉' : '高炉';
    const item = findInventoryItem(bot, itemName);
    if (!item) throw new Error(`背包里没有原料 ${itemName}`);
    if (Number(item.count) < count) {
        throw new Error(`背包里只有 ${item.count} 个 ${itemName}，不够烧 ${count} 个`);
    }

    let fuelName = String(params.fuel || '').trim() || pickFuel(bot);
    const existingFuel = win?.slots?.[1];
    if (existingFuel?.name) fuelName = existingFuel.name;
    if (!fuelName) throw new Error('背包里没有燃料（coal/charcoal/planks/log/stick/blaze_rod）');
    if (!findInventoryItem(bot, fuelName) && !existingFuel) {
        throw new Error(`背包里没有燃料 ${fuelName}`);
    }

    await ensureItemInSlot(bot, win, itemName, count, 0);
    const fuelNeed = Math.max(1, Math.ceil(count / fuelUnits(fuelName)));
    if (!existingFuel || Number(existingFuel.count) < fuelNeed) {
        await ensureItemInSlot(bot, win, fuelName, fuelNeed, 1);
    }

    const producedBy = new Map();
    let produced = 0;
    const stepMs = block?.name === 'smoker' ? 5_000 : 10_000;
    const timeout = Math.min(180_000, count * stepMs + 20_000);
    const end = Date.now() + timeout;

    while (produced < count && Date.now() < end && !aborted(ctx)) {
        const output = await waitForSlot(win, 2, Math.min(2_000, end - Date.now()), ctx);
        if (!output) continue;
        const taken = await takeFromSlot(bot, win, 2);
        if (taken) {
            const n = Number(taken.count || 1);
            produced += n;
            producedBy.set(taken.name, (producedBy.get(taken.name) || 0) + n);
        }
    }

    // 超时/中断时把剩余输入、燃料和产物尽量收回，避免卡在窗口里。
    for (const slot of [2, 0, 1]) {
        if (win?.slots?.[slot]) {
            try { await takeFromSlot(bot, win, slot); } catch {}
        }
    }

    if (!produced) {
        throw new Error(`${label} ${Math.round(timeout / 1000)} 秒内没有产出（检查燃料/槽位/配方，原料可能已退回背包）`);
    }
    const outputText = [...producedBy.entries()]
        .map(([name, n]) => `${name} x${n}`)
        .join('、');
    return `${label}：${itemName} x${produced} → ${outputText}（燃料 ${fuelName}）`;
}

export async function enchantItem(bot, win, block, params = {}, ctx = {}) {
    const itemName = String(params.item || '').trim();
    if (!itemName) throw new Error('缺少 item');
    if (typeof win?.putTargetItem !== 'function' || typeof win?.putLapis !== 'function'
        || typeof win?.enchant !== 'function') {
        throw new Error('当前版本不支持附魔台窗口操作（缺 putTargetItem/putLapis/enchant）');
    }
    const item = findInventoryItem(bot, itemName);
    if (!item) throw new Error(`背包里没有 ${itemName}`);
    const lapis = findInventoryItem(bot, 'lapis_lazuli');
    if (!lapis) throw new Error('背包里没有青金石(lapis_lazuli)');

    const lapisBefore = countInventory(bot, 'lapis_lazuli');
    await win.putTargetItem(item);
    await win.putLapis(lapis);
    await sleepMs(300, ctx);

    const choice = await pickEnchantChoice(win, params.level, ctx);
    const xpBefore = xpLevel(bot);
    let enchanted = null;
    try {
        enchanted = await withTimeout(win.enchant(choice), 15_000, '附魔台没有响应');
    } catch (err) {
        throw new Error(`附魔失败：${err?.message || err}（可能青金石/等级不足或书架档位不可用）`);
    }
    const targetItem = enchanted || win?.slots?.[0] || null;
    const enchants = describeEnchants(targetItem);
    const lapisAfter = countInWindow(win, 'lapis_lazuli');

    try {
        if (typeof win.takeTargetItem === 'function') await win.takeTargetItem();
    } catch {}

    const xpAfter = xpLevel(bot);
    return `附魔台：${itemName} ${enchants ? `获得 ${enchants}` : '已完成附魔（当前版本读不到附魔名称）'}；`
        + `青金石 ${lapisBefore}→${lapisAfter}；经验等级 ${xpBefore ?? '?'}→${xpAfter ?? '?'}`;
}

function repairMaterialFor(bot, itemName) {
    const name = String(itemName || '');
    const items = bot.inventory?.items?.() || [];
    const has = candidate => items.some(item => item.name === candidate);
    if (/^wooden_/.test(name)) return items.find(item => /_planks$/.test(item.name))?.name || '';
    if (/^stone_/.test(name)) return has('cobblestone') ? 'cobblestone' : '';
    if (/^(iron_|chainmail_)/.test(name)) return has('iron_ingot') ? 'iron_ingot' : '';
    if (/^golden_/.test(name)) return has('gold_ingot') ? 'gold_ingot' : '';
    if (/^diamond_/.test(name)) return has('diamond') ? 'diamond' : '';
    if (/^netherite_/.test(name)) return has('netherite_ingot') ? 'netherite_ingot' : '';
    if (/^leather_/.test(name)) return has('leather') ? 'leather' : '';
    if (name === 'elytra') return has('phantom_membrane') ? 'phantom_membrane' : '';
    if (name === 'shield') return items.find(item => /_planks$/.test(item.name))?.name || '';
    return '';
}

export async function repairItem(bot, win, block, params = {}, ctx = {}) {
    const itemName = String(params.item || '').trim();
    if (!itemName) throw new Error('缺少 item');
    const item = findInventoryItem(bot, itemName);
    if (!item) throw new Error(`背包里没有 ${itemName}`);

    let materialName = String(params.material || '').trim();
    if (!materialName) {
        if (countInventory(bot, itemName) >= 2) materialName = itemName;
        else materialName = repairMaterialFor(bot, itemName);
        if (!materialName) {
            throw new Error(`修复 ${itemName} 需要第二件同名物品或可用修复材料（如 iron_ingot/diamond）`);
        }
    }
    const second = findInventoryItem(bot, materialName);
    if (!second) throw new Error(`背包里没有修复材料 ${materialName}`);
    if (materialName === itemName && countInventory(bot, itemName) < 2) {
        throw new Error(`修复 ${itemName} 需要两件同名物品，或指定 material`);
    }

    const beforeDur = durabilityOf(item);
    const xpBefore = xpLevel(bot);

    if (typeof win?.combine === 'function') {
        // 铁砧一次只处理一件；传 count=1 的副本，避免把整摞物品都塞进输入槽。
        const itemOne = singleItem(item);
        const itemTwo = singleItem(second);
        await withTimeout(
            win.combine(itemOne, itemTwo, null),
            15_000,
            '铁砧修复超时（可能经验未变化或服务端没有响应）',
        );
    } else {
        // 通用窗口：0 物品，1 材料，2 产物。
        await ensureItemInSlot(bot, win, itemName, 1, 0);
        await ensureItemInSlot(bot, win, materialName, 1, 1);
        const output = await waitForSlot(win, 2, 3_000, ctx);
        if (!output) throw new Error('铁砧没有产出（材料不匹配、经验不足或槽位不对）');
        await takeFromSlot(bot, win, 2);
    }

    const afterItem = findInventoryItem(bot, itemName);
    const afterDur = durabilityOf(afterItem);
    const xpAfter = xpLevel(bot);
    const durText = beforeDur && afterDur
        ? `耐久 ${beforeDur.left}/${beforeDur.max}→${afterDur.left}/${afterDur.max}`
        : '当前版本读不到耐久';
    return `铁砧修复：${itemName}（${materialName}）${durText}；经验等级 ${xpBefore ?? '?'}→${xpAfter ?? '?'}`;
}

export async function renameItem(bot, win, block, params = {}, ctx = {}) {
    const itemName = String(params.item || '').trim();
    const name = String(params.name || '').trim();
    if (!itemName) throw new Error('缺少 item');
    if (!name) throw new Error('缺少 name');
    if (name.length > 35) throw new Error('name 超过铁砧上限 35 个字符');
    const item = findInventoryItem(bot, itemName);
    if (!item) throw new Error(`背包里没有 ${itemName}`);
    const xpBefore = xpLevel(bot);

    if (typeof win?.rename === 'function') {
        await withTimeout(
            win.rename(singleItem(item), name),
            15_000,
            '铁砧改名超时（可能经验未变化或服务端没有响应）',
        );
    } else {
        await ensureItemInSlot(bot, win, itemName, 1, 0);
        if (!sendItemName(bot, name)) {
            throw new Error('当前版本不支持铁砧改名（缺 name_item / MC|ItemName 通道）');
        }
        await sleepMs(300, ctx);
        const output = await waitForSlot(win, 2, 3_000, ctx);
        if (!output) throw new Error('铁砧没有产出（名字无效或经验不足）');
        await takeFromSlot(bot, win, 2);
    }

    const items = (bot.inventory?.items?.() || []).filter(entry => entry?.name === itemName);
    const named = items.find(entry => String(entry.customName || '').includes(name));
    const readback = named ? `回读名字「${named.customName}」` : '名字未回读';
    const xpAfter = xpLevel(bot);
    return `铁砧改名：${itemName} → ${name}；${readback}；经验等级 ${xpBefore ?? '?'}→${xpAfter ?? '?'}`;
}

export async function disenchant(bot, win, block, params = {}, ctx = {}) {
    const itemName = String(params.item || '').trim();
    if (!itemName) throw new Error('缺少 item');
    const item = findInventoryItem(bot, itemName);
    if (!item) throw new Error(`背包里没有 ${itemName}`);
    const beforeEnchants = describeEnchants(item);
    const xpBefore = xpLevel(bot);

    await ensureItemInSlot(bot, win, itemName, 1, 0);
    const output = await waitForSlot(win, 2, 5_000, ctx);
    if (!output) throw new Error('砂轮没有产出（物品可能没有附魔）');
    const taken = await takeFromSlot(bot, win, 2);
    const afterItem = findInventoryItem(bot, itemName) || taken;
    const afterEnchants = describeEnchants(afterItem);
    if (afterEnchants) {
        throw new Error(`砂轮没有清除附魔：仍读到 ${afterEnchants}`);
    }
    const xpAfter = xpLevel(bot);
    return `移除附魔：${itemName}${beforeEnchants ? `（${beforeEnchants}）` : ''}；`
        + `经验等级 ${xpBefore ?? '?'}→${xpAfter ?? '?'}`;
}

export async function applyLoom(bot, win, block, params = {}, ctx = {}) {
    const bannerName = String(params.banner || '').trim();
    const pattern = String(params.pattern || '').trim();
    const dyeName = String(params.dye || '').trim();
    if (!bannerName) throw new Error('缺少 banner');
    if (!pattern) throw new Error('缺少 pattern');
    if (!dyeName) throw new Error('缺少 dye');

    await ensureItemInSlot(bot, win, bannerName, 1, 0);
    await ensureItemInSlot(bot, win, dyeName, 1, 1);

    let patternLabel = pattern;
    const patternItemName = /_banner_pattern$/.test(pattern)
        ? pattern
        : (bot.inventory?.items?.() || [])
            .map(item => item.name)
            .find(name => /_banner_pattern$/.test(name) && name.includes(pattern));
    if (patternItemName) {
        await ensureItemInSlot(bot, win, patternItemName, 1, 2);
        patternLabel = patternItemName;
    } else {
        const index = Math.round(Number(params.pattern_index));
        if (!Number.isFinite(index) || !sendDisplayedRecipe(bot, index)) {
            throw new Error('当前版本不支持按图案名选择织布机图案；请传 *_banner_pattern 物品或 pattern_index');
        }
        await sleepMs(300, ctx);
    }

    const output = await waitForSlot(win, 3, 5_000, ctx);
    if (!output) throw new Error('织布机没有产出（图案/染料不匹配或该图案不可用）');
    await takeFromSlot(bot, win, 3);
    return `织布机：${bannerName} + ${dyeName} + 图案 ${patternLabel} → ${output.name}`;
}

export async function extendMap(bot, win, block, params = {}, ctx = {}) {
    const lock = params.action === 'lock';
    const additionName = String(params.paper || (lock ? 'glass_pane' : 'paper')).trim();
    let mapItem = params.map ? findInventoryItem(bot, params.map) : null;
    if (!mapItem) mapItem = findInventoryItem(bot, 'filled_map') || findInventoryItem(bot, 'map');
    if (!mapItem) throw new Error('背包里没有可扩展/锁定的地图（filled_map/map）');
    if (!findInventoryItem(bot, additionName)) throw new Error(`背包里没有 ${additionName}`);

    await ensureItemInSlot(bot, win, mapItem.name, 1, 0);
    await ensureItemInSlot(bot, win, additionName, 1, 1);
    const output = await waitForSlot(win, 2, 5_000, ctx);
    if (!output) throw new Error(`制图台没有产出（${lock ? '锁定需要玻璃板' : '扩展需要纸'}，或地图不可用）`);
    await takeFromSlot(bot, win, 2);
    return `制图台：${lock ? '锁定' : '扩展'} ${mapItem.name}（${additionName}）→ ${output.name}`;
}

export async function brewPotion(bot, win, block, params = {}, ctx = {}) {
    const ingredientName = String(params.ingredient || '').trim();
    if (!ingredientName) throw new Error('缺少 ingredient');
    const count = Math.max(1, Math.min(3, Math.round(Number(params.count) || 1)));
    const potionItem = findPotionItem(bot, params.potion);
    if (!potionItem) throw new Error(`背包里没有药水 ${params.potion || ''}`.trim());
    const potionName = potionItem.name;
    const fuelName = String(params.fuel || 'blaze_powder').trim();
    if (!findInventoryItem(bot, ingredientName)) throw new Error(`背包里没有原料 ${ingredientName}`);
    if (!findInventoryItem(bot, fuelName) && !win?.slots?.[4]) {
        throw new Error(`背包里没有酿造燃料 ${fuelName}`);
    }

    for (let slot = 0; slot < count; slot++) {
        await ensureItemInSlot(bot, win, potionName, 1, slot);
    }
    await ensureItemInSlot(bot, win, ingredientName, 1, 3);
    if (!win?.slots?.[4] || win.slots[4].name !== fuelName) {
        await ensureItemInSlot(bot, win, fuelName, 1, 4);
    }

    const beforeSignatures = [];
    for (let slot = 0; slot < count; slot++) beforeSignatures.push(potionSummary(win?.slots?.[slot]));

    const end = Date.now() + 35_000;
    while (Date.now() < end && !aborted(ctx)) {
        const changed = [];
        for (let slot = 0; slot < count; slot++) changed.push(potionSummary(win?.slots?.[slot]));
        if (changed.some((signature, i) => signature !== beforeSignatures[i])) break;
        await sleepMs(500, ctx);
    }

    const effects = [];
    for (let slot = 0; slot < count; slot++) {
        const item = win?.slots?.[slot];
        if (item) effects.push(potionSummary(item));
    }
    for (let slot = 0; slot < count; slot++) {
        if (win?.slots?.[slot]) {
            try { await takeFromSlot(bot, win, slot); } catch {}
        }
    }

    const effectText = [...new Set(effects.filter(Boolean))].join('；');
    return `酿造台：${potionName} x${count} + ${ingredientName}（燃料 ${fuelName}）；`
        + `${effectText ? `药水效果 ${effectText}` : '已酿造完成，但当前版本读不到药水效果 NBT'}`;
}

export async function cutStone(bot, win, block, params = {}, ctx = {}) {
    const itemName = String(params.item || '').trim();
    const outputName = String(params.output || '').trim();
    if (!itemName) throw new Error('缺少 item（原料）');
    if (!outputName) throw new Error('缺少 output（产物）');
    const count = Math.max(1, Math.min(64, Math.round(Number(params.count) || 1)));
    await ensureItemInSlot(bot, win, itemName, Math.min(count, 64), 0);

    let selected = false;
    const explicitIndex = Math.round(Number(params.recipe_index));
    if (Number.isFinite(explicitIndex) && sendDisplayedRecipe(bot, explicitIndex)) {
        await sleepMs(300, ctx);
        selected = win?.slots?.[1]?.name === outputName;
    }
    if (!selected) {
        // 逐个尝试配方索引，直到输出槽出现目标产物；读不到就明确失败。
        for (let index = 0; index < 128 && !aborted(ctx); index++) {
            if (!sendDisplayedRecipe(bot, index)) break;
            await sleepMs(80, ctx);
            if (win?.slots?.[1]?.name === outputName) {
                selected = true;
                break;
            }
        }
    }
    if (!selected) {
        throw new Error(`切石机没有选中 ${outputName}（当前版本可能不支持按物品名选择配方，可传 recipe_index）`);
    }

    let produced = 0;
    for (let i = 0; i < count && !aborted(ctx); i++) {
        const output = await waitForSlot(win, 1, 2_000, ctx);
        if (!output) break;
        await takeFromSlot(bot, win, 1);
        produced++;
        await sleepMs(80, ctx);
    }
    if (!produced) throw new Error(`切石机没有产出 ${outputName}（原料不足或配方没选中）`);
    return `切石机：${itemName} → ${outputName} x${produced}`;
}

export async function smithUpgrade(bot, win, block, params = {}, ctx = {}) {
    const template = String(params.template || '').trim();
    const base = String(params.base || '').trim();
    const addition = String(params.addition || '').trim();
    if (!template) throw new Error('缺少 template');
    if (!base) throw new Error('缺少 base');
    if (!addition) throw new Error('缺少 addition');

    await ensureItemInSlot(bot, win, template, 1, 0);
    await ensureItemInSlot(bot, win, base, 1, 1);
    await ensureItemInSlot(bot, win, addition, 1, 2);
    const output = await waitForSlot(win, 3, 5_000, ctx);
    if (!output) throw new Error('锻造台没有产出（模板/底件/添加物不匹配）');
    await takeFromSlot(bot, win, 3);
    return `锻造台：${base} + ${addition}（模板 ${template}）→ ${output.name}`;
}

export async function drinkPotion(bot, params = {}, ctx = {}) {
    const potionItem = findPotionItem(bot, params.potion);
    if (!potionItem) throw new Error(params.potion ? `背包里没有药水 ${params.potion}` : '背包里没有可饮用的药水');
    const before = countInventory(bot, potionItem.name);
    if (typeof bot.equip !== 'function') throw new Error('当前版本不支持装备药水（缺 bot.equip）');
    await bot.equip(potionItem, 'hand');
    if (typeof bot.consume === 'function') {
        await withTimeout(bot.consume(), 6_000, '饮用药水超时');
    } else if (typeof bot.activateItem === 'function') {
        await bot.activateItem();
        await sleepMs(1_800, ctx);
        try { await bot.deactivateItem?.(); } catch {}
    } else {
        throw new Error('当前版本不支持饮用药水（缺 bot.consume/activateItem）');
    }
    await sleepMs(300, ctx);
    let after = countInventory(bot, potionItem.name);
    // 服务端 set_slot 可能晚到；最多再等 2 秒看数量是否减少。
    for (let i = 0; i < 10 && after >= before; i++) {
        await sleepMs(200, ctx);
        after = countInventory(bot, potionItem.name);
    }
    const used = Math.max(0, before - after);
    return `饮下药水：${potionItem.name}（剩余 ${after}${used ? `，本次 -${used}` : ''}）`;
}

// --- 插件入口 --------------------------------------------------------------

export async function run(bot, params = {}, ctx = {}) {
    params = params || {};
    ctx = ctx || {};
    const kind = normalizeKind(params.kind);
    if (!kind) {
        return `未知工作站类型：${params.kind ?? '(空)'}；可用：${Object.keys(BLOCK_NAMES).join('/')}`;
    }
    const action = String(params.action || DEFAULT_ACTIONS[kind] || '').trim().toLowerCase();
    const allowed = ALLOWED_ACTIONS[kind] || [];
    if (!allowed.includes(action)) {
        return `${labelOf(kind)}不支持 action=${params.action || '(空)'}；可用：${allowed.join('/')}`;
    }
    if (!bot) return '工作站插件没有拿到 bot 实例';

    if (kind === 'potion') {
        try {
            return await drinkPotion(bot, params, ctx);
        } catch (err) {
            return `饮用药水失败：${err?.message || err}`;
        }
    }

    const label = labelOf(kind);
    let block = null;
    try {
        block = findStationBlock(bot, kind, params);
    } catch (err) {
        return `查找${label}失败：${err?.message || err}`;
    }
    if (!block) {
        return `附近 ${Math.max(3, Math.min(32, Number(params.radius) || 16))} 格内没有找到${label}（方块 ${stationBlockName(kind) || kind}）；请靠近工作站或传 x/y/z`;
    }

    let win = null;
    try {
        await approachStation(bot, block, ctx);
        let distance = null;
        try {
            if (bot.entity?.position && block.position) {
                distance = bot.entity.position.distanceTo(block.position);
            }
        } catch {}
        if (Number.isFinite(distance) && distance > 4.5) {
            return `走到${label}失败：距离 ${Number(distance).toFixed(1)} 格，超出交互范围`;
        }

        win = await openStationWindow(bot, block, kind);
        assertWindowType(win, kind);

        switch (kind) {
            case 'anvil':
                return action === 'rename'
                    ? await renameItem(bot, win, block, params, ctx)
                    : await repairItem(bot, win, block, params, ctx);
            case 'enchant':
                return await enchantItem(bot, win, block, params, ctx);
            case 'brew':
                return await brewPotion(bot, win, block, params, ctx);
            case 'stonecutter':
                return await cutStone(bot, win, block, params, ctx);
            case 'smithing':
                return await smithUpgrade(bot, win, block, params, ctx);
            case 'grindstone':
                return await disenchant(bot, win, block, params, ctx);
            case 'loom':
                return await applyLoom(bot, win, block, params, ctx);
            case 'cartography':
                return await extendMap(bot, win, block, params, ctx);
            case 'blast_furnace':
            case 'smoker':
                return await smeltIn(bot, win, block, params, ctx);
            default:
                throw new Error(`未实现的工作站类型 ${kind}`);
        }
    } catch (err) {
        return `${label}操作失败：${err?.message || err}`;
    } finally {
        await closeWindow(bot, win);
    }
}

export function dispose() {}
