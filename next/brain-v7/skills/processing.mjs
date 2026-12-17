// 加工与工作站技能：高阶合成链、高炉/烟熏炉、营火、切石机、锻造台、
// 铁砧修复/改名、砂轮、织布机、制图台、附魔台、酿造台、药水与炼药锅。
//
// body 没有原版 GUI 工具，附魔/酿造/铁砧等统一交给热加载插件 station；
// 这里只做原料前置检查与可证伪验收。插件不存在、版本不支持或服务端拒绝时，
// run 保留插件/body 的中文原因，verify 不会因为「成功」文本放过假成功。

import {
    defineSkill, inventoryCount, inventoryDelta, textOf, sleep,
} from './_core.mjs';

const STATION_PLUGIN = 'station';
const STATION_TIMEOUT_MS = 240_000;

const PLUGIN_MISSING_RE = /(没有这个插件|未找到热加载插件|未知插件|不存在[^。\n]*插件|插件[^。\n]*不存在)/i;
const STATION_FAIL_RE = /(失败|异常|报错|错误|不支持|无法|找不到|未找到|超时|timeout|Error|拒绝)/i;
const CRAFT_FAIL_RE = /(材料不足|缺少附近工作台|未知物品|失败|异常|无法合成)/;
const NOT_FOUND_RE = /(没有这个插件|未找到热加载插件|没有找到|找不到|不存在|背包里没有|未加载)/;

function clampInt(value, min, max, fallback = min) {
    const n = Math.round(Number(value));
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, n));
}

function xyz(args) {
    const out = {};
    for (const key of ['x', 'y', 'z']) {
        const n = Number(args?.[key]);
        if (Number.isFinite(n)) out[key] = Math.round(n);
    }
    return out;
}

function hasXyz(args) {
    return ['x', 'y', 'z'].every(key => Number.isFinite(Number(args?.[key])));
}

function countMatching(state, pred) {
    return Object.entries(state?.inventory || {})
        .reduce((sum, [name, n]) => (pred(name) ? sum + Number(n || 0) : sum), 0);
}

/** 原木按树种聚合；同时接受 *_log / *_wood / *_stem / *_hyphae / bamboo_block。 */
function logSpeciesMap(state) {
    const map = new Map();
    for (const [name, raw] of Object.entries(state?.inventory || {})) {
        const n = Number(raw || 0);
        if (n <= 0) continue;
        let species = null;
        if (name === 'bamboo_block') species = 'bamboo';
        else {
            const m = name.match(/^(.+)_(log|wood|stem|hyphae)$/);
            if (m && !/^stripped_/.test(name)) species = m[1];
        }
        if (!species) continue;
        map.set(species, (map.get(species) || 0) + n);
    }
    return map;
}

function logCount(state) {
    return [...logSpeciesMap(state).values()].reduce((a, b) => a + b, 0);
}

function countSpeciesLogs(state, species) {
    return logSpeciesMap(state).get(species) || 0;
}

function planksCount(state) {
    return countMatching(state, n => /_planks$/.test(n));
}

function coalCount(state) {
    return inventoryCount(state, 'coal') + inventoryCount(state, 'charcoal');
}

function plankTypeFor(state, target) {
    if (/_planks$/.test(String(target || ''))) return target;
    const species = [...logSpeciesMap(state).entries()].sort((a, b) => b[1] - a[1])[0];
    if (species) return `${species[0]}_planks`;
    const existing = Object.keys(state?.inventory || {})
        .find(n => /_planks$/.test(n) && Number(state.inventory[n]) > 0);
    return existing || 'oak_planks';
}

/** 把「要合成多少批木板」拆成按树种的原木批次，避免单种原木不够时误判。 */
function planksStepsFromLogs(state, batches) {
    let remaining = batches;
    const steps = [];
    const species = [...logSpeciesMap(state).entries()].sort((a, b) => b[1] - a[1]);
    for (const [name, have] of species) {
        if (remaining <= 0) break;
        const use = Math.min(remaining, have);
        if (use > 0) {
            steps.push({ item: `${name}_planks`, count: use, intermediate: true });
            remaining -= use;
        }
    }
    while (remaining > 0) {
        // 预检查已确认总原木够；这里只在极少数拆分情况下兜底。
        steps.push({ item: plankTypeFor(state, ''), count: remaining, intermediate: true });
        remaining = 0;
    }
    return steps;
}

const TOOL_HEAD = {
    wooden: { key: 'planks', label: '木板(*_planks)' },
    stone: { key: 'cobblestone', label: 'cobblestone' },
    iron: { key: 'iron_ingot', label: 'iron_ingot' },
    golden: { key: 'gold_ingot', label: 'gold_ingot' },
    diamond: { key: 'diamond', label: 'diamond' },
    netherite: { key: 'netherite_ingot', label: 'netherite_ingot' },
};

function toolSpec(item) {
    const m = String(item || '').match(/^(wooden|stone|iron|golden|diamond|netherite)_(pickaxe|axe|sword|shovel|hoe)$/);
    if (!m) return null;
    const head = TOOL_HEAD[m[1]];
    const headCount = /pickaxe|axe/.test(m[2]) ? 3 : /sword|hoe/.test(m[2]) ? 2 : 1;
    return { head: head.key, headCount, label: head.label };
}

function rawNeedHave(state, key) {
    if (key === 'coal') return coalCount(state);
    return inventoryCount(state, key);
}

/**
 * 常见配方链规划。count 与 body craft_item 的 count 一致（合成次数/批数）。
 * 返回 null 表示没有建模该配方，交给 body 自己判断。
 */
function chainPlan(item, count, state) {
    const plan = {
        item, count,
        plankType: plankTypeFor(state, item),
        craftPlanks: 0,
        craftSticks: 0,
        steps: [],
        missing: [],
    };
    if (!item) return plan;
    if (/_planks$/.test(item)) {
        const species = item.replace(/_planks$/, '');
        const logs = countSpeciesLogs(state, species);
        if (logs < count) {
            plan.missing.push(`原木(${species}_log 等) 还缺 ${count - logs} 根（需要 ${count}，背包 ${logs}）`);
        }
        plan.steps.push({ item, count });
        return plan;
    }

    let planksNeed = 0;
    let sticksNeed = 0;
    const rawNeeds = [];

    if (item === 'stick') {
        planksNeed = count * 2;
    } else if (item === 'crafting_table') {
        planksNeed = count * 4;
    } else if (item === 'chest') {
        planksNeed = count * 8;
    } else if (item === 'torch') {
        sticksNeed = count;
        rawNeeds.push({ key: 'coal', label: '煤炭/木炭(coal|charcoal)', need: count });
    } else if (item === 'furnace') {
        rawNeeds.push({ key: 'cobblestone', label: 'cobblestone', need: count * 8 });
    } else if (item === 'bread') {
        rawNeeds.push({ key: 'wheat', label: 'wheat', need: count * 3 });
    } else if (item === 'bucket') {
        rawNeeds.push({ key: 'iron_ingot', label: 'iron_ingot', need: count * 3 });
    } else {
        const tool = toolSpec(item);
        if (!tool) return null;
        if (tool.head === 'planks') planksNeed += tool.headCount * count;
        else rawNeeds.push({ key: tool.head, label: tool.label, need: tool.headCount * count });
        sticksNeed = count * 2;
    }

    const sticksHave = inventoryCount(state, 'stick');
    const sticksToCraft = Math.max(0, sticksNeed - sticksHave);
    const planksForSticks = Math.ceil(sticksToCraft / 4) * 2;
    const planksNeedTotal = planksNeed + planksForSticks;
    const planksHave = planksCount(state);
    const planksShort = Math.max(0, planksNeedTotal - planksHave);

    if (planksShort > 0) {
        const logs = logCount(state);
        const fromLogs = logs * 4;
        if (fromLogs < planksShort) {
            plan.missing.push(`木板(*_planks) 还缺 ${planksShort} 个（背包 ${planksHave}，原木 ${logs} 根可折 ${fromLogs}）`);
        } else {
            plan.craftPlanks = Math.ceil(planksShort / 4);
        }
    }

    for (const need of rawNeeds) {
        const have = rawNeedHave(state, need.key);
        if (have < need.need) {
            plan.missing.push(`${need.label} 还缺 ${need.need - have} 个（需要 ${need.need}，背包 ${have}）`);
        }
    }

    plan.craftSticks = Math.ceil(sticksToCraft / 4);
    if (plan.craftPlanks > 0) plan.steps.push(...planksStepsFromLogs(state, plan.craftPlanks));
    if (plan.craftSticks > 0) plan.steps.push({ item: 'stick', count: plan.craftSticks, intermediate: true });
    plan.steps.push({ item, count });
    return plan;
}

async function callStation(ctx, kind, action, params, { signal, timeoutMs = STATION_TIMEOUT_MS } = {}) {
    const payload = {
        plugin_name: STATION_PLUGIN,
        params: { kind, action, ...params },
    };
    const text = textOf(await ctx.bus.run('use_plugin', payload, {
        priority: 50, timeoutMs, signal,
    }));
    if (PLUGIN_MISSING_RE.test(text)) {
        return { ok: false, text: `热加载插件 station 不存在或未加载：${text}` };
    }
    return { ok: true, text };
}

function activeEffectNames(state) {
    const raw = state?.effects ?? state?.activeEffects ?? state?.potionEffects;
    if (raw === undefined || raw === null) return null;
    if (Array.isArray(raw)) {
        return raw.map(e => String(e?.name ?? e?.id ?? e?.effect ?? e ?? '').toLowerCase()).filter(Boolean);
    }
    if (typeof raw === 'object') {
        return Object.entries(raw)
            .map(([key, value]) => String(value?.name ?? value?.id ?? value?.effect ?? key).toLowerCase())
            .filter(Boolean);
    }
    return null;
}

function xpLevel(state) {
    if (typeof state?.experience === 'number') return state.experience;
    const candidates = [
        state?.experience?.level, state?.experienceLevel, state?.xpLevel, state?.levels,
    ];
    for (const value of candidates) {
        if (Number.isFinite(Number(value))) return Number(value);
    }
    return null;
}

function xpChanges(text) {
    const out = [];
    const re = /经验(?:等级)?\s*(\d+)\s*(?:→|->|=>|至|降到|下降至)\s*(\d+)/g;
    for (const match of String(text || '').matchAll(re)) {
        out.push({ from: Number(match[1]), to: Number(match[2]) });
    }
    return out;
}

function xpDropped(before, after, text) {
    const fromState = xpLevel(before);
    const toState = xpLevel(after);
    if (fromState !== null && toState !== null) return toState < fromState;
    return xpChanges(text).some(x => x.to < x.from);
}

function xpRose(before, after, text) {
    const fromState = xpLevel(before);
    const toState = xpLevel(after);
    if (fromState !== null && toState !== null) return toState > fromState;
    return xpChanges(text).some(x => x.to > x.from);
}

function toolDurabilityPercent(state, item) {
    const list = Array.isArray(state?.toolDurability) ? state.toolDurability : [];
    for (const entry of list) {
        const m = String(entry).match(/^([^:]+):(\d+)%$/);
        if (m && m[1] === item) return Number(m[2]);
    }
    return null;
}

function parseDurabilityChange(text) {
    const m = String(text || '').match(/耐久[^\d]*(\d+)\s*\/\s*(\d+)[^\d]*(?:→|->|=>)[^\d]*(\d+)\s*\/\s*(\d+)/);
    if (!m) return null;
    return {
        before: Number(m[1]),
        maxBefore: Number(m[2]),
        after: Number(m[3]),
        maxAfter: Number(m[4]),
    };
}

function isPotionName(name) {
    return /(^|_)(splash_|lingering_)?potion$/.test(String(name || '')) || name === 'water_bottle';
}

function potionTotal(state) {
    return countMatching(state, isPotionName);
}

function effectMentioned(text) {
    const re = /(力量|迅捷|速度|治疗|再生|生命恢复|抗火|火焰抗性|夜视|隐身|跳跃|幸运|中毒|缓慢|迟缓|虚弱|伤害|水肺|水下呼吸|缓降|发光|飘浮|失明|反胃|饥饿|凋零|不祥之兆|村庄英雄|黑暗|回声|渗透|蓄风|盘丝|寄生|生命提升|伤害吸收|饱和|潮涌能量|海豚的恩惠|霉运|speed|strength|healing|regeneration|fire_resistance|night_vision|invisibility|jump_boost|luck|poison|slowness|weakness|harming|water_breathing|slow_falling|glowing|levitation|blindness|nausea|hunger|wither|bad_omen|hero_of_the_village|darkness|density|breach|wind_burst|oozing|weaving|infested)/i;
    return re.test(String(text || ''));
}

function enchantMentioned(text) {
    const re = /(保护|火焰保护|摔落保护|爆炸保护|弹射物保护|水下呼吸|水下速掘|荆棘|深海探索者|冰霜行者|绑定诅咒|消失诅咒|锋利|亡灵杀手|节肢杀手|击退|火焰附加|抢夺|横扫之刃|效率|精准采集|耐久|时运|力量|冲击|火矢|无限|海之眷顾|饵钓|穿刺|忠诚|引雷|多重射击|快速装填|穿透|经验修补|迅捷潜行|灵魂疾行|protection|fire_protection|feather_falling|blast_protection|projectile_protection|respiration|aqua_affinity|thorns|depth_strider|frost_walker|binding_curse|vanishing_curse|sharpness|smite|bane_of_arthropods|knockback|fire_aspect|looting|sweeping|efficiency|silk_touch|unbreaking|fortune|power|punch|flame|infinity|luck_of_the_sea|lure|impaling|loyalty|channeling|multishot|quick_charge|piercing|mending|swift_sneak|soul_speed|density|breach|wind_burst)/i;
    return re.test(String(text || ''));
}

function smithingOutput(base) {
    const name = String(base || '');
    if (/^diamond_(helmet|chestplate|leggings|boots|sword|pickaxe|axe|shovel|hoe)$/.test(name)) {
        return name.replace(/^diamond_/, 'netherite_');
    }
    return '';
}

function rainHint(state) {
    return state?.env?.isRaining === true
        ? '注意：正在下雨，露天营火会被浇灭，最好在屋檐下操作或改用烟熏炉。'
        : '';
}

function pickNonFood(state, food) {
    const keys = Object.keys(state?.inventory || {}).filter(name => Number(state.inventory[name]) > 0 && name !== food);
    const preferred = [
        /_pickaxe$/, /_axe$/, /_shovel$/, /_sword$/, /^cobblestone$/, /^dirt$/, /^torch$/,
    ];
    for (const re of preferred) {
        const hit = keys.find(name => re.test(name));
        if (hit) return hit;
    }
    const nonFood = keys.find(name => !/(beef|porkchop|chicken|mutton|rabbit|cod|salmon|potato|bread|apple|carrot|kelp|berries|stew|soup|pie|cooked_)/.test(name));
    return nonFood || '';
}

const BLAST_FURNACE_OUTPUT = {
    raw_iron: 'iron_ingot', iron_ore: 'iron_ingot', deepslate_iron_ore: 'iron_ingot',
    raw_gold: 'gold_ingot', gold_ore: 'gold_ingot', deepslate_gold_ore: 'gold_ingot',
    raw_copper: 'copper_ingot', copper_ore: 'copper_ingot', deepslate_copper_ore: 'copper_ingot',
    ancient_debris: 'netherite_scrap',
};

const SMOKER_OUTPUT = {
    beef: 'cooked_beef', porkchop: 'cooked_porkchop', chicken: 'cooked_chicken',
    mutton: 'cooked_mutton', rabbit: 'cooked_rabbit', cod: 'cooked_cod',
    salmon: 'cooked_salmon', potato: 'baked_potato', kelp: 'dried_kelp',
};

const CAMPFIRE_OUTPUT = { ...SMOKER_OUTPUT };

function makeSmeltSkill({ id, kind, label, outputMap, inputHint }) {
    return defineSkill({
        id,
        description: `${label}烧炼/烹饪：通过热加载插件 station 放入 ${inputHint}，成品进背包后按增量验收；插件不存在会明确失败。`,
        tags: [kind, 'smelt', '烧炼', '冶炼', '烹饪', label],
        risk: 'medium',
        schema: {
            type: 'object',
            properties: {
                item: { type: 'string', description: `原料，例如 ${inputHint}` },
                count: { type: 'integer', minimum: 1, maximum: 16 },
                fuel: { type: 'string', description: '可选，指定燃料；默认按 coal/charcoal/planks/log/stick 选择' },
            },
            required: ['item'],
            additionalProperties: false,
        },
        precheck(args, state) {
            const item = String(args?.item || '').trim();
            if (!item) return '缺少 item（原料）';
            if (Object.values(outputMap).includes(item)) {
                return `${item} 已经是${label}成品，item 要填原料（如 ${inputHint}）`;
            }
            if (!state) return null;
            const count = clampInt(args?.count, 1, 16, 1);
            const have = inventoryCount(state, item);
            if (have <= 0) return `背包里没有原料 ${item}；先采集或从箱子取`;
            if (have < count) return `背包里只有 ${have} 个 ${item}，不够烧 ${count} 个；改小 count 或先补料`;
            if (args.fuel && inventoryCount(state, args.fuel) <= 0) {
                return `指定燃料 ${args.fuel} 不在背包里`;
            }
            return null;
        },
        async run(ctx, args, { signal } = {}) {
            const params = {
                item: String(args.item || '').trim(),
                count: clampInt(args.count, 1, 16, 1),
            };
            if (args.fuel) params.fuel = String(args.fuel);
            try {
                const res = await callStation(ctx, kind, 'smelt', params, { signal });
                return { text: res.text };
            } catch (err) {
                return { text: `调用 station 插件失败：${err?.message || err}` };
            }
        },
        verify(before, after, args) {
            const outItem = outputMap[args?.item] || '';
            if (!outItem) {
                return { ok: false, reason: `未建模 ${args?.item || '(空)'} 的${label}成品，无法核对背包增量` };
            }
            const delta = inventoryDelta(before, after, outItem);
            return {
                ok: delta > 0,
                reason: `${outItem} 背包变化 ${delta >= 0 ? '+' : ''}${delta}`,
            };
        },
    });
}

export const processingSkills = {
    craft_chain: defineSkill({
        id: 'craft_chain',
        description: '高阶合成链：先把原木变木板/木棍，再合成工作台、火把、箱子、熔炉、面包、桶或木/石/铁/金/钻石/下界合金工具；缺料直接说明还缺多少。',
        tags: ['craft', '合成', '合成链', '工具', '木板', '木棍'],
        risk: 'low',
        schema: {
            type: 'object',
            properties: {
                item: { type: 'string', description: '目标物品 ID，例如 wooden_pickaxe / chest / torch' },
                count: { type: 'integer', minimum: 1, maximum: 8, description: '合成次数（批数），默认 1' },
            },
            required: ['item'],
            additionalProperties: false,
        },
        precheck(args, state) {
            const item = String(args?.item || '').trim();
            if (!item) return '缺少 item';
            if (!state) return null;
            const count = clampInt(args?.count, 1, 8, 1);
            const plan = chainPlan(item, count, state);
            if (plan && plan.missing.length) {
                return `合成 ${count} 个 ${item} 材料不足：${plan.missing.join('；')}`;
            }
            return null;
        },
        async run(ctx, args, { signal } = {}) {
            const item = String(args?.item || '').trim();
            const count = clampInt(args?.count, 1, 8, 1);
            let before = null;
            try {
                before = await ctx.body.getState({ fresh: true });
            } catch {}
            const plan = before ? chainPlan(item, count, before) : null;
            if (plan && plan.missing.length) {
                return { text: `合成 ${count} 个 ${item} 材料不足：${plan.missing.join('；')}` };
            }
            const steps = plan?.steps?.length ? plan.steps : [{ item, count }];
            const done = [];
            for (const step of steps) {
                let text = '';
                try {
                    text = textOf(await ctx.bus.run('craft_item', {
                        item_name: step.item,
                        count: step.count,
                    }, { priority: 50, timeoutMs: 60_000, signal }));
                } catch (err) {
                    return { text: `合成链在 ${step.item} 步骤失败：${err?.message || err}；已完成：${done.join('；') || '无'}` };
                }
                if (CRAFT_FAIL_RE.test(text)) {
                    return { text: `合成链在 ${step.item} 步骤中断：${text}；已完成：${done.join('；') || '无'}` };
                }
                done.push(`${step.item} x${step.count}`);
            }
            return { text: `合成链完成：${done.join(' → ')}` };
        },
        verify(before, after, args, result) {
            const item = String(args?.item || '');
            const delta = inventoryDelta(before, after, item);
            return {
                ok: delta > 0,
                reason: `${item} 背包变化 ${delta >= 0 ? '+' : ''}${delta}；${textOf(result).slice(0, 120) || 'body 没有返回内容'}`,
            };
        },
    }),

    blast_furnace: makeSmeltSkill({
        id: 'blast_furnace',
        kind: 'blast_furnace',
        label: '高炉',
        outputMap: BLAST_FURNACE_OUTPUT,
        inputHint: 'raw_iron / raw_gold / raw_copper / ancient_debris',
    }),

    smoker: makeSmeltSkill({
        id: 'smoker',
        kind: 'smoker',
        label: '烟熏炉',
        outputMap: SMOKER_OUTPUT,
        inputHint: 'beef / porkchop / chicken / potato',
    }),

    campfire_cook: defineSkill({
        id: 'campfire_cook',
        description: '营火烤食物：手持食物右键营火，等待 30 秒后再右键收取；雨天/火熄灭会明确说明。',
        tags: ['campfire', '营火', '烹饪', '烤食物'],
        risk: 'low',
        schema: {
            type: 'object',
            properties: {
                item: { type: 'string', description: '生食，例如 beef / porkchop / potato' },
                count: { type: 'integer', minimum: 1, maximum: 4 },
                x: { type: 'integer' },
                y: { type: 'integer' },
                z: { type: 'integer' },
            },
            required: ['item', 'x', 'y', 'z'],
            additionalProperties: false,
        },
        precheck(args, state) {
            const item = String(args?.item || '').trim();
            if (!item) return '缺少 item';
            if (!hasXyz(args)) return '缺少营火坐标 x/y/z';
            if (!CAMPFIRE_OUTPUT[item]) return `营火不能烤 ${item}（可用：${Object.keys(CAMPFIRE_OUTPUT).join(', ')}）`;
            if (!state) return null;
            const count = clampInt(args?.count, 1, 4, 1);
            const have = inventoryCount(state, item);
            if (have <= 0) return `背包里没有 ${item}`;
            if (have < count) return `背包里只有 ${have} 个 ${item}，不够放 ${count} 个`;
            return null;
        },
        async run(ctx, args, { signal } = {}) {
            const item = String(args.item || '').trim();
            const count = clampInt(args.count, 1, 4, 1);
            const pos = xyz(args);
            const before = await ctx.body.getState({ fresh: true }).catch(() => null);
            const hint = rainHint(before);
            let placed = '';
            try {
                placed = textOf(await ctx.bus.run('use_on_block', { ...pos, item_name: item }, {
                    priority: 50, timeoutMs: 30_000, signal,
                }));
            } catch (err) {
                return { text: `${hint}把 ${item} 放到营火失败：${err?.message || err}` };
            }
            if (NOT_FOUND_RE.test(placed) || STATION_FAIL_RE.test(placed)) {
                return { text: `${hint}把 ${item} 放到营火失败：${placed}` };
            }
            const wait = typeof ctx?.sleep === 'function' ? ctx.sleep : sleep;
            await wait(30_000);
            if (signal?.aborted) throw new Error('aborted');
            // 收取时换一个非食物物品，避免手里剩下的生食又被放上营火。
            const hold = pickNonFood(before, item);
            if (hold) {
                try {
                    await ctx.bus.run('equip_item', { item_name: hold, destination: 'hand' }, {
                        priority: 50, timeoutMs: 15_000, signal,
                    });
                } catch {}
            }
            let collected = '';
            try {
                collected = textOf(await ctx.bus.run('use_on_block', pos, {
                    priority: 50, timeoutMs: 30_000, signal,
                }));
            } catch (err) {
                return { text: `${hint}等待 30 秒后收取 ${item} 失败：${err?.message || err}` };
            }
            return {
                text: `${hint}营火烤 ${item} x${count}：${placed}；等待 30 秒后收取：${collected}`,
            };
        },
        verify(before, after, args, result) {
            const out = CAMPFIRE_OUTPUT[args?.item] || '';
            if (!out) return { ok: false, reason: `未建模营火产物 ${args?.item || '(空)'}` };
            const delta = inventoryDelta(before, after, out);
            const hint = rainHint(after) || rainHint(before);
            return {
                ok: delta > 0,
                reason: delta > 0
                    ? `${out} 背包变化 +${delta}`
                    : `${hint}没有看到 ${out} 增量；营火可能已熄灭、被雨浇灭或还没烤好（${textOf(result).slice(0, 100)}）`,
            };
        },
    }),

    stonecutter: defineSkill({
        id: 'stonecutter',
        description: '切石机：把石头/台阶/砖等原料切成指定产物；配方选择由 station 插件按输出物品核对。',
        tags: ['stonecutter', '切石机', '切石', '石制'],
        risk: 'low',
        schema: {
            type: 'object',
            properties: {
                item: { type: 'string', description: '原料，例如 stone / cobblestone / stone_bricks' },
                output: { type: 'string', description: '目标产物，例如 stone_stairs / stone_slab' },
                count: { type: 'integer', minimum: 1, maximum: 8 },
                x: { type: 'integer' }, y: { type: 'integer' }, z: { type: 'integer' },
            },
            required: ['item', 'output', 'x', 'y', 'z'],
            additionalProperties: false,
        },
        precheck(args, state) {
            const item = String(args?.item || '').trim();
            const output = String(args?.output || '').trim();
            if (!item) return '缺少 item（原料）';
            if (!output) return '缺少 output（产物）';
            if (item === output) return 'item 和 output 不能相同';
            if (!hasXyz(args)) return '缺少切石机坐标 x/y/z';
            if (!state) return null;
            const count = clampInt(args?.count, 1, 8, 1);
            const have = inventoryCount(state, item);
            if (have < count) return `背包里只有 ${have} 个 ${item}，不够切 ${count} 次`;
            return null;
        },
        async run(ctx, args, { signal } = {}) {
            const params = {
                item: String(args.item || '').trim(),
                output: String(args.output || '').trim(),
                count: clampInt(args.count, 1, 8, 1),
                ...xyz(args),
            };
            try {
                const res = await callStation(ctx, 'stonecutter', 'cut', params, { signal });
                return { text: res.text };
            } catch (err) {
                return { text: `调用 stonecutter 插件失败：${err?.message || err}` };
            }
        },
        verify(before, after, args) {
            const output = String(args?.output || '');
            const delta = inventoryDelta(before, after, output);
            return {
                ok: delta > 0,
                reason: `${output} 背包变化 ${delta >= 0 ? '+' : ''}${delta}`,
            };
        },
    }),

    smithing: defineSkill({
        id: 'smithing',
        description: '锻造台升级：模板+钻石装备+下界合金锭；验收看钻石底件减少且下界合金成品增加。',
        tags: ['smithing', '锻造台', '下界合金', '升级'],
        risk: 'medium',
        schema: {
            type: 'object',
            properties: {
                template: { type: 'string', description: '锻造模板，例如 netherite_upgrade_smithing_template' },
                base: { type: 'string', description: '钻石底件，例如 diamond_pickaxe' },
                addition: { type: 'string', description: '添加物，例如 netherite_ingot' },
                x: { type: 'integer' }, y: { type: 'integer' }, z: { type: 'integer' },
            },
            required: ['template', 'base', 'addition', 'x', 'y', 'z'],
            additionalProperties: false,
        },
        precheck(args, state) {
            const template = String(args?.template || '').trim();
            const base = String(args?.base || '').trim();
            const addition = String(args?.addition || '').trim();
            if (!template) return '缺少 template';
            if (!base) return '缺少 base';
            if (!addition) return '缺少 addition';
            if (!hasXyz(args)) return '缺少锻造台坐标 x/y/z';
            if (!smithingOutput(base)) {
                return `只验证下界合金升级：base 需要 diamond_* 装备，收到 ${base}`;
            }
            if (!state) return null;
            for (const [key, label] of [['template', '模板'], ['base', '底件'], ['addition', '添加物']]) {
                const name = String(args[key] || '');
                if (inventoryCount(state, name) <= 0) return `背包里没有${label} ${name}`;
            }
            return null;
        },
        async run(ctx, args, { signal } = {}) {
            const params = {
                template: String(args.template || '').trim(),
                base: String(args.base || '').trim(),
                addition: String(args.addition || '').trim(),
                ...xyz(args),
            };
            try {
                const res = await callStation(ctx, 'smithing', 'upgrade', params, { signal });
                return { text: res.text };
            } catch (err) {
                return { text: `调用 smithing 插件失败：${err?.message || err}` };
            }
        },
        verify(before, after, args, result) {
            const base = String(args?.base || '');
            const out = smithingOutput(base);
            if (!out) {
                return { ok: false, reason: `未建模 ${base} 的锻造产物，无法核对` };
            }
            const baseDelta = inventoryDelta(before, after, base);
            const outDelta = inventoryDelta(before, after, out);
            return {
                ok: baseDelta < 0 && outDelta > 0,
                reason: `${base} 变化 ${baseDelta}，${out} 变化 ${outDelta >= 0 ? '+' : ''}${outDelta}；${textOf(result).slice(0, 100)}`,
            };
        },
    }),

    anvil_repair: defineSkill({
        id: 'anvil_repair',
        description: '铁砧修复：把物品和材料/第二件同名物品放进铁砧；验收看耐久回读、材料消耗或物品消耗，不能只信「修好」。',
        tags: ['anvil', '铁砧', '修复', '耐久'],
        risk: 'medium',
        schema: {
            type: 'object',
            properties: {
                item: { type: 'string', description: '要修复的物品，例如 diamond_pickaxe' },
                material: { type: 'string', description: '可选修复材料，例如 iron_ingot；不传则用第二件同名物品' },
                x: { type: 'integer' }, y: { type: 'integer' }, z: { type: 'integer' },
            },
            required: ['item', 'x', 'y', 'z'],
            additionalProperties: false,
        },
        precheck(args, state) {
            const item = String(args?.item || '').trim();
            if (!item) return '缺少 item';
            if (!hasXyz(args)) return '缺少铁砧坐标 x/y/z';
            if (!state) return null;
            const have = inventoryCount(state, item);
            if (have <= 0) return `背包里没有要修复的 ${item}`;
            const material = String(args?.material || '').trim();
            if (material) {
                const matHave = inventoryCount(state, material);
                if (matHave <= 0) return `背包里没有修复材料 ${material}`;
                if (material === item && have < 2) return `修复 ${item} 需要两件，或指定其他材料`;
            }
            // 不传 material 时由 station 插件自动选第二件同名物品或对应修复材料。
            return null;
        },
        async run(ctx, args, { signal } = {}) {
            const params = {
                item: String(args.item || '').trim(),
                ...xyz(args),
            };
            if (args.material) params.material = String(args.material);
            try {
                const res = await callStation(ctx, 'anvil', 'repair', params, { signal });
                return { text: res.text };
            } catch (err) {
                return { text: `调用 anvil 插件失败：${err?.message || err}` };
            }
        },
        verify(before, after, args, result) {
            const item = String(args?.item || '');
            const text = textOf(result);
            const beforePct = toolDurabilityPercent(before, item);
            const afterPct = toolDurabilityPercent(after, item);
            const durability = parseDurabilityChange(text);
            const material = String(args?.material || '');
            const materialDown = material ? inventoryDelta(before, after, material) < 0 : false;
            const itemDown = inventoryDelta(before, after, item) < 0;
            const itemStillThere = inventoryCount(after, item) > 0;
            const stateDurabilityUp = beforePct !== null && afterPct !== null && afterPct > beforePct;
            const textDurabilityUp = Boolean(durability && durability.after > durability.before);
            const evidence = [];
            if (stateDurabilityUp) evidence.push(`耐久 ${beforePct}%→${afterPct}%`);
            if (textDurabilityUp) evidence.push(`耐久 ${durability.before}/${durability.maxBefore}→${durability.after}/${durability.maxAfter}`);
            if (materialDown) evidence.push(`${material} 减少`);
            if (itemDown) evidence.push(`${item} 数量减少（合并修复）`);
            return {
                ok: itemStillThere && (stateDurabilityUp || textDurabilityUp || materialDown || itemDown),
                reason: evidence.length
                    ? `${itemStillThere ? '' : `${item} 已不在背包；`}${evidence.join('；')}`
                    : `只看到「修好」文本，没有耐久回读或材料/物品消耗：${text.slice(0, 120) || '插件没有返回内容'}`,
            };
        },
    }),

    anvil_rename: defineSkill({
        id: 'anvil_rename',
        description: '铁砧改名：验收要求文本含新名字，并且经验等级下降（或至少读到经验回读）；经验没回读时明确标出。',
        tags: ['anvil', '铁砧', '改名', '命名'],
        risk: 'medium',
        schema: {
            type: 'object',
            properties: {
                item: { type: 'string', description: '要改名的物品' },
                name: { type: 'string', maxLength: 35, description: '新名字（最多 35 字符）' },
                x: { type: 'integer' }, y: { type: 'integer' }, z: { type: 'integer' },
            },
            required: ['item', 'name', 'x', 'y', 'z'],
            additionalProperties: false,
        },
        precheck(args, state) {
            const item = String(args?.item || '').trim();
            const name = String(args?.name || '').trim();
            if (!item) return '缺少 item';
            if (!name) return '缺少 name';
            if (name.length > 35) return 'name 超过铁砧上限 35 个字符';
            if (!hasXyz(args)) return '缺少铁砧坐标 x/y/z';
            if (state && inventoryCount(state, item) <= 0) return `背包里没有 ${item}`;
            return null;
        },
        async run(ctx, args, { signal } = {}) {
            const params = {
                item: String(args.item || '').trim(),
                name: String(args.name || '').trim(),
                ...xyz(args),
            };
            try {
                const res = await callStation(ctx, 'anvil', 'rename', params, { signal });
                return { text: res.text };
            } catch (err) {
                return { text: `调用 anvil 插件失败：${err?.message || err}` };
            }
        },
        verify(before, after, args, result) {
            const name = String(args?.name || '').trim();
            const text = textOf(result);
            const nameInText = Boolean(name) && text.includes(name);
            const xpDown = xpDropped(before, after, text);
            const xpKnown = xpLevel(before) !== null && xpLevel(after) !== null;
            if (!nameInText) {
                return { ok: false, reason: `返回文本里没有新名字「${name}」：${text.slice(0, 120) || '没有返回内容'}` };
            }
            if (!xpDown) {
                return {
                    ok: false,
                    reason: xpKnown
                        ? `经验等级 ${xpLevel(before)}→${xpLevel(after)} 没有下降（未回读或未扣经验），改名可能未生效：${text.slice(0, 100)}`
                        : `文本含新名字，但经验等级未回读且没有材料消耗，无法证明改名生效：${text.slice(0, 100)}`,
                };
            }
            return { ok: true, reason: `文本含新名字「${name}」，经验等级下降：${text.slice(0, 100)}` };
        },
    }),

    grindstone: defineSkill({
        id: 'grindstone',
        description: '砂轮祛魔：验收要求文本含「移除附魔」，并核对经验增加；经验无法回读时至少要求物品仍在且文本明确。',
        tags: ['grindstone', '砂轮', '祛魔', '附魔'],
        risk: 'medium',
        schema: {
            type: 'object',
            properties: {
                item: { type: 'string', description: '要祛魔的物品' },
                x: { type: 'integer' }, y: { type: 'integer' }, z: { type: 'integer' },
            },
            required: ['item', 'x', 'y', 'z'],
            additionalProperties: false,
        },
        precheck(args, state) {
            const item = String(args?.item || '').trim();
            if (!item) return '缺少 item';
            if (!hasXyz(args)) return '缺少砂轮坐标 x/y/z';
            if (state && inventoryCount(state, item) <= 0) return `背包里没有 ${item}`;
            return null;
        },
        async run(ctx, args, { signal } = {}) {
            try {
                const res = await callStation(ctx, 'grindstone', 'disenchant', {
                    item: String(args.item || '').trim(),
                    ...xyz(args),
                }, { signal });
                return { text: res.text };
            } catch (err) {
                return { text: `调用 grindstone 插件失败：${err?.message || err}` };
            }
        },
        verify(before, after, args, result) {
            const text = textOf(result);
            const removed = /移除附魔(?!失败)|附魔已移除|已移除附魔/.test(text);
            const item = String(args?.item || '');
            const itemStillThere = inventoryCount(after, item) > 0;
            const xpUp = xpRose(before, after, text);
            const xpKnown = xpLevel(before) !== null && xpLevel(after) !== null;
            if (!removed) {
                return { ok: false, reason: `返回文本没有明确「移除附魔」：${text.slice(0, 120) || '没有返回内容'}` };
            }
            if (xpKnown) {
                return { ok: xpUp, reason: xpUp ? `附魔已移除，经验增加：${text.slice(0, 100)}` : `附魔文本成功但经验没有增加：${text.slice(0, 100)}` };
            }
            return {
                ok: itemStillThere,
                reason: itemStillThere
                    ? `附魔已移除；经验未回读，只核对到 ${item} 仍在背包（${text.slice(0, 80)}）`
                    : `附魔文本成功但 ${item} 不在背包，无法确认物品还在`,
            };
        },
    }),

    loom: defineSkill({
        id: 'loom',
        description: '织布机：把旗帜+染料+图案做成带图案旗帜；验收看旗帜数量变化或返回文本里的图案名。',
        tags: ['loom', '织布机', '旗帜', '图案'],
        risk: 'low',
        schema: {
            type: 'object',
            properties: {
                banner: { type: 'string', description: '旗帜，例如 white_banner' },
                pattern: { type: 'string', description: '图案，例如 flower_banner_pattern 或 pattern_index' },
                dye: { type: 'string', description: '染料，例如 red_dye' },
                x: { type: 'integer' }, y: { type: 'integer' }, z: { type: 'integer' },
            },
            required: ['banner', 'pattern', 'dye', 'x', 'y', 'z'],
            additionalProperties: false,
        },
        precheck(args, state) {
            const banner = String(args?.banner || '').trim();
            const pattern = String(args?.pattern || '').trim();
            const dye = String(args?.dye || '').trim();
            if (!banner) return '缺少 banner';
            if (!pattern) return '缺少 pattern';
            if (!dye) return '缺少 dye';
            if (!hasXyz(args)) return '缺少织布机坐标 x/y/z';
            if (!state) return null;
            if (inventoryCount(state, banner) <= 0) return `背包里没有 ${banner}`;
            if (inventoryCount(state, dye) <= 0) return `背包里没有染料 ${dye}`;
            return null;
        },
        async run(ctx, args, { signal } = {}) {
            try {
                const res = await callStation(ctx, 'loom', 'apply', {
                    banner: String(args.banner || '').trim(),
                    pattern: String(args.pattern || '').trim(),
                    dye: String(args.dye || '').trim(),
                    ...xyz(args),
                }, { signal });
                return { text: res.text };
            } catch (err) {
                return { text: `调用 loom 插件失败：${err?.message || err}` };
            }
        },
        verify(before, after, args, result) {
            const banner = String(args?.banner || '');
            const dye = String(args?.dye || '');
            const pattern = String(args?.pattern || '');
            const text = textOf(result);
            const bannerDown = inventoryDelta(before, after, banner) < 0;
            const patternInText = Boolean(pattern) && text.toLowerCase().includes(pattern.toLowerCase());
            return {
                ok: bannerDown || (patternInText && !STATION_FAIL_RE.test(text)),
                reason: [
                    `${banner} 变化 ${inventoryDelta(before, after, banner)}`,
                    `${dye} 变化 ${inventoryDelta(before, after, dye)}`,
                    patternInText ? `文本含图案 ${pattern}` : '文本未回读图案',
                ].join('；'),
            };
        },
    }),

    cartography: defineSkill({
        id: 'cartography',
        description: '制图台：扩展地图（paper）或锁定地图（glass_pane）；验收优先看输出物品增量，原地转换时看纸张消耗且地图仍在。',
        tags: ['cartography', '制图台', '地图', '锁定地图'],
        risk: 'low',
        schema: {
            type: 'object',
            properties: {
                map: { type: 'string', description: '地图物品，例如 filled_map' },
                paper: { type: 'string', description: '扩展用纸 paper；锁定时可传 glass_pane' },
                output: { type: 'string', enum: ['map', 'locked_map'], description: 'map=扩展，locked_map=锁定' },
                x: { type: 'integer' }, y: { type: 'integer' }, z: { type: 'integer' },
            },
            required: ['x', 'y', 'z'],
            additionalProperties: false,
        },
        precheck(args, state) {
            if (!hasXyz(args)) return '缺少制图台坐标 x/y/z';
            const output = String(args?.output || 'map');
            if (!['map', 'locked_map'].includes(output)) return 'output 只能是 map 或 locked_map';
            if (!state) return null;
            const map = String(args?.map || '');
            if (map && inventoryCount(state, map) <= 0) return `背包里没有地图 ${map}`;
            if (!map && countMatching(state, n => n === 'filled_map' || n === 'map') <= 0) {
                return '背包里没有可扩展/锁定的地图（filled_map/map）';
            }
            const addition = String(args?.paper || (output === 'locked_map' ? 'glass_pane' : 'paper'));
            if (inventoryCount(state, addition) <= 0) return `背包里没有 ${addition}`;
            return null;
        },
        async run(ctx, args, { signal } = {}) {
            const output = String(args.output || 'map');
            const params = {
                ...xyz(args),
                output,
            };
            if (args.map) params.map = String(args.map);
            if (args.paper) params.paper = String(args.paper);
            try {
                const res = await callStation(ctx, 'cartography', output === 'locked_map' ? 'lock' : 'extend', params, { signal });
                return { text: res.text };
            } catch (err) {
                return { text: `调用 cartography 插件失败：${err?.message || err}` };
            }
        },
        verify(before, after, args, result) {
            const output = String(args?.output || 'map');
            const candidates = output === 'locked_map'
                ? ['locked_map', 'filled_map']
                : ['map', 'filled_map'];
            let delta = 0;
            for (const name of candidates) {
                delta = Math.max(delta, inventoryDelta(before, after, name));
            }
            const mapName = String(args?.map || 'filled_map');
            const addition = String(args?.paper || (output === 'locked_map' ? 'glass_pane' : 'paper'));
            const additionDown = inventoryDelta(before, after, addition) < 0;
            const mapStillThere = inventoryCount(after, mapName) > 0
                || candidates.some(name => inventoryCount(after, name) > 0);
            return {
                ok: delta > 0 || (additionDown && mapStillThere && !STATION_FAIL_RE.test(textOf(result))),
                reason: delta > 0
                    ? `${output} 背包变化 +${delta}`
                    : additionDown && mapStillThere
                        ? `地图原地转换（数量不变），${addition} 已消耗`
                        : `没有看到 ${output} 增量或 ${addition} 消耗：${textOf(result).slice(0, 100)}`,
            };
        },
    }),

    enchant: defineSkill({
        id: 'enchant',
        description: '附魔台：请求 1-30 级附魔；验收要求文本出现附魔名，并且青金石真实减少（有经验回读时还要求经验下降）。',
        tags: ['enchant', '附魔台', '附魔', '青金石'],
        risk: 'medium',
        schema: {
            type: 'object',
            properties: {
                item: { type: 'string', description: '要附魔的物品' },
                level: { type: 'integer', minimum: 1, maximum: 30, description: '期望等级，默认 30' },
                x: { type: 'integer' }, y: { type: 'integer' }, z: { type: 'integer' },
            },
            required: ['item', 'x', 'y', 'z'],
            additionalProperties: false,
        },
        precheck(args, state) {
            const item = String(args?.item || '').trim();
            if (!item) return '缺少 item';
            if (!hasXyz(args)) return '缺少附魔台坐标 x/y/z';
            if (!state) return null;
            if (inventoryCount(state, item) <= 0) return `背包里没有 ${item}`;
            if (inventoryCount(state, 'lapis_lazuli') <= 0) return '附魔需要青金石(lapis_lazuli)，背包里没有';
            return null;
        },
        async run(ctx, args, { signal } = {}) {
            try {
                const res = await callStation(ctx, 'enchant', 'enchant', {
                    item: String(args.item || '').trim(),
                    level: clampInt(args.level, 1, 30, 30),
                    ...xyz(args),
                }, { signal });
                return { text: res.text };
            } catch (err) {
                return { text: `调用 enchant 插件失败：${err?.message || err}` };
            }
        },
        verify(before, after, args, result) {
            const text = textOf(result);
            const lapisDelta = inventoryDelta(before, after, 'lapis_lazuli');
            const lapisDown = lapisDelta < 0;
            const mentioned = enchantMentioned(text);
            const xpBefore = xpLevel(before);
            const xpAfter = xpLevel(after);
            const xpKnown = xpBefore !== null && xpAfter !== null;
            const xpDown = xpDropped(before, after, text);
            if (STATION_FAIL_RE.test(text) && !/(附魔成功|获得\s*\S+|已完成附魔)/.test(text)) {
                return { ok: false, reason: `附魔返回失败文本：${text.slice(0, 120)}` };
            }
            if (!lapisDown) {
                return { ok: false, reason: `文本称附魔成功，但青金石没有减少（变化 ${lapisDelta}）：${text.slice(0, 100)}` };
            }
            if (!mentioned) {
                return { ok: false, reason: `青金石减少了，但返回文本没有附魔名/等级：${text.slice(0, 100)}` };
            }
            if (xpKnown && !xpDown) {
                return { ok: false, reason: `附魔文本成功但经验等级没有下降（${xpBefore}→${xpAfter}）` };
            }
            return {
                ok: true,
                reason: `青金石 ${lapisDelta}，文本含附魔；${xpKnown ? `经验 ${xpBefore}→${xpAfter}` : '经验未回读'}`,
            };
        },
    }),

    brew: defineSkill({
        id: 'brew',
        description: '酿造台：把药水+原料+烈焰粉放进酿造台；验收要求原料减少且返回文本含药水效果。',
        tags: ['brew', '酿造台', '药水', '酿造'],
        risk: 'medium',
        schema: {
            type: 'object',
            properties: {
                potion: { type: 'string', description: '基础药水，例如 water_bottle 或 potion' },
                ingredient: { type: 'string', description: '原料，例如 nether_wart / blaze_powder' },
                fuel: { type: 'string', description: '燃料，默认 blaze_powder' },
                count: { type: 'integer', minimum: 1, maximum: 3 },
                x: { type: 'integer' }, y: { type: 'integer' }, z: { type: 'integer' },
            },
            required: ['potion', 'ingredient', 'x', 'y', 'z'],
            additionalProperties: false,
        },
        precheck(args, state) {
            const potion = String(args?.potion || '').trim();
            const ingredient = String(args?.ingredient || '').trim();
            if (!potion) return '缺少 potion';
            if (!ingredient) return '缺少 ingredient';
            if (!hasXyz(args)) return '缺少酿造台坐标 x/y/z';
            if (!state) return null;
            if (potionTotal(state) <= 0) return `背包里没有药水（${potion}）`;
            if (inventoryCount(state, ingredient) <= 0) return `背包里没有原料 ${ingredient}`;
            if (args.fuel && inventoryCount(state, args.fuel) <= 0) return `背包里没有燃料 ${args.fuel}`;
            return null;
        },
        async run(ctx, args, { signal } = {}) {
            const params = {
                potion: String(args.potion || '').trim(),
                ingredient: String(args.ingredient || '').trim(),
                count: clampInt(args.count, 1, 3, 1),
                ...xyz(args),
            };
            if (args.fuel) params.fuel = String(args.fuel);
            try {
                const res = await callStation(ctx, 'brew', 'brew', params, { signal });
                return { text: res.text };
            } catch (err) {
                return { text: `调用 brew 插件失败：${err?.message || err}` };
            }
        },
        verify(before, after, args, result) {
            const ingredient = String(args?.ingredient || '');
            const ingDelta = inventoryDelta(before, after, ingredient);
            const text = textOf(result);
            const effect = effectMentioned(text);
            const failed = STATION_FAIL_RE.test(text);
            return {
                ok: !failed && ingDelta < 0 && effect,
                reason: [
                    `${ingredient} 变化 ${ingDelta}`,
                    effect ? '文本含药水效果' : '文本未读到药水效果',
                    failed ? '返回文本含失败' : '',
                ].filter(Boolean).join('；'),
            };
        },
    }),

    drink_potion: defineSkill({
        id: 'drink_potion',
        description: '喝药水：通过 station 插件的 potion/drink 动作饮用；验收要求药水减少，state 有 effects 时还要求出现效果。',
        tags: ['potion', '药水', '饮用', '喝'],
        risk: 'low',
        schema: {
            type: 'object',
            properties: {
                potion: { type: 'string', description: '可选，指定药水名；不传则喝背包里第一瓶' },
            },
            additionalProperties: false,
        },
        precheck(args, state) {
            if (!state) return null;
            if (potionTotal(state) <= 0) return '背包里没有可喝的药水';
            const potion = String(args?.potion || '').trim();
            if (potion && inventoryCount(state, potion) <= 0 && potionTotal(state) <= 0) {
                return `背包里没有 ${potion}`;
            }
            return null;
        },
        async run(ctx, args, { signal } = {}) {
            const params = args?.potion ? { potion: String(args.potion) } : {};
            try {
                const res = await callStation(ctx, 'potion', 'drink', params, {
                    signal, timeoutMs: 30_000,
                });
                return { text: res.text };
            } catch (err) {
                return { text: `调用 potion 插件失败：${err?.message || err}` };
            }
        },
        verify(before, after, args, result) {
            const text = textOf(result);
            const potion = String(args?.potion || '');
            const exactDelta = potion ? inventoryDelta(before, after, potion) : 0;
            const totalDelta = potionTotal(after) - potionTotal(before);
            const down = totalDelta < 0 || exactDelta < 0;
            if (STATION_FAIL_RE.test(text) && !/(饮下|喝下|服用|已饮用)/.test(text)) {
                return { ok: false, reason: `饮用药水返回失败文本：${text.slice(0, 120)}` };
            }
            if (!down) {
                return { ok: false, reason: `药水没有减少（总量变化 ${totalDelta}）：${text.slice(0, 100)}` };
            }
            const effects = activeEffectNames(after);
            if (effects === null) {
                return {
                    ok: true,
                    reason: `药水减少 ${Math.abs(totalDelta)}；state 没有 effects 字段，只按数量+文本核对：${text.slice(0, 80)}`,
                };
            }
            if (!effects.length) {
                return { ok: false, reason: `药水减少了，但 state.effects 为空，没有读到效果` };
            }
            const wanted = potion.toLowerCase();
            const generic = !wanted || /^(potion|splash_potion|lingering_potion|water_bottle)$/.test(wanted);
            const matched = generic || effects.some(effect => wanted.includes(effect) || effect.includes(wanted.replace(/^potion_of_/, '')));
            return {
                ok: matched,
                reason: matched
                    ? `药水减少，state.effects=${effects.join('、')}`
                    : `药水减少，但 state.effects=${effects.join('、')} 与 ${potion} 不匹配`,
            };
        },
    }),

    cauldron: defineSkill({
        id: 'cauldron',
        description: '炼药锅：用水桶装满、用空桶取水、或用皮革靴清洗；验收看桶/物品真实变化。',
        tags: ['cauldron', '炼药锅', '水桶', '清洗'],
        risk: 'low',
        schema: {
            type: 'object',
            properties: {
                action: { type: 'string', enum: ['fill', 'empty', 'clean'] },
                item: { type: 'string', description: '可选，指定手持物品；fill 默认 water_bucket，empty 默认 bucket' },
                x: { type: 'integer' }, y: { type: 'integer' }, z: { type: 'integer' },
            },
            required: ['action', 'x', 'y', 'z'],
            additionalProperties: false,
        },
        precheck(args, state) {
            const action = String(args?.action || '').trim();
            if (!['fill', 'empty', 'clean'].includes(action)) return 'action 只能是 fill / empty / clean';
            if (!hasXyz(args)) return '缺少炼药锅坐标 x/y/z';
            const item = String(args?.item || '').trim()
                || (action === 'fill' ? 'water_bucket' : action === 'empty' ? 'bucket' : '');
            if (action === 'clean' && !item) return 'clean 需要 item（例如 leather_boots）';
            if (!state) return null;
            if (inventoryCount(state, item) <= 0) return `背包里没有 ${item}`;
            return null;
        },
        async run(ctx, args, { signal } = {}) {
            const action = String(args.action || '').trim();
            const item = String(args.item || '').trim()
                || (action === 'fill' ? 'water_bucket' : action === 'empty' ? 'bucket' : '');
            if (!item) return { text: 'clean 需要 item（例如 leather_boots）' };
            const actionLabel = { fill: '装水', empty: '取水', clean: '清洗' }[action] || action;
            try {
                const text = textOf(await ctx.bus.run('use_on_block', {
                    ...xyz(args), item_name: item,
                }, { priority: 50, timeoutMs: 30_000, signal }));
                return { text: `炼药锅${actionLabel}（手持 ${item}）：${text}` };
            } catch (err) {
                return { text: `炼药锅${actionLabel}失败：${err?.message || err}` };
            }
        },
        verify(before, after, args, result) {
            const action = String(args?.action || '');
            const text = textOf(result);
            if (STATION_FAIL_RE.test(text) || NOT_FOUND_RE.test(text)) {
                return { ok: false, reason: `工具报告失败：${text.slice(0, 120)}` };
            }
            const item = String(args?.item || '').trim()
                || (action === 'fill' ? 'water_bucket' : action === 'empty' ? 'bucket' : '');
            if (action === 'fill') {
                const bucketUp = inventoryDelta(before, after, 'bucket') > 0;
                const waterDown = inventoryDelta(before, after, 'water_bucket') < 0;
                return { ok: bucketUp && waterDown, reason: `bucket ${inventoryDelta(before, after, 'bucket')}，water_bucket ${inventoryDelta(before, after, 'water_bucket')}` };
            }
            if (action === 'empty') {
                const bucketDown = inventoryDelta(before, after, 'bucket') < 0;
                const waterUp = inventoryDelta(before, after, 'water_bucket') > 0;
                return { ok: bucketDown && waterUp, reason: `bucket ${inventoryDelta(before, after, 'bucket')}，water_bucket ${inventoryDelta(before, after, 'water_bucket')}` };
            }
            const stillThere = inventoryCount(after, item) > 0;
            const washed = /清洗|清洁|褪色|洗去|washed/.test(text);
            return {
                ok: stillThere && washed,
                reason: stillThere && washed
                    ? `${item} 仍在背包，文本确认清洗`
                    : `清洗证据不足（${item} ${stillThere ? '仍在' : '不在'}，文本 ${washed ? '含清洗' : '不含清洗'}）`,
            };
        },
    }),
};
