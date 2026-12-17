// Tool / weapon / armor switching skills.
//
// mineflayer-tool already knows how to equip *a* tool; this layer holds the
// Minecraft decisions the body cannot make on its own: which tool class a block
// actually needs, the minimum material tier (a stone pickaxe cannot take
// diamond ore), durability bookkeeping, weapon choice (sword > axe), armor slot
// priority, and an honest readback of what is really in hand / on the body.
//
// Tier scale used everywhere below:
//   wooden/golden = 1 (golden is fast but brittle -> skipped unless allow_golden)
//   stone = 2, iron = 3, diamond = 4, netherite = 5
//
// Block requirements follow vanilla Minecraft, which is stricter than the
// earlier draft table: iron/copper/lapis ore need a stone pickaxe (tier 2),
// gold/redstone/diamond/emerald ore need an iron pickaxe (tier 3), and
// obsidian/ancient debris need a diamond pickaxe (tier 4).

import {
    defineSkill, inventoryCount, inventoryDelta, notFailed, textOf,
} from './_core.mjs';

const MIN_DURABILITY = 8; // 低于这个百分比视为快坏了，不再拿去干硬活

const MATERIAL_TIER = { wooden: 1, golden: 1, stone: 2, iron: 3, diamond: 4, netherite: 5 };
const MAT_LABEL = { 1: '木', 2: '石', 3: '铁', 4: '钻石', 5: '下界合金' };
const TIER_MATERIAL = { 1: 'wooden', 2: 'stone', 3: 'iron', 4: 'diamond', 5: 'netherite' };

const TOOL_FORM = {
    pickaxe: 'pickaxe', axe: 'axe', shovel: 'shovel', hoe: 'hoe', sword: 'sword',
    helmet: 'armor', chestplate: 'armor', leggings: 'armor', boots: 'armor',
};
const SPECIAL_KIND = {
    shears: 'shears', trident: 'trident', mace: 'mace',
    shield: 'shield', bow: 'bow', crossbow: 'crossbow', elytra: 'elytra',
};
const KIND_TEXT = { pickaxe: '镐', axe: '斧', shovel: '锹', hoe: '锄头', shears: '剪刀', sword: '剑', armor: '护甲' };

const ARMOR_SLOTS = ['head', 'torso', 'legs', 'feet'];
const ARMOR_SLOT_OF = { helmet: 'head', chestplate: 'torso', leggings: 'legs', boots: 'feet' };
const ARMOR_SCORE = { netherite: 20, diamond: 16, iron: 12, chainmail: 10, golden: 8, leather: 4 };
const ARMOR_SLOT_TEXT = { head: '头', torso: '胸', legs: '腿', feet: '脚' };

// 方块 -> 工具类 + 最低镐级。顺序有意义：先匹配最硬的矿，再匹配普通石类，
// 最后才是木/土/作物，避免 sandstone 被 shovel 抢走。
const BLOCK_TOOL_RULES = [
    { re: /(obsidian|ancient_debris|crying_obsidian|respawn_anchor|netherite_block)$/, kind: 'pickaxe', need: 4 },
    { re: /(diamond|emerald|gold|redstone)_ore$/, kind: 'pickaxe', need: 3 },
    { re: /(iron|copper|lapis)_ore$/, kind: 'pickaxe', need: 2 },
    { re: /(leaves|wool|cobweb|vine)$/, kind: 'shears', need: 0 },
    { re: /(log|wood|stem|hyphae|planks|crafting_table|chest|barrel|bookshelf|fence|door|sign|ladder|lectern|beehive|jukebox|composter)$/, kind: 'axe', need: 0 },
    { re: /(farmland|wheat|carrots|potatoes|beetroots|nether_wart)/, kind: 'hoe', need: 0 },
    { re: /(stone|deepslate|cobblestone|furnace|iron_block|gold_block|diamond_block|emerald_block|copper_block|lapis_block|redstone_block|bricks|basalt|blackstone|andesite|diorite|granite|tuff|calcite|amethyst|quartz|sandstone|prismarine|purpur|terracotta|concrete|netherrack)/, kind: 'pickaxe', need: 1 },
    { re: /(dirt|grass_block|sand|gravel|clay|snow|soul_sand|soul_soil|podzol|mycelium|mud|powder_snow)/, kind: 'shovel', need: 0 },
];

// 食物优先级：熟肉 > 金苹果 > 面包/烤土豆 > 生作物
const FOOD_PRIORITY = [
    'cooked_beef', 'cooked_porkchop', 'cooked_mutton', 'cooked_chicken',
    'cooked_salmon', 'cooked_cod', 'golden_apple', 'bread', 'baked_potato',
    'pumpkin_pie', 'apple', 'carrot', 'potato', 'beetroot', 'melon_slice',
    'sweet_berries', 'glow_berries', 'dried_kelp', 'cookie',
];
const FOOD_RE = /(cooked_|bread|apple|carrot|potato|beetroot|melon_slice|sweet_berries|glow_berries|dried_kelp|cookie|beef|porkchop|mutton|chicken|cod\b|salmon|rabbit|stew)/;

// 建筑材料：手上有方块才能放
const BUILD_RE = /(planks|cobblestone|stone|dirt|sand|glass|bricks|wool|concrete|terracotta|deepslate|log|_wood|_stem)/;

function normalizeName(name) {
    return String(name || '').trim().toLowerCase().replace(/^minecraft:/, '');
}

/** 快照里的 toolDurability 形如 "iron_pickaxe:87%"，同名取最低值。 */
function durabilityMap(state) {
    const out = {};
    for (const raw of state?.toolDurability || []) {
        const m = /^(.+?):(\d{1,3})%$/.exec(String(raw).trim());
        if (!m) continue;
        const name = normalizeName(m[1]);
        const pct = Math.max(0, Math.min(100, Number(m[2])));
        out[name] = name in out ? Math.min(out[name], pct) : pct;
    }
    return out;
}

function armorScore(item) {
    const byMaterial = ARMOR_SCORE[item?.material];
    if (byMaterial) return byMaterial;
    // 海龟壳：护甲值与铁同级，另有水下呼吸，单独给分
    return item?.name === 'turtle_helmet' ? 11 : 0;
}

function parseItem(rawName) {
    const name = normalizeName(rawName);
    const m = /^(wooden|golden|stone|iron|diamond|netherite)_([a-z_]+)$/.exec(name);
    const material = m ? m[1] : null;
    const form = m ? m[2] : name;
    const kind = TOOL_FORM[form] || SPECIAL_KIND[name] || 'item';
    const armorSlot = ARMOR_SLOT_OF[form] || (name === 'turtle_helmet' ? 'head' : null);
    return {
        name,
        material,
        form,
        kind,
        tier: material ? MATERIAL_TIER[material] : 0,
        armorSlot,
        score: armorScore({ material, name }),
    };
}

function tierLabel(item) {
    if (!item) return '无分级';
    if (!item.tier) return '无分级';
    return `tier ${item.tier} ${MAT_LABEL[item.tier]}级`;
}

function durabilityText(item) {
    return item?.durability === null || item?.durability === undefined ? '' : `，耐久 ${item.durability}%`;
}

function inventoryItems(state) {
    return Object.entries(state?.inventory || {})
        .filter(([, count]) => Number(count) > 0)
        .map(([name, count]) => ({ name: normalizeName(name), count: Number(count) }));
}

function withDurability(state, list) {
    const dur = durabilityMap(state);
    return list.map(it => ({ ...it, durability: it.name in dur ? dur[it.name] : null }));
}

function toolForBlock(blockName) {
    const block = normalizeName(blockName);
    if (!block) return { kind: 'pickaxe', need: 0, why: '没给方块名，按挖矿默认选镐' };
    for (const rule of BLOCK_TOOL_RULES) {
        if (rule.re.test(block)) {
            const needText = rule.need > 0 ? `，至少 ${MAT_LABEL[rule.need]}级` : '';
            return { kind: rule.kind, need: rule.need, why: `挖 ${block} 用${KIND_TEXT[rule.kind]}${needText}` };
        }
    }
    return { kind: 'hand', need: 0, why: `${block} 手挖就够` };
}

/** 同一工具类里挑：tier 最高 -> 耐久最高；默认不碰金工具。 */
function toolCandidates(state, kind, allowGolden) {
    return withDurability(state, inventoryItems(state).map(it => parseItem(it.name)))
        .filter(it => it.kind === kind)
        .filter(it => it.kind === 'shears' || it.tier > 0)
        .filter(it => allowGolden || it.material !== 'golden')
        .filter(it => it.durability === null || it.durability >= MIN_DURABILITY)
        .sort((a, b) => b.tier - a.tier || (b.durability ?? 100) - (a.durability ?? 100));
}

function weaponScore(item) {
    if (item.kind === 'mace') return 500;
    if (item.kind === 'trident') return 450;
    if (item.kind === 'sword') return 300 + item.tier * 10;
    if (item.kind === 'axe') return 200 + item.tier * 10;
    return 0;
}

/** 武器：剑永远优先于斧（同级别），重锤/三叉戟视为更高伤害。 */
function weaponCandidates(state, allowGolden) {
    return withDurability(state, inventoryItems(state).map(it => parseItem(it.name)))
        .filter(it => ['sword', 'axe', 'mace', 'trident'].includes(it.kind))
        .filter(it => allowGolden || it.material !== 'golden')
        .filter(it => it.durability === null || it.durability >= MIN_DURABILITY)
        .sort((a, b) => weaponScore(b) - weaponScore(a));
}

function armorCandidates(state) {
    return inventoryItems(state)
        .map(it => parseItem(it.name))
        .filter(it => it.kind === 'armor' && it.armorSlot && it.score > 0)
        .sort((a, b) => b.score - a.score);
}

/**
 * 身上护甲。body 的 armor 数组是 [5,6,7,8].filter(Boolean)，空槽会被吃掉位置，
 * 所以按物品名反推槽位，不能信下标。
 */
function wornArmor(state) {
    const out = { head: null, torso: null, legs: null, feet: null };
    for (const raw of Array.isArray(state?.armor) ? state.armor : []) {
        const item = parseItem(raw);
        if (item.kind === 'armor' && item.armorSlot) out[item.armorSlot] = item;
    }
    return out;
}

function armorKnown(state) {
    return Array.isArray(state?.armor);
}

function planToolWork(args, state) {
    const purpose = String(args?.purpose || 'mine');
    const allowGolden = Boolean(args?.allow_golden);
    const block = normalizeName(args?.block_name);
    let kind;
    let need = 0;
    let why;

    if (purpose === 'chop') {
        kind = 'axe';
        why = block ? `砍 ${block} 用斧最快` : '砍树/砍木用斧最快';
    } else if (purpose === 'farm') {
        if (/(wool|leaves|cobweb|vine)/.test(block)) {
            kind = 'shears';
            why = `剪 ${block} 用剪刀`;
        } else {
            kind = 'hoe';
            why = block ? `耕/收 ${block} 用锄头` : '耕地、收割用锄头';
        }
    } else if (block) {
        const rule = toolForBlock(block);
        kind = rule.kind;
        need = rule.need;
        why = rule.why;
    } else {
        kind = 'pickaxe';
        why = '没给方块名，按挖矿默认选镐';
    }

    if (kind === 'hand') return { steps: [], text: `${why}，徒手够用，不用换工具` };

    const best = toolCandidates(state, kind, allowGolden)[0];
    if (!best) {
        const wantTool = `${TIER_MATERIAL[need]}_${kind}`;
        if (need > 0) {
            return { error: `${why}，至少要${MAT_LABEL[need]}${KIND_TEXT[kind]}（tier ${need}），背包里连${KIND_TEXT[kind]}都缺；建议先做 ${wantTool} 再动手` };
        }
        return { steps: [], text: `${why}，背包缺${KIND_TEXT[kind]}，这轮徒手（效率低）` };
    }
    if (best.tier < need) {
        const wantTool = `${TIER_MATERIAL[need]}_${kind}`;
        return { error: `${why}，至少要${MAT_LABEL[need]}${KIND_TEXT[kind]}（tier ${need}），背包最高只有 ${best.name}（tier ${best.tier}）；建议先做 ${wantTool}（${MAT_LABEL[need]}${KIND_TEXT[kind]}）再动手` };
    }
    if (normalizeName(state?.heldItem) === best.name) {
        return { steps: [], text: `手上已经是 ${best.name}（${tierLabel(best)}），不用换` };
    }
    return {
        steps: [{ item: best.name, destination: 'hand' }],
        text: `换成了 ${best.name}（${tierLabel(best)}${durabilityText(best)}）；原因：${why}`,
    };
}

function planCombat(args, state, allowGolden) {
    const target = normalizeName(args?.entity_type);
    if (target === 'creeper') {
        return { error: '目标是 creeper，贴近近战会被炸死；建议先 move_away/flee 拉开 8 格以上，用弓或交给玩家，别贴脸' };
    }
    const best = weaponCandidates(state, allowGolden)[0];
    if (!best) {
        return { error: `附近有 ${target || '敌人'}，背包缺剑和斧；建议先做石剑或先撤退，徒手近战很吃亏` };
    }
    const steps = [{ item: best.name, destination: 'hand' }];
    if (inventoryCount(state, 'shield') > 0) steps.push({ item: 'shield', destination: 'off-hand' });
    const why = best.kind === 'axe'
        ? '背包缺剑，用斧代替（斧伤害低于剑，但比空手强）'
        : `${KIND_TEXT[best.kind]}优先于其它近战武器`;
    const shieldText = steps.length > 1 ? '，盾放副手挡箭' : '';
    return {
        steps,
        text: `战斗换武器：${best.name}（${tierLabel(best)}，${why}${shieldText}）${target ? `，目标 ${target}` : ''}`,
    };
}

function planEat(state) {
    const items = inventoryItems(state);
    const pick = FOOD_PRIORITY.find(name => items.some(it => it.name === name))
        || items.map(it => it.name).find(name => FOOD_RE.test(name));
    if (!pick) return { error: '背包里可吃的食物没了；建议先找食物或回基地取' };
    return {
        steps: [{ item: pick, destination: 'hand' }],
        text: `把 ${pick} 拿到手上（按食物优先级挑的，吃之前先确认饥饿值）`,
    };
}

function planBuild(args, state) {
    const wanted = normalizeName(args?.block_name);
    const items = inventoryItems(state);
    const pick = (wanted && items.find(it => it.name === wanted))
        || items.find(it => BUILD_RE.test(it.name) && !parseItem(it.name).material);
    if (!pick) return { error: '背包缺建筑材料；建议先挖点圆石或砍木头' };
    return {
        steps: [{ item: pick.name, destination: 'hand' }],
        text: `建筑把 ${pick.name} 拿到手上（放方块要手上先有方块）`,
    };
}

function planArmor(state, onlySlot) {
    const slots = onlySlot ? [onlySlot] : ARMOR_SLOTS;
    const worn = wornArmor(state);
    const pieces = armorCandidates(state);
    const steps = [];
    for (const slot of slots) {
        const best = pieces.find(p => p.armorSlot === slot);
        if (!best) continue;
        const cur = worn[slot];
        if (cur && cur.score >= best.score) continue; // 已有同等或更好的，不换
        steps.push({
            item: best.name,
            destination: slot,
            slot,
            from: cur?.name || null,
            score: best.score,
            fromScore: cur ? cur.score : 0,
        });
    }
    if (!steps.length) {
        const have = slots.map(s => `${s}=${worn[s]?.name || '空'}`).join('、');
        const note = armorKnown(state) ? '' : '（body 未回读护甲槽，按背包推断）';
        return { steps, text: `护甲已是最优，无需更换（${have}）${note}` };
    }
    const text = steps.map(st => (st.from
        ? `换护甲：${st.slot} ${st.from}(${st.fromScore}分) → ${st.item}(${st.score}分)`
        : `穿护甲：${st.slot} 空 → ${st.item}(${st.score}分)`)).join('；');
    const note = armorKnown(state) ? '' : '；body 未回读护甲槽，先按背包最优装';
    return { steps, text: `${text}${note}` };
}

function planFor(args, state) {
    const purpose = String(args?.purpose || 'mine');
    const allowGolden = Boolean(args?.allow_golden);
    if (purpose === 'combat') return planCombat(args, state, allowGolden);
    if (purpose === 'armor') return planArmor(state, null);
    if (purpose === 'eat') return planEat(state);
    if (purpose === 'build') return planBuild(args, state);
    return planToolWork(args, state);
}

async function executePlan(ctx, plan, { signal } = {}) {
    if (plan?.error) return { text: `自动换装失败：${plan.error}`, error: plan.error, plan: [] };
    const echoes = [];
    for (const step of plan.steps) {
        const res = await ctx.bus.run('equip_item',
            { item_name: step.item, destination: step.destination },
            { priority: 50, timeoutMs: 30_000, signal });
        const said = textOf(res);
        if (said) echoes.push(said);
    }
    return { text: [plan.text, ...echoes].filter(Boolean).join('；'), plan: plan.steps };
}

/**
 * 校验一次装备计划：
 * - hand：看 after.heldItem；
 * - head/torso/legs/feet：看 after.armor（按物品名反推槽位），没有该字段时
 *   只能要求工具文本没报错且背包数量不变，并在 reason 里写明未回读；
 * - off-hand：body 不回读副手，只做文本判定并标注。
 */
function verifyEquipPlan(before, after, args, result) {
    const text = textOf(result);
    if (result?.error) return { ok: false, reason: String(result.error).slice(0, 200) };
    // 正常路径由 run 带回 plan；外部调用（或旧调用方）没带 plan 时退回 args 推断
    const steps = Array.isArray(result?.plan) ? result.plan
        : (args?.item_name ? [{ item: normalizeName(args.item_name), destination: args.destination || 'hand' }] : []);

    if (!steps.length) {
        // 无需更换：可证伪点是「什么都没被改动」
        const beforeHeld = before?.heldItem ?? null;
        const afterHeld = after?.heldItem ?? null;
        const unchanged = afterHeld === null || afterHeld === beforeHeld;
        return {
            ok: unchanged && notFailed(text),
            reason: `${text || '没有返回文本'}；手持 ${beforeHeld ?? '未知'}→${afterHeld ?? '未知'}`,
        };
    }

    const worn = armorKnown(after) ? wornArmor(after) : null;
    const problems = [];
    const notes = [];
    for (const step of steps) {
        if (step.destination === 'hand') {
            const held = after?.heldItem;
            if (held) {
                if (normalizeName(held) !== normalizeName(step.item)) {
                    problems.push(`手持是 ${held}，不是 ${step.item}`);
                }
            } else if (!notFailed(text)) {
                problems.push('工具报错，且 body 未回读手持');
            } else {
                notes.push('body 未回读手持');
            }
            continue;
        }
        if (ARMOR_SLOTS.includes(step.destination)) {
            if (worn) {
                const cur = worn[step.destination];
                if (!cur || cur.name !== normalizeName(step.item)) {
                    problems.push(`${step.destination} 槽是 ${cur?.name || '空'}，不是 ${step.item}`);
                }
            } else if (!notFailed(text)) {
                problems.push('工具报错，且 body 未回读护甲槽');
            } else {
                const delta = inventoryDelta(before, after, step.item);
                if (delta !== 0) problems.push(`${step.item} 背包数量变化 ${delta}，无法确认已穿上`);
                else notes.push('body 未回读护甲槽');
            }
            continue;
        }
        // off-hand：只能看文本
        if (!notFailed(text)) problems.push('副手装备工具报错');
        else notes.push('body 不回读副手');
    }

    const suffix = notes.length ? `；注：${[...new Set(notes)].join('、')}` : '';
    if (problems.length) return { ok: false, reason: `${problems.join('；')}${suffix}` };
    return { ok: true, reason: `${text.slice(0, 160) || '装备完成'}${suffix}` };
}

function toolReportText(state) {
    const dur = durabilityMap(state);
    const items = withDurability(state, inventoryItems(state).map(it => parseItem(it.name)))
        .map(it => ({ ...it, count: (state?.inventory || {})[it.name] ?? 1 }));
    const heldName = normalizeName(state?.heldItem);
    const held = heldName && heldName !== 'empty' && heldName !== 'air' ? parseItem(heldName) : null;

    const fmt = (it) => `${it.name} x${it.count}（${tierLabel(it)}${durabilityText(it)}）`;
    const order = [
        ['pickaxe', '镐'], ['axe', '斧'], ['shovel', '锹'], ['hoe', '锄头'],
        ['shears', '剪刀'], ['sword', '剑'], ['mace', '重锤'], ['trident', '三叉戟'],
        ['bow', '弓'], ['crossbow', '弩'], ['shield', '盾'],
    ];
    const groups = new Map();
    const others = [];
    const armor = [];
    for (const it of items) {
        if (it.kind === 'armor') { armor.push(it); continue; }
        const known = order.find(([kind]) => kind === it.kind);
        if (!known) others.push(it);
        else {
            if (!groups.has(known[0])) groups.set(known[0], { label: known[1], list: [] });
            groups.get(known[0]).list.push(it);
        }
    }

    const lines = [
        `装备清单（tier 1=木/金、tier 2=石、tier 3=铁、tier 4=钻石、tier 5=下界合金）`,
        held ? `手持 ${held.name}（${tierLabel(held)}${durabilityText({ durability: dur[held.name] ?? null })}）` : '手持 空',
    ];
    for (const [kind] of order) {
        const group = groups.get(kind);
        if (group) lines.push(`- ${group.label}：${group.list.map(fmt).join('、')}`);
    }
    if (others.length) lines.push(`- 其它：${others.map(fmt).join('、')}`);
    if (!groups.size && !others.length) lines.push('- 背包暂无工具/武器');

    const worn = wornArmor(state);
    const armorLine = ARMOR_SLOTS
        .map(slot => `${ARMOR_SLOT_TEXT[slot]}=${worn[slot] ? `${worn[slot].name}(${worn[slot].score}分)` : '空'}`)
        .join('、');
    lines.push(`护甲（身上${armorKnown(state) ? '' : '，body 未回读按空算'}）：${armorLine}`);
    if (armor.length) {
        lines.push(`护甲（背包）：${armor.map(it => `${it.name}（${tierLabel(it)}，${it.score}分）`).join('、')}`);
    } else {
        lines.push('护甲（背包）：无');
    }
    const damaged = items.filter(it => it.durability !== null && it.durability < MIN_DURABILITY);
    if (damaged.length) lines.push(`快坏了：${damaged.map(it => `${it.name}(${it.durability}%)`).join('、')}`);
    return lines.join('\n');
}

export const toolSkills = {
    equip: defineSkill({
        id: 'equip',
        description: '把背包里的指定物品装备到手上或护甲槽/副手；会回读手持或护甲槽确认真的换了，不只信「已装备」。',
        tags: ['gear', 'equip', '装备', '换装备'],
        risk: 'low',
        schema: {
            type: 'object',
            properties: {
                item_name: { type: 'string', description: '要装备的物品名，例如 iron_pickaxe' },
                destination: {
                    type: 'string',
                    enum: ['hand', 'head', 'torso', 'legs', 'feet', 'off-hand'],
                    description: '装到哪，默认 hand',
                },
            },
            required: ['item_name'],
            additionalProperties: false,
        },
        precheck(args, state) {
            const item = normalizeName(args?.item_name);
            if (!item) return '缺少 item_name';
            if (inventoryCount(state, item) <= 0) return `背包里没有 ${item}`;
            return null;
        },
        async run(ctx, args, { signal } = {}) {
            const item = normalizeName(args?.item_name);
            const destination = args?.destination || 'hand';
            const res = await ctx.bus.run('equip_item', { item_name: item, destination },
                { priority: 50, timeoutMs: 30_000, signal });
            return { text: textOf(res), plan: [{ item, destination }] };
        },
        verify(before, after, args, result) {
            return verifyEquipPlan(before, after, args, result);
        },
    }),

    auto_tool: defineSkill({
        id: 'auto_tool',
        description: '按当前活自动换对装备：挖矿按方块选镐/斧/锹/锄/剪刀并挑等级最高且没快坏的一把；战斗换剑（无剑用斧、盾进副手）；睡觉前/平时穿最好的护甲；吃饭前把食物拿到手上。',
        tags: ['gear', 'tool', 'weapon', 'armor', '换工具', '自动装备', '防具'],
        risk: 'low',
        schema: {
            type: 'object',
            properties: {
                purpose: {
                    type: 'string',
                    enum: ['mine', 'chop', 'dig', 'farm', 'combat', 'build', 'eat', 'armor'],
                    description: '这活的目的：挖矿/砍树/挖土/农活/战斗/放置/进食/穿甲',
                },
                block_name: { type: 'string', description: 'mine/dig/farm/build 时的目标方块，例如 diamond_ore、oak_log、dirt' },
                entity_type: { type: 'string', description: 'combat 时的目标实体，例如 zombie、creeper' },
                allow_golden: { type: 'boolean', description: '是否允许用金工具/金武器（默认 false：快但不耐久）' },
            },
            required: ['purpose'],
            additionalProperties: false,
        },
        precheck(args, state) {
            // 同一套规划逻辑：能给出明确拒绝理由就提前拦（不白跑一趟身体层）
            const plan = planFor(args || {}, state);
            return plan?.error || null;
        },
        async run(ctx, args, { signal } = {}) {
            const state = await ctx.body.getState({ fresh: true });
            return executePlan(ctx, planFor(args || {}, state), { signal });
        },
        verify(before, after, args, result) {
            return verifyEquipPlan(before, after, args, result);
        },
    }),

    armor: defineSkill({
        id: 'armor',
        description: '给头/胸/腿/脚穿背包里最好的护甲（下界合金>钻石>铁>锁链>金>皮革），已有更好的不换；睡前卸甲后可再穿回。',
        tags: ['gear', 'armor', '护甲', '防具', '穿甲'],
        risk: 'low',
        schema: {
            type: 'object',
            properties: {
                slot: {
                    type: 'string',
                    enum: ['head', 'torso', 'legs', 'feet'],
                    description: '只处理某个槽位；省略则四个槽都看',
                },
            },
            additionalProperties: false,
        },
        precheck() {
            return null; // 没有可换的护甲时 run 会如实说明
        },
        async run(ctx, args, { signal } = {}) {
            const state = await ctx.body.getState({ fresh: true });
            return executePlan(ctx, planArmor(state, args?.slot || null), { signal });
        },
        verify(before, after, args, result) {
            return verifyEquipPlan(before, after, args, result);
        },
    }),

    tool_report: defineSkill({
        id: 'tool_report',
        description: '只读：列出手持、背包里的工具/武器/护甲及等级（tier）、耐久百分比和快坏了的装备，用于决定要不要换。',
        tags: ['inspect', 'gear', '装备', '工具', '清点'],
        risk: 'low',
        schema: { type: 'object', properties: {}, additionalProperties: false },
        async run(ctx) {
            const state = await ctx.body.getState({ fresh: true });
            return { text: toolReportText(state || {}) };
        },
        verify(before, after, args, result) {
            const text = textOf(result);
            const ok = text.length > 20 && /tier/.test(text);
            return { ok, reason: ok ? text.slice(0, 160) : (text.slice(0, 120) || '报告为空，body 未就绪') };
        },
    }),
};
