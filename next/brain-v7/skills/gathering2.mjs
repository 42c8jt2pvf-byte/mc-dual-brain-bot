// 采集与渔猎 skill 族：补齐原版 MC 的砍树、觅食、钓鱼、剪毛、挤奶、收蜜
// 以及雪/黏土/沙子/砂砾/甘蔗/仙人掌/竹子/海带/下界资源。
//
// 体层已经有 scan_area / collect_blocks / dig_block / interact_entity /
// use_on_block / pickup_nearby_items / use_plugin；这一层只补 MC 规则：
//   - 砍树后背包有树苗就回树根补种，没有树苗不报错但 reason 必须写明；
//   - 浆果丛/洞穴藤蔓是右键采摘，海带/海泡菜/竹子/甘蔗是徒手破坏；
//   - 剪羊毛/挤奶/取蜜先查工具，蜜蜂被激怒时先劝离；
//   - 钓鱼交给热加载插件 fish（body 里没有现成的钓鱼包）。
//
// 所有验收都看背包 before/after 差值，工具返回的中文只用来解释原因。

import {
    defineSkill, inventoryCount, inventoryDelta, notFailed, textOf,
    freeSlots, hostiles, nearestHostile,
} from './_core.mjs';

// ---------------------------------------------------------------------------
// 通用工具
// ---------------------------------------------------------------------------

function clampInt(value, min, max, fallback) {
    const n = Math.round(Number(value));
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, n));
}

/** 所有采集/渔猎共用的三条前置：背包空位、6 格内敌对且低血、缺氧。 */
function baseReadiness(state) {
    const slots = freeSlots(state);
    if (slots <= 1) {
        return `背包只剩 ${slots} 格空位（<=1），先 toss 或存箱子再采集，否则掉落物会溢出`;
    }
    const near = nearestHostile(state);
    if (near) {
        const dist = Number(near.dist ?? 99);
        const hp = Number(state?.health ?? 20);
        if (dist <= 6 && hp <= 12) {
            return `6 格内有 ${near.name}（${dist} 格），血量只有 ${hp}/20，先 attack 或 move_away 再采集`;
        }
    }
    const env = state?.env || {};
    const oxygen = Number(env.oxygen ?? 20);
    if (oxygen < 14) {
        return env.inWater
            ? `在水中缺氧（氧气 ${oxygen}/20），先 go_to_land 或浮上水面再采集`
            : `氧气只剩 ${oxygen}/20，先回到地面/水面再采集`;
    }
    return null;
}

/** scan_area 的文本是否真的扫到了目标（负向词优先，其次要有坐标/发现描述）。 */
function scanFound(text) {
    const t = String(text || '');
    if (!t) return false;
    if (/(附近没有|没有找到|未找到|未发现|找不到|none found|not found)/i.test(t)) return false;
    return /-?\d+\s*,\s*-?\d+\s*,\s*-?\d+/.test(t) || /发现|找到|位于/.test(t);
}

/** 从扫描文本里提取全部 (x,y,z)；没有就返回空数组。 */
function scanCoordinates(text) {
    const out = [];
    const re = /(-?\d+)\s*,\s*(-?\d+)\s*,\s*(-?\d+)/g;
    let m;
    while ((m = re.exec(String(text || ''))) !== null) {
        out.push({ x: Number(m[1]), y: Number(m[2]), z: Number(m[3]) });
    }
    return out;
}

/** 依次扫描候选方块，返回第一个真的扫到的方块和坐标。 */
async function scanForBlock(ctx, blocks, radius, signal) {
    let lastText = '';
    for (const block of blocks) {
        if (signal?.aborted) throw new Error('aborted');
        const res = await ctx.bus.run('scan_area', { block_name: block, radius }, {
            priority: 50, timeoutMs: 30000, signal,
        });
        lastText = textOf(res);
        if (scanFound(lastText)) {
            return { found: true, block, text: lastText, coords: scanCoordinates(lastText) };
        }
    }
    return { found: false, block: '', text: lastText, coords: [] };
}

/** 采集 + 顺手捡掉落物（不捡的话背包增量验收会漏掉地上的矿/木）。 */
async function collectAndPickup(ctx, block, count, signal) {
    const res = await ctx.bus.run('collect_blocks', { block_name: block, count }, {
        priority: 50, timeoutMs: 60000, signal,
    });
    const text = textOf(res);
    let pickupText = '';
    if (/已采集\s*[1-9]/.test(text)) {
        try {
            pickupText = textOf(await ctx.bus.run('pickup_nearby_items', { radius: 6 }, {
                priority: 50, timeoutMs: 20000, signal,
            }));
        } catch {}
    }
    return { text: pickupText ? `${text} | 拾取：${pickupText}` : text, collectText: text };
}

/** scan → collect → pickup；没有目标时返回 found:false 且不调 collect_blocks。 */
async function gatherBlocks(ctx, { blocks, count, radius, signal }) {
    const scan = await scanForBlock(ctx, blocks, radius, signal);
    if (!scan.found) {
        return {
            found: false,
            text: `附近 ${radius} 格没有 ${blocks.join(' / ')}（扫描：${scan.text.slice(0, 80) || '无返回'}）`,
        };
    }
    const { text } = await collectAndPickup(ctx, scan.block, count, signal);
    return { found: true, block: scan.block, coords: scan.coords, text };
}

/** 采集类共同的验收：只认背包增量，文本只能用来解释。 */
function verifyItemGain(before, after, items, want, result, label) {
    if (result?.found === false) {
        return { ok: false, reason: textOf(result) || `附近没有可采集的 ${label}` };
    }
    const list = Array.isArray(items) ? items : [items];
    const deltas = list.map(item => ({ item, delta: inventoryDelta(before, after, item) }));
    const gained = deltas.reduce((sum, d) => sum + Math.max(0, d.delta), 0);
    const detail = deltas.map(d => `${d.item} ${d.delta >= 0 ? '+' : ''}${d.delta}`).join('，');
    const text = textOf(result);
    if (gained <= 0) {
        return {
            ok: false,
            reason: `工具说「${text.slice(0, 80) || '无返回'}」但背包 ${label} 没增加（${detail}），判定没采到`,
        };
    }
    if (gained >= want) {
        return { ok: true, reason: `${label} +${gained}（目标 ${want}；${detail}）` };
    }
    return { ok: true, reason: `部分完成 ${gained}/${want}（${detail}）` };
}

// ---------------------------------------------------------------------------
// 砍树
// ---------------------------------------------------------------------------

const TREE_LOG = {
    oak: 'oak_log',
    birch: 'birch_log',
    spruce: 'spruce_log',
    jungle: 'jungle_log',
    acacia: 'acacia_log',
    dark_oak: 'dark_oak_log',
};

const TREE_LABEL = {
    oak: '橡树', birch: '桦树', spruce: '云杉',
    jungle: '丛林树', acacia: '金合欢', dark_oak: '深色橡树',
};

/** 一棵树扫描到的坐标里，y 最小的那格就是树根（补种位置）。 */
function rootCoord(coords) {
    if (!Array.isArray(coords) || !coords.length) return null;
    return coords.reduce((best, p) => (!best || p.y < best.y ? p : best), null);
}

// ---------------------------------------------------------------------------
// 采集 / 渔猎定义
// ---------------------------------------------------------------------------

// 普通方块采集：scan → collect → pickup，掉落物用固定映射验收。
function simpleGatherSkill({ id, description, tags, blocks, items, label, risk = 'low' }) {
    return defineSkill({
        id,
        description,
        tags,
        risk,
        schema: {
            type: 'object',
            properties: {
                count: { type: 'integer', minimum: 1, maximum: 16 },
            },
            additionalProperties: false,
        },
        precheck(args, state) {
            return baseReadiness(state);
        },
        async run(ctx, args, { signal } = {}) {
            const count = clampInt(args?.count, 1, 16, 1);
            return gatherBlocks(ctx, { blocks, count, radius: 16, signal });
        },
        verify(before, after, args, result) {
            const want = clampInt(args?.count, 1, 16, 1);
            return verifyItemGain(before, after, items, want, result, label);
        },
    });
}

// 觅食映射：右键采摘的方块和徒手破坏的方块分开写。
// 海带/海泡菜没有右键采摘，只能徒手打掉，所以走 collect_blocks。
const FORAGE = {
    brown_mushroom: { blocks: ['brown_mushroom'], mode: 'collect' },
    red_mushroom: { blocks: ['red_mushroom'], mode: 'collect' },
    sweet_berries: { blocks: ['sweet_berry_bush'], mode: 'use' },
    glow_berries: { blocks: ['cave_vines'], mode: 'use' },
    kelp: { blocks: ['kelp'], mode: 'collect' },
    sea_pickle: { blocks: ['sea_pickle'], mode: 'collect' },
    bamboo: { blocks: ['bamboo'], mode: 'collect' },
};

const FORAGE_ITEMS = ['brown_mushroom', 'red_mushroom', 'sweet_berries', 'glow_berries', 'kelp', 'sea_pickle', 'bamboo'];

// 下界资源：方块 → 掉落物（石英矿石掉下界石英，萤石掉萤石粉）。
const NETHER_RESOURCE = {
    nether_quartz: { blocks: ['nether_quartz_ore'], items: ['nether_quartz'], label: '下界石英' },
    glowstone: { blocks: ['glowstone'], items: ['glowstone_dust'], label: '萤石粉' },
    ancient_debris: { blocks: ['ancient_debris'], items: ['ancient_debris'], label: '远古残骸' },
};

const FISH_ITEMS = ['cod', 'salmon', 'tropical_fish', 'pufferfish'];
const FISH_PLUGIN = 'fish';

// 羊毛在 1.13+ 叫 white_wool / *_wool；按后缀汇总，兼容旧名 wool。
const WOOL_RE = /(^|_)wool$/;

function woolTotal(state) {
    return Object.entries(state?.inventory || {})
        .reduce((sum, [name, n]) => (WOOL_RE.test(name) ? sum + Number(n || 0) : sum), 0);
}

function sheepCount(state) {
    return (state?.nearbyEntities || [])
        .filter(e => String(e?.name || '').toLowerCase() === 'sheep')
        .length;
}

/** 解析 body `list_plugins` 文本里的插件名。 */
function pluginNames(text) {
    const out = [];
    const re = /^\s*-\s*([a-z0-9_]+)\s*\(v([^)]+)\)/gmi;
    let m;
    while ((m = re.exec(String(text || ''))) !== null) out.push(m[1]);
    return out;
}

export const gathering2Skills = {
    chop_tree: defineSkill({
        id: 'chop_tree',
        description: '砍指定树种的树：先 scan_area 找原木，再 collectblock 采 count 个并捡掉落物；背包有对应树苗时回到扫描到的最矮原木位置补种。',
        tags: ['gathering', 'wood', 'tree', '砍树', '原木', '补种'],
        risk: 'medium',
        schema: {
            type: 'object',
            properties: {
                tree_type: {
                    type: 'string',
                    enum: ['oak', 'birch', 'spruce', 'jungle', 'acacia', 'dark_oak'],
                    description: '树种，默认 oak',
                },
                count: { type: 'integer', minimum: 1, maximum: 16, description: '采多少根原木，默认 1' },
            },
            additionalProperties: false,
        },
        precheck(args, state) {
            return baseReadiness(state);
        },
        async run(ctx, args, { signal } = {}) {
            const tree = TREE_LOG[args?.tree_type] ? String(args.tree_type) : 'oak';
            const log = TREE_LOG[tree];
            const label = TREE_LABEL[tree] || tree;
            const count = clampInt(args?.count, 1, 16, 1);

            const scan = await scanForBlock(ctx, [log], 24, signal);
            if (!scan.found) {
                return {
                    found: false, tree, log,
                    text: `附近 24 格没有 ${log}（扫描：${scan.text.slice(0, 80) || '无返回'}）`,
                };
            }
            const { text } = await collectAndPickup(ctx, log, count, signal);

            // 补种：只在背包真有树苗时尝试，树苗不足不报错，但结果必须写明。
            const sapling = `${tree}_sapling`;
            let saplingCount = 0;
            try {
                const st = await ctx.body.getState({ fresh: true });
                saplingCount = inventoryCount(st, sapling);
            } catch {}
            let replanted = false;
            let replantText = '';
            if (saplingCount > 0) {
                const root = rootCoord(scan.coords);
                if (!root) {
                    replantText = `扫描没有给出 ${label} 树根坐标，未补种 ${sapling}`;
                } else {
                    try {
                        const res = await ctx.bus.run('place_block', {
                            x: root.x, y: root.y, z: root.z, block_name: sapling,
                        }, { priority: 50, timeoutMs: 30000, signal });
                        const placeText = textOf(res);
                        replanted = notFailed(placeText) && /已在|已放置/.test(placeText);
                        replantText = replanted
                            ? `已在树根 (${root.x},${root.y},${root.z}) 补种 ${sapling}`
                            : `补种未成功：${placeText.slice(0, 80) || 'place_block 无返回'}`;
                    } catch (err) {
                        replantText = `补种报错：${err?.message || err}`;
                    }
                }
            } else {
                replantText = `背包没有 ${sapling}，这棵${label}未补种`;
            }

            return {
                found: true, tree, log, sapling, replanted,
                coords: scan.coords,
                text: `${text} | ${replantText}`,
            };
        },
        verify(before, after, args, result) {
            if (result?.found === false) return { ok: false, reason: textOf(result) };
            const want = clampInt(args?.count, 1, 16, 1);
            const log = String(result?.log || TREE_LOG[args?.tree_type] || 'oak_log');
            const delta = inventoryDelta(before, after, log);
            const replantNote = result?.replanted ? `；已补种 ${result.sapling}` : '；未补种（树苗不足或补种失败）';
            if (delta <= 0) {
                return {
                    ok: false,
                    reason: `工具说「${textOf(result).slice(0, 80) || '无返回'}」但背包 ${log} 没增加（${delta}），判定没砍到${replantNote}`,
                };
            }
            if (delta >= want) {
                return { ok: true, reason: `${log} +${delta}（目标 ${want}）${replantNote}` };
            }
            return { ok: true, reason: `部分完成 ${delta}/${want}（${log} 已进背包）${replantNote}` };
        },
    }),

    forage: defineSkill({
        id: 'forage',
        description: '采集蘑菇/甜浆果/发光浆果/海带/海泡菜/竹子：浆果丛和洞穴藤蔓用 use_on_block 右键摘，其余用 collect_blocks 徒手采。',
        tags: ['gathering', 'forage', '觅食', '浆果', '蘑菇', '海带', '竹子'],
        risk: 'low',
        schema: {
            type: 'object',
            properties: {
                item: {
                    type: 'string',
                    enum: FORAGE_ITEMS,
                    description: '要采的物品；方块映射见 FORAGE',
                },
                count: { type: 'integer', minimum: 1, maximum: 16 },
            },
            required: ['item'],
            additionalProperties: false,
        },
        precheck(args, state) {
            return baseReadiness(state);
        },
        async run(ctx, args, { signal } = {}) {
            const item = String(args?.item || '').trim();
            const cfg = FORAGE[item] || { blocks: [item], mode: 'collect' };
            const count = clampInt(args?.count, 1, 16, 1);

            const scan = await scanForBlock(ctx, cfg.blocks, 16, signal);
            if (!scan.found) {
                return {
                    found: false, item,
                    text: `附近 16 格没有 ${cfg.blocks.join(' / ')}（扫描：${scan.text.slice(0, 80) || '无返回'}）`,
                };
            }
            if (cfg.mode === 'use') {
                const targets = scan.coords.slice(0, count);
                if (!targets.length) {
                    return { found: false, item, text: `扫描到 ${scan.block} 但没有坐标，无法右键采摘` };
                }
                const lines = [];
                for (const p of targets) {
                    if (signal?.aborted) throw new Error('aborted');
                    const t = textOf(await ctx.bus.run('use_on_block', {
                        x: p.x, y: p.y, z: p.z,
                    }, { priority: 50, timeoutMs: 30000, signal }));
                    lines.push(t);
                }
                return { found: true, item, mode: 'use', block: scan.block, text: lines.join('；') };
            }
            const { text } = await collectAndPickup(ctx, scan.block, count, signal);
            return { found: true, item, mode: 'collect', block: scan.block, text };
        },
        verify(before, after, args, result) {
            const item = String(args?.item || '').trim();
            const want = clampInt(args?.count, 1, 16, 1);
            return verifyItemGain(before, after, [item], want, result, item);
        },
    }),

    fish: defineSkill({
        id: 'fish',
        description: '自动钓鱼：确认热加载插件 fish 存在后交给它找水面、抛竿、等上钩；验收只看背包里鱼有没有增加。',
        tags: ['gathering', 'fishing', 'fish', '钓鱼', '鱼'],
        risk: 'low',
        schema: {
            type: 'object',
            properties: {
                count: { type: 'integer', minimum: 1, maximum: 5, description: '钓几条，默认 1' },
                radius: { type: 'integer', minimum: 4, maximum: 32, description: '找水面的半径，默认 16' },
            },
            additionalProperties: false,
        },
        precheck(args, state) {
            const base = baseReadiness(state);
            if (base) return base;
            if (inventoryCount(state, 'fishing_rod') <= 0) return '背包里没有鱼竿（fishing_rod），先 craft 一根再钓鱼';
            return null;
        },
        async run(ctx, args, { signal } = {}) {
            const count = clampInt(args?.count, 1, 5, 1);
            const radius = clampInt(args?.radius, 4, 32, 16);

            let catalogText = '';
            try {
                catalogText = textOf(await ctx.bus.run('list_plugins', {}, {
                    priority: 50, timeoutMs: 8000, signal,
                }));
            } catch (err) {
                return {
                    text: `没有拿到热加载插件目录，无法确认 ${FISH_PLUGIN} 插件：${err?.message || err}`,
                    pluginMissing: true,
                };
            }
            const names = pluginNames(catalogText);
            if (!names.includes(FISH_PLUGIN)) {
                return {
                    text: `热加载插件 ${FISH_PLUGIN} 不存在（当前可用：${names.join(', ') || '暂无'}），先把 fish.mjs 注册进 plugins/library 再钓鱼`,
                    pluginMissing: true,
                };
            }

            const res = await ctx.bus.run('use_plugin', {
                plugin_name: FISH_PLUGIN,
                params: { count, radius },
            }, { priority: 50, timeoutMs: 180000, signal });
            return { text: textOf(res), count, radius };
        },
        verify(before, after, args, result) {
            const text = textOf(result);
            if (result?.pluginMissing) {
                return { ok: false, reason: text.slice(0, 160) || '热加载插件 fish 不存在' };
            }
            const deltas = FISH_ITEMS.map(item => ({ item, delta: inventoryDelta(before, after, item) }));
            const gained = deltas.reduce((sum, d) => sum + Math.max(0, d.delta), 0);
            const detail = deltas.map(d => `${d.item} ${d.delta >= 0 ? '+' : ''}${d.delta}`).join('，');
            if (gained <= 0) {
                return {
                    ok: false,
                    reason: `插件说「${text.slice(0, 80) || '无返回'}」但背包里四种鱼都没增加（${detail}），判定没钓到`,
                };
            }
            if (!notFailed(text)) {
                return { ok: false, reason: `背包鱼 +${gained}，但插件报告失败/异常：${text.slice(0, 120)}` };
            }
            return { ok: true, reason: `鱼 +${gained}（${detail}）` };
        },
    }),

    shear: defineSkill({
        id: 'shear',
        description: '用剪刀给附近的羊剪羊毛：先看 state.nearbyEntities，没有就 scan_area 找羊；每只羊 interact_entity 一次，验收看羊毛增量。',
        tags: ['gathering', 'shear', 'wool', '剪羊毛', '羊毛'],
        risk: 'low',
        schema: {
            type: 'object',
            properties: {
                count: { type: 'integer', minimum: 1, maximum: 8, description: '最多剪几只羊，默认 1' },
            },
            additionalProperties: false,
        },
        precheck(args, state) {
            const base = baseReadiness(state);
            if (base) return base;
            if (inventoryCount(state, 'shears') <= 0) return '背包里没有剪刀（shears），先 craft 一把再剪羊毛';
            return null;
        },
        async run(ctx, args, { signal } = {}) {
            const count = clampInt(args?.count, 1, 8, 1);
            let st = null;
            try {
                st = await ctx.body.getState({ fresh: true });
            } catch {}
            let sheep = sheepCount(st);
            let scanText = '';
            if (sheep <= 0) {
                scanText = textOf(await ctx.bus.run('scan_area', { radius: 16 }, {
                    priority: 50, timeoutMs: 30000, signal,
                }));
                sheep = Math.min((String(scanText).match(/\bsheep\b/gi) || []).length, 8);
                if (sheep <= 0) {
                    return {
                        found: false,
                        text: `附近 16 格没有羊（扫描：${scanText.slice(0, 80) || '无返回'}）`,
                    };
                }
            }
            const attempts = Math.min(count, sheep);
            const lines = [];
            for (let i = 0; i < attempts; i++) {
                if (signal?.aborted) throw new Error('aborted');
                lines.push(textOf(await ctx.bus.run('interact_entity', {
                    entity_type: 'sheep', item_name: 'shears',
                }, { priority: 50, timeoutMs: 30000, signal })));
            }
            let gained = null;
            if (st) {
                try {
                    const afterSt = await ctx.body.getState({ fresh: true });
                    gained = woolTotal(afterSt) - woolTotal(st);
                } catch {}
            }
            const gainText = gained === null ? '' : ` | 羊毛 +${gained}`;
            const noWool = gained !== null && gained <= 0;
            return {
                found: true, sheep, attempts, gained,
                text: `${lines.join('；') || '没有可剪的羊'}${gainText}`
                    + (noWool ? '（羊可能没有毛或刚被剪过）' : '')
                    + (scanText ? `；扫描：${scanText.slice(0, 60)}` : ''),
            };
        },
        verify(before, after, args, result) {
            if (result?.found === false) return { ok: false, reason: textOf(result) };
            const delta = woolTotal(after) - woolTotal(before);
            if (delta <= 0) {
                return {
                    ok: false,
                    reason: `工具说「${textOf(result).slice(0, 80) || '无返回'}」但羊毛没增加（${delta}），羊可能没毛或交互没生效`,
                };
            }
            return { ok: true, reason: `羊毛 +${delta}（尝试 ${result?.attempts ?? 0} 只羊）` };
        },
    }),

    milk: defineSkill({
        id: 'milk',
        description: '拿空桶给牛/蘑菇牛挤奶；背包没有空桶时直接拒绝，验收看 milk_bucket 增量。',
        tags: ['gathering', 'milk', 'bucket', '挤奶', '牛奶'],
        risk: 'low',
        schema: {
            type: 'object',
            properties: {
                animal: {
                    type: 'string',
                    enum: ['cow', 'mooshroom'],
                    description: '默认 cow；蘑菇牛用 mooshroom',
                },
            },
            additionalProperties: false,
        },
        precheck(args, state) {
            const base = baseReadiness(state);
            if (base) return base;
            if (inventoryCount(state, 'bucket') <= 0) return '背包里没有空桶（bucket），先 craft 一个再挤奶';
            return null;
        },
        async run(ctx, args, { signal } = {}) {
            const animal = args?.animal === 'mooshroom' ? 'mooshroom' : 'cow';
            const text = textOf(await ctx.bus.run('interact_entity', {
                entity_type: animal, item_name: 'bucket',
            }, { priority: 50, timeoutMs: 30000, signal }));
            return { text, animal };
        },
        verify(before, after, args, result) {
            const delta = inventoryDelta(before, after, 'milk_bucket');
            if (delta <= 0) {
                return {
                    ok: false,
                    reason: `工具说「${textOf(result).slice(0, 80) || '无返回'}」但 milk_bucket 没增加（${delta}），可能附近没有${result?.animal || args?.animal || 'cow'}`,
                };
            }
            return { ok: true, reason: `milk_bucket +${delta}` };
        },
    }),

    collect_eggs: defineSkill({
        id: 'collect_eggs',
        description: '捡附近的鸡蛋：用 state.droppedItems 判断有没有掉落物，再 pickup_nearby_items；确实没有掉落物时不算失败。',
        tags: ['gathering', 'egg', 'chicken', '捡蛋', '鸡蛋'],
        risk: 'low',
        schema: {
            type: 'object',
            properties: {
                radius: { type: 'integer', minimum: 4, maximum: 16, description: '拾取半径，默认 8' },
            },
            additionalProperties: false,
        },
        precheck(args, state) {
            return baseReadiness(state);
        },
        async run(ctx, args, { signal } = {}) {
            const radius = clampInt(args?.radius, 4, 16, 8);
            let st = null;
            try {
                st = await ctx.body.getState({ fresh: true });
            } catch {}
            const dropped = Array.isArray(st?.droppedItems) ? st.droppedItems.length : null;
            const pickupText = textOf(await ctx.bus.run('pickup_nearby_items', { radius }, {
                priority: 50, timeoutMs: 30000, signal,
            }));
            const nothing = /没有掉落物|附近没有|未发现/.test(pickupText) || dropped === 0;
            return {
                text: pickupText || `附近 ${radius} 格没有掉落物`,
                nothing,
                dropped,
                radius,
            };
        },
        verify(before, after, args, result) {
            const delta = inventoryDelta(before, after, 'egg');
            if (delta > 0) return { ok: true, reason: `egg +${delta}` };
            const text = textOf(result);
            if (result?.nothing || /没有掉落物/.test(text)) {
                return { ok: true, reason: `附近没有掉落物，鸡蛋没有变化（${delta}）` };
            }
            return { ok: false, reason: `工具说「${text.slice(0, 80) || '无返回'}」但鸡蛋没增加（${delta}）` };
        },
    }),

    harvest_honey: defineSkill({
        id: 'harvest_honey',
        description: '对蜂巢/蜂箱取蜜：bottle 模式用玻璃瓶接蜂蜜，shear 模式用剪刀取蜜脾；蜜蜂被激怒时先远离。',
        tags: ['gathering', 'honey', 'beehive', '蜂蜜', '蜜脾', '蜂箱'],
        risk: 'medium',
        schema: {
            type: 'object',
            properties: {
                mode: {
                    type: 'string',
                    enum: ['bottle', 'shear'],
                    description: '默认 bottle（玻璃瓶）；shear 用剪刀取蜜脾',
                },
            },
            additionalProperties: false,
        },
        precheck(args, state) {
            const base = baseReadiness(state);
            if (base) return base;
            const mode = args?.mode === 'shear' ? 'shear' : 'bottle';
            const item = mode === 'shear' ? 'shears' : 'glass_bottle';
            if (inventoryCount(state, item) <= 0) {
                return mode === 'shear'
                    ? '背包里没有剪刀（shears），取不了蜜脾'
                    : '背包里没有玻璃瓶（glass_bottle），接不了蜂蜜';
            }
            const angry = hostiles(state).find(e => /bee/i.test(String(e?.name || '')) && Number(e?.dist ?? 99) <= 6);
            if (angry) return `6 格内有被激怒的蜜蜂（${angry.name}），先 move_away 拉开距离，别直接取蜜`;
            return null;
        },
        async run(ctx, args, { signal } = {}) {
            const mode = args?.mode === 'shear' ? 'shear' : 'bottle';
            const item = mode === 'shear' ? 'shears' : 'glass_bottle';
            const scan = await scanForBlock(ctx, ['beehive', 'bee_nest'], 16, signal);
            if (!scan.found || !scan.coords.length) {
                return {
                    found: false, mode, item,
                    text: `附近 16 格没有蜂巢/蜂箱（扫描：${scan.text.slice(0, 80) || '无返回'}）`,
                };
            }
            const target = scan.coords[0];
            const text = textOf(await ctx.bus.run('use_on_block', {
                x: target.x, y: target.y, z: target.z, item_name: item,
            }, { priority: 50, timeoutMs: 30000, signal }));

            let st = null;
            try {
                st = await ctx.body.getState({ fresh: true });
            } catch {}
            const angry = hostiles(st).filter(e => /bee/i.test(String(e?.name || '')) && Number(e?.dist ?? 99) <= 8);
            const hint = angry.length ? `；附近有被激怒的蜜蜂（${angry[0].name}），先 move_away 远离` : '';
            return {
                found: true, mode, item, block: scan.block, coords: [target],
                text: `${text}${hint}`,
            };
        },
        verify(before, after, args, result) {
            if (result?.found === false) return { ok: false, reason: textOf(result) };
            const mode = result?.mode === 'shear' ? 'shear' : 'bottle';
            const item = mode === 'shear' ? 'honeycomb' : 'honey_bottle';
            const delta = inventoryDelta(before, after, item);
            if (delta <= 0) {
                return {
                    ok: false,
                    reason: `工具说「${textOf(result).slice(0, 80) || '无返回'}」但 ${item} 没增加（${delta}）；蜂巢可能没蜜或蜜蜂敌对`,
                };
            }
            return { ok: true, reason: `${item} +${delta}` };
        },
    }),

    gather_snow: simpleGatherSkill({
        id: 'gather_snow',
        description: '铲雪：优先采雪层（snow），没有雪层再采雪块；验收看雪球/雪块增量。',
        tags: ['gathering', 'snow', '雪', '雪球', '铲雪'],
        blocks: ['snow', 'snow_block'],
        items: ['snowball', 'snow_block'],
        label: '雪球/雪块',
    }),

    gather_clay: simpleGatherSkill({
        id: 'gather_clay',
        description: '挖黏土块（clay），验收看黏土球（clay_ball）增量。',
        tags: ['gathering', 'clay', '黏土', '黏土球'],
        blocks: ['clay'],
        items: ['clay_ball'],
        label: '黏土球',
    }),

    gather_sand: simpleGatherSkill({
        id: 'gather_sand',
        description: '挖沙子（sand），验收看背包 sand 增量。',
        tags: ['gathering', 'sand', '沙子'],
        blocks: ['sand'],
        items: ['sand'],
        label: '沙子',
    }),

    gather_gravel: simpleGatherSkill({
        id: 'gather_gravel',
        description: '挖砂砾（gravel），验收看砂砾或燧石（flint）增量。',
        tags: ['gathering', 'gravel', 'flint', '砂砾', '燧石'],
        blocks: ['gravel'],
        items: ['gravel', 'flint'],
        label: '砂砾/燧石',
    }),

    gather_sugar_cane: simpleGatherSkill({
        id: 'gather_sugar_cane',
        description: '采甘蔗（sugar_cane），验收看背包 sugar_cane 增量。',
        tags: ['gathering', 'sugar_cane', '甘蔗', '糖'],
        blocks: ['sugar_cane'],
        items: ['sugar_cane'],
        label: '甘蔗',
    }),

    gather_cactus: simpleGatherSkill({
        id: 'gather_cactus',
        description: '采仙人掌（cactus），验收看背包 cactus 增量。',
        tags: ['gathering', 'cactus', '仙人掌', '染料'],
        blocks: ['cactus'],
        items: ['cactus'],
        label: '仙人掌',
    }),

    gather_bamboo: simpleGatherSkill({
        id: 'gather_bamboo',
        description: '采竹子（bamboo），验收看背包 bamboo 增量。',
        tags: ['gathering', 'bamboo', '竹子', '竹子农场'],
        blocks: ['bamboo'],
        items: ['bamboo'],
        label: '竹子',
    }),

    gather_kelp: simpleGatherSkill({
        id: 'gather_kelp',
        description: '徒手采海带（kelp），验收看背包 kelp 增量；水下采集注意氧气。',
        tags: ['gathering', 'kelp', '海带', '水下'],
        blocks: ['kelp'],
        items: ['kelp'],
        label: '海带',
    }),

    gather_nether: defineSkill({
        id: 'gather_nether',
        description: '在下界采石英/萤石/远古残骸：scan_area 找方块后 collectblock；验收看对应掉落物（下界石英/萤石粉/远古残骸）增量。',
        tags: ['gathering', 'nether', 'quartz', 'glowstone', '下界', '石英', '萤石', '远古残骸'],
        risk: 'medium',
        schema: {
            type: 'object',
            properties: {
                resource: {
                    type: 'string',
                    enum: ['nether_quartz', 'glowstone', 'ancient_debris'],
                    description: '资源类型；方块/掉落物映射见 NETHER_RESOURCE',
                },
                count: { type: 'integer', minimum: 1, maximum: 8 },
            },
            required: ['resource'],
            additionalProperties: false,
        },
        precheck(args, state) {
            if (!NETHER_RESOURCE[args?.resource]) {
                return `不支持的下界资源 ${args?.resource}，请用 nether_quartz/glowstone/ancient_debris`;
            }
            return baseReadiness(state);
        },
        async run(ctx, args, { signal } = {}) {
            const cfg = NETHER_RESOURCE[args?.resource];
            if (!cfg) return { found: false, text: `不支持的下界资源 ${args?.resource}` };
            const count = clampInt(args?.count, 1, 8, 1);
            return gatherBlocks(ctx, { blocks: cfg.blocks, count, radius: 16, signal });
        },
        verify(before, after, args, result) {
            const cfg = NETHER_RESOURCE[args?.resource];
            if (!cfg) return { ok: false, reason: `不支持的下界资源 ${args?.resource}` };
            const want = clampInt(args?.count, 1, 8, 1);
            return verifyItemGain(before, after, cfg.items, want, result, cfg.label);
        },
    }),
};
