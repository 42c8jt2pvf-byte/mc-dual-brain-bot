// Typed skill layer. The planner may only propose these skills; the runtime
// validates arguments, executes the body tool, and verifies the world changed.

export function validateSchema(schema, value, path = 'args') {
    const errors = [];
    const type = schema?.type;
    const is = (t) => {
        if (t === 'object') return value !== null && typeof value === 'object' && !Array.isArray(value);
        if (t === 'array') return Array.isArray(value);
        if (t === 'integer') return Number.isInteger(value);
        if (t === 'number') return typeof value === 'number' && Number.isFinite(value);
        if (t === 'string') return typeof value === 'string';
        if (t === 'boolean') return typeof value === 'boolean';
        return true;
    };
    if (type && !is(type)) {
        errors.push(`${path} must be ${type}`);
        return errors;
    }
    if (type === 'object') {
        for (const key of schema.required || []) {
            if (value[key] === undefined || value[key] === null || value[key] === '') errors.push(`${path}.${key} is required`);
        }
        for (const [key, child] of Object.entries(schema.properties || {})) {
            if (value[key] !== undefined && value[key] !== null) errors.push(...validateSchema(child, value[key], `${path}.${key}`));
        }
        if (schema.additionalProperties === false) {
            for (const key of Object.keys(value)) {
                if (!schema.properties || !(key in schema.properties)) errors.push(`${path}.${key} is not allowed`);
            }
        }
    }
    if (type === 'array') {
        if (Array.isArray(value)) {
            if (schema.minItems !== undefined && value.length < schema.minItems) errors.push(`${path} needs at least ${schema.minItems} items`);
            if (schema.maxItems !== undefined && value.length > schema.maxItems) errors.push(`${path} allows at most ${schema.maxItems} items`);
            if (schema.items) value.forEach((v, i) => errors.push(...validateSchema(schema.items, v, `${path}[${i}]`)));
        }
    }
    if (schema.enum && !schema.enum.includes(value)) errors.push(`${path} must be one of ${schema.enum.join(', ')}`);
    if (typeof value === 'number') {
        if (schema.minimum !== undefined && value < schema.minimum) errors.push(`${path} must be >= ${schema.minimum}`);
        if (schema.maximum !== undefined && value > schema.maximum) errors.push(`${path} must be <= ${schema.maximum}`);
    }
    if (typeof value === 'string' && schema.maxLength && value.length > schema.maxLength) errors.push(`${path} is too long`);
    return errors;
}

export function inventoryCount(state, item) {
    return Number(state?.inventory?.[item] || 0);
}

export function itemCountTotal(state) {
    return Object.values(state?.inventory || {}).reduce((a, b) => a + Number(b || 0), 0);
}

export function pos(state) {
    const p = state?.position || {};
    return { x: Number(p.x || 0), y: Number(p.y || 0), z: Number(p.z || 0) };
}

export function distance(a, b) {
    return Math.hypot((a?.x || 0) - (b?.x || 0), (a?.y || 0) - (b?.y || 0), (a?.z || 0) - (b?.z || 0));
}

export function hostiles(state) {
    return (state?.nearbyEntities || []).filter(e => e?.type === 'hostile');
}

export function nearestHostile(state) {
    const list = hostiles(state).sort((a, b) => (a.dist || 999) - (b.dist || 999));
    return list[0] || null;
}

export function freeSlots(state) {
    return Number(state?.freeSlots ?? 36);
}

const notFailed = (text) => !/(失败|超时|异常|报错|Error|timeout|未就绪|不可达|无法|没有|找不到|禁止)/i.test(String(text || ''));

const COLLECT_ITEM = {
    stone: 'cobblestone',
    grass_block: 'dirt',
    dirt: 'dirt',
    iron_ore: 'raw_iron',
    deepslate_iron_ore: 'raw_iron',
    coal_ore: 'coal',
    deepslate_coal_ore: 'coal',
    diamond_ore: 'diamond',
    deepslate_diamond_ore: 'diamond',
    gold_ore: 'raw_gold',
    deepslate_gold_ore: 'raw_gold',
    copper_ore: 'raw_copper',
    oak_log: 'oak_log',
    birch_log: 'birch_log',
    spruce_log: 'spruce_log',
    wheat: 'wheat',
    sand: 'sand',
    gravel: 'gravel',
};

const SMELT_RESULT = {
    raw_iron: 'iron_ingot', raw_gold: 'gold_ingot', raw_copper: 'copper_ingot',
    beef: 'cooked_beef', porkchop: 'cooked_porkchop', chicken: 'cooked_chicken', mutton: 'cooked_mutton',
    cod: 'cooked_cod', salmon: 'cooked_salmon', potato: 'baked_potato', sand: 'glass',
    cobblestone: 'stone', clay_ball: 'brick', kelp: 'dried_kelp',
    oak_log: 'charcoal', birch_log: 'charcoal', spruce_log: 'charcoal', jungle_log: 'charcoal', acacia_log: 'charcoal', dark_oak_log: 'charcoal',
};

const SMELT_OUTPUTS = new Set([
    'iron_ingot', 'gold_ingot', 'copper_ingot', 'netherite_scrap', 'charcoal', 'glass', 'brick',
    'cooked_beef', 'cooked_porkchop', 'cooked_chicken', 'cooked_mutton', 'cooked_cod', 'cooked_salmon',
    'baked_potato', 'dried_kelp',
]);

function inventoryDelta(before, after, item) {
    if (!item) return itemCountTotal(after) - itemCountTotal(before);
    return inventoryCount(after, item) - inventoryCount(before, item);
}

export const SKILLS = {
    goto: {
        tool: 'go_to_position',
        description: '走到指定坐标附近；长距离会自动分多段走，不会一次 25 秒超时就放弃。',
        schema: {
            type: 'object',
            properties: {
                x: { type: 'number' }, y: { type: 'number' }, z: { type: 'number' },
                range: { type: 'number', description: '到达半径，默认 2' },
            },
            required: ['x', 'y', 'z'],
            additionalProperties: false,
        },
        async run(ctx, args, { signal } = {}) {
            const target = { x: Number(args.x), y: Number(args.y), z: Number(args.z) };
            const range = Number(args.range || 2) + 2;
            let last = null, stall = 0, text = '';
            for (let i = 0; i < 40; i++) {
                if (signal?.aborted) throw new Error('aborted');
                const now = pos(await ctx.body.getState({ fresh: true }));
                const d = distance(now, target);
                if (d <= range) return { text: `已到达目标附近（${i} 段，剩余 ${d.toFixed(1)} 格）` };
                // One 260-block GoalNear times out the pathfinder; walk in <=24 block hops.
                const ratio = Math.min(1, 24 / Math.max(1, d));
                const way = {
                    x: Math.round(now.x + (target.x - now.x) * ratio),
                    y: d < 40 ? Math.round(target.y) : Math.round(now.y),
                    z: Math.round(now.z + (target.z - now.z) * ratio),
                };
                const res = await ctx.bus.run('go_to_position',
                    { ...way, range: d < 40 ? Number(args.range || 2) : 3 },
                    { priority: 50, timeoutMs: 30000, signal });
                text = String(res.text || '');
                const after = pos(await ctx.body.getState({ fresh: true }));
                const left = distance(after, target);
                if (left <= range) return { text: `已到达目标附近（${i + 1} 段，剩余 ${left.toFixed(1)} 格）` };
                if (last && distance(last, after) < 2) stall++; else stall = 0;
                last = after;
                if (stall >= 3) return { text: `多段寻路卡住：${text.slice(0, 120)}` };
            }
            return { text: `多段寻路后仍未到达：${text.slice(0, 120)}` };
        },
        verify(before, after, args) {
            const d = distance(pos(after), { x: args.x, y: args.y, z: args.z });
            const range = Number(args.range || 2);
            return { ok: d <= range + 2.0, reason: `距目标 ${d.toFixed(1)} 格（允许 ${range + 2}）` };
        },
    },
    goto_player: {
        tool: 'go_to_player',
        description: '走到某个在线玩家身边。',
        schema: {
            type: 'object',
            properties: { player_name: { type: 'string' }, distance: { type: 'number' } },
            required: ['player_name'],
            additionalProperties: false,
        },
        verify(before, after, args, result) {
            const p = (after?.nearbyEntities || []).find(e => e.name === args.player_name);
            return { ok: Boolean(p) && (p.dist || 99) <= Number(args.distance || 2.5) + 2, reason: p ? `距 ${args.player_name} ${p.dist} 格` : '玩家不在附近' };
        },
    },
    collect: {
        tool: 'collect_blocks',
        description: '采集指定方块若干；会自动走到方块旁。',
        schema: {
            type: 'object',
            properties: {
                block_name: { type: 'string', description: 'MC 1.21.6 方块 ID，例如 oak_log / cobblestone / iron_ore' },
                count: { type: 'integer', minimum: 1, maximum: 32 },
            },
            required: ['block_name', 'count'],
            additionalProperties: false,
        },
        async run(ctx, args, { signal } = {}) {
            const res = await ctx.bus.run('collect_blocks', args, { priority: 50, timeoutMs: 60000, signal });
            const text = String(res.text || '');
            // Drops stay on the ground unless we walk over them; mine, then pick up.
            if (/已采集\s*[1-9]/.test(text)) {
                try {
                    await ctx.bus.run('pickup_nearby_items', { radius: 6 }, { priority: 50, timeoutMs: 20000, signal });
                } catch {}
            }
            return { text };
        },
        verify(before, after, args) {
            const item = COLLECT_ITEM[args.block_name] || args.block_name;
            const delta = inventoryDelta(before, after, item);
            return { ok: delta > 0, reason: `${item} 背包变化 ${delta >= 0 ? '+' : ''}${delta}` };
        },
    },
    craft: {
        tool: 'craft_item',
        description: '合成物品（需要材料与附近工作台时先准备）。',
        schema: {
            type: 'object',
            properties: { item_name: { type: 'string' }, count: { type: 'integer', minimum: 1, maximum: 32 } },
            required: ['item_name'],
            additionalProperties: false,
        },
        verify(before, after, args, result) {
            const delta = inventoryDelta(before, after, args.item_name);
            return { ok: delta > 0 || /已成功合成/.test(result?.text || ''), reason: `${args.item_name} 背包变化 ${delta >= 0 ? '+' : ''}${delta}` };
        },
    },
    place: {
        tool: 'place_block',
        description: '从背包消耗一个方块，放到指定坐标。',
        schema: {
            type: 'object',
            properties: {
                x: { type: 'integer' }, y: { type: 'integer' }, z: { type: 'integer' },
                block_name: { type: 'string' },
            },
            required: ['x', 'y', 'z', 'block_name'],
            additionalProperties: false,
        },
        verify(before, after, args, result) {
            const text = String(result?.text || '');
            const delta = inventoryDelta(before, after, args.block_name);
            if (delta < 0 && notFailed(text)) return { ok: true, reason: `${args.block_name} 背包变化 ${delta}` };
            // Target already holds this block: the placement goal is satisfied.
            if (new RegExp(`已有方块\\s*${args.block_name}(\\s|，|。|$)`).test(text)) {
                return { ok: true, reason: `目标位置已有 ${args.block_name}` };
            }
            return { ok: false, reason: `${args.block_name} 背包变化 ${delta}` };
        },
    },
    dig: {
        tool: 'dig_block',
        description: '挖掉指定坐标的方块。',
        schema: {
            type: 'object',
            properties: { x: { type: 'integer' }, y: { type: 'integer' }, z: { type: 'integer' } },
            required: ['x', 'y', 'z'],
            additionalProperties: false,
        },
        verify(before, after, args, result) {
            return { ok: notFailed(result?.text), reason: '工具返回成功' };
        },
    },
    eat: {
        tool: 'eat_food',
        description: '吃背包里的食物，恢复饥饿与血量。',
        schema: {
            type: 'object',
            properties: { food_name: { type: 'string' } },
            additionalProperties: false,
        },
        verify(before, after, args, result) {
            return {
                ok: Number(after?.food || 0) > Number(before?.food || 0) || Number(after?.health || 0) > Number(before?.health || 0) || /已吃下/.test(result?.text || ''),
                reason: `饥饿 ${before?.food}->${after?.food}，血量 ${before?.health}->${after?.health}`,
            };
        },
    },
    attack: {
        tool: 'attack_entity',
        description: '攻击附近指定类型的敌对生物。',
        schema: {
            type: 'object',
            properties: { entity_type: { type: 'string', description: '例如 zombie / skeleton / creeper' } },
            required: ['entity_type'],
            additionalProperties: false,
        },
        verify(before, after, args, result) {
            const beforeNear = hostiles(before).filter(e => e.name === args.entity_type).length;
            const afterNear = hostiles(after).filter(e => e.name === args.entity_type).length;
            return { ok: afterNear < beforeNear || /正在攻击|已迎战/.test(result?.text || ''), reason: `${args.entity_type} 附近数量 ${beforeNear}->${afterNear}` };
        },
    },
    flee: {
        tool: 'move_away',
        description: '从当前位置往远处走，用于脱战/离开水域。',
        schema: {
            type: 'object',
            properties: { distance: { type: 'integer', minimum: 4, maximum: 32 } },
            additionalProperties: false,
        },
        verify(before, after, args, result) {
            const moved = distance(pos(before), pos(after));
            return { ok: moved >= Math.min(4, Number(args.distance || 12) / 2) || /已远离/.test(result?.text || ''), reason: `移动 ${moved.toFixed(1)} 格` };
        },
    },
    surface: {
        tool: 'go_to_surface',
        description: '向上走到露天水面/地表，用于溺水或困在地下。',
        schema: { type: 'object', properties: {}, additionalProperties: false },
        verify(before, after, args, result) {
            const text = String(result?.text || '');
            const reached = /已上行至|已在地表/.test(text);
            const ok = reached;
            return { ok, reason: `${text.slice(0, 100) || '无返回'}；水中=${after?.env?.inWater} 氧气 ${before?.env?.oxygen}->${after?.env?.oxygen}` };
        },
    },
    sleep: {
        tool: 'sleep_in_bed',
        description: '找附近的床睡觉，跳过夜晚。',
        schema: { type: 'object', properties: {}, additionalProperties: false },
        verify(before, after, args, result) {
            return { ok: /已躺|睡觉|睡下/.test(result?.text || ''), reason: '工具返回睡觉结果' };
        },
    },
    chest: {
        tool: 'chest_action',
        description: '与最近箱子交互：list 查看、withdraw 取出、deposit 存入；会自动走到箱子旁，不需要先 goto。',
        schema: {
            type: 'object',
            properties: {
                action: { type: 'string', enum: ['list', 'withdraw', 'deposit'] },
                item_name: { type: 'string' },
                count: { type: 'integer', minimum: 1, maximum: 64 },
                radius: { type: 'integer', minimum: 4, maximum: 32 },
                x: { type: 'integer' }, y: { type: 'integer' }, z: { type: 'integer' },
            },
            required: ['action'],
            additionalProperties: false,
        },
        precheck(args) {
            if (args.action !== 'list' && !args.item_name) return 'withdraw/deposit 必须给 item_name';
            return null;
        },
        verify(before, after, args, result) {
            if (args.action === 'list') return { ok: notFailed(result?.text), reason: '查看箱子' };
            const delta = inventoryDelta(before, after, args.item_name);
            const ok = args.action === 'withdraw' ? delta > 0 : delta < 0;
            return { ok: ok || notFailed(result?.text), reason: `${args.item_name} 背包变化 ${delta}` };
        },
    },
    store: {
        description: '把背包里多种物品一次存入最近箱子（自动走过去，无需先 goto/list）。',
        schema: {
            type: 'object',
            properties: {
                items: { type: 'object', description: '物品名->数量，例如 {"wheat_seeds":64,"wheat":64}' },
                radius: { type: 'integer', minimum: 4, maximum: 32 },
                x: { type: 'integer' }, y: { type: 'integer' }, z: { type: 'integer' },
            },
            required: ['items'],
            additionalProperties: false,
        },
        async run(ctx, args, { signal } = {}) {
            const items = args.items && typeof args.items === 'object' ? args.items : {};
            const out = [];
            let targets = [];
            if (args.x !== undefined && args.y !== undefined && args.z !== undefined) {
                targets = [{ x: args.x, y: args.y, z: args.z }];
            } else {
                const st = await ctx.body.getState({ fresh: true }).catch(() => null);
                for (const line of st?.knownChestsSummary || []) {
                    const m = String(line).match(/(?:chest|barrel)\((-?\d+),(-?\d+),(-?\d+)\)/);
                    if (m) targets.push({ x: Number(m[1]), y: Number(m[2]), z: Number(m[3]) });
                }
            }
            if (!targets.length) targets = [null];
            for (const [item, count] of Object.entries(items)) {
                let remaining = Math.max(1, Number(count) || 64);
                for (const t of targets) {
                    if (signal?.aborted) throw new Error('aborted');
                    const r = await ctx.bus.run('chest_action', {
                        action: 'deposit', item_name: item, count: remaining, radius: args.radius || 16, ...(t || {}),
                    }, { priority: 50, timeoutMs: 60000, signal });
                    const text = String(r.text || '');
                    out.push(`${item}@${t ? `${t.x},${t.y},${t.z}` : 'nearest'}: ${text.slice(0, 80)}`);
                    const moved = text.match(/已存入\s*(\d+)/);
                    if (moved) {
                        remaining -= Number(moved[1]);
                        if (remaining <= 0) break;
                    } else if (!/destination full|满/i.test(text)) {
                        break;
                    }
                }
            }
            return { text: out.join(' | ') || '没有可存入的物品。' };
        },
        verify(before, after, args) {
            const changed = Object.keys(args.items || {}).filter(i => inventoryDelta(before, after, i) < 0);
            return { ok: changed.length > 0, reason: `已存入 ${changed.join(',') || '（无物品减少）'}` };
        },
    },
    till_sow: {
        tool: 'till_and_sow',
        description: '把泥土/草方块犁成耕地并种下种子。',
        schema: {
            type: 'object',
            properties: {
                x: { type: 'integer' }, y: { type: 'integer' }, z: { type: 'integer' },
                seed_name: { type: 'string', description: '默认 wheat_seeds' },
            },
            required: ['x', 'y', 'z'],
            additionalProperties: false,
        },
        verify(before, after, args, result) {
            return { ok: notFailed(result?.text) && /耕地|种下|已/.test(result?.text || ''), reason: '工具返回种植结果' };
        },
    },
    terrain: {
        tool: 'get_terrain_map',
        description: '看当前位置周围的 ASCII 俯视图，确认空地、水、栅栏、农田和建筑。',
        schema: {
            type: 'object',
            properties: { radius: { type: 'integer', minimum: 6, maximum: 14 } },
            additionalProperties: false,
        },
        verify(before, after, args, result) {
            return { ok: String(result?.text || '').length > 20, reason: '拿到地形图' };
        },
    },
    scan: {
        tool: 'scan_area',
        description: '扫描附近指定方块或实体。',
        schema: {
            type: 'object',
            properties: { radius: { type: 'integer', minimum: 4, maximum: 32 }, block_name: { type: 'string' } },
            additionalProperties: false,
        },
        verify(before, after, args, result) {
            return { ok: String(result?.text || '').length > 0, reason: '扫描完成' };
        },
    },
    equip: {
        tool: 'equip_item',
        description: '把背包物品装备到手上或护甲槽。',
        schema: {
            type: 'object',
            properties: {
                item_name: { type: 'string' },
                destination: { type: 'string', description: 'hand/head/torso/legs/feet/off-hand' },
            },
            required: ['item_name'],
            additionalProperties: false,
        },
        verify(before, after, args, result) {
            return { ok: String(after?.heldItem || '') === args.item_name || /已装备/.test(result?.text || ''), reason: `手持 ${after?.heldItem}` };
        },
    },
    smelt: {
        description: '烧炼/烹饪：放入原料后等待并自动取成品；会自动沿用炉内燃料，满槽会给出明确原因。',
        schema: {
            type: 'object',
            properties: {
                item_name: { type: 'string', description: '原料，例如 raw_iron / beef / sand' },
                count: { type: 'integer', minimum: 1, maximum: 32 },
                fuel_name: { type: 'string' },
            },
            required: ['item_name'],
            additionalProperties: false,
        },
        precheck(args, state) {
            const item = String(args.item_name || '').trim();
            if (!item) return '缺少 item_name';
            if (SMELT_OUTPUTS.has(item)) return `item_name 要填原料（如 raw_iron/beef），不是成品 ${item}`;
            if (state && inventoryCount(state, item) <= 0) return `背包里没有原料 ${item}；先 collect 或从箱子取`;
            return null;
        },
        async run(ctx, args, { signal } = {}) {
            const before = await ctx.body.getState({ fresh: true });
            const res = await ctx.bus.run('smelt_item', args, { priority: 50, timeoutMs: 60000, signal });
            const first = String(res.text || '');
            if (/失败|异常|destination full|没有|未找到|禁止|无法|取不出/i.test(first)) return { text: first };
            const outItem = SMELT_RESULT[args.item_name] || '';
            if (!outItem) return { text: first };
            const want = Math.max(1, Number(args.count) || 1);
            const inputCount = inventoryCount(before, args.item_name);
            const target = Math.min(want, inputCount || want);
            let produced = 0;
            for (let i = 0; i < 16; i++) {
                await new Promise(r => setTimeout(r, 3000));
                if (signal?.aborted) throw new Error('aborted');
                try { await ctx.bus.run('clear_furnace', {}, { priority: 50, timeoutMs: 30000, signal }); } catch {}
                const now = await ctx.body.getState({ fresh: true });
                produced = inventoryCount(now, outItem) - inventoryCount(before, outItem);
                if (produced >= target) {
                    return { text: `${first} 已取出 ${outItem}（本次 +${produced}/${target}，背包 ${inventoryCount(now, outItem)} 个）` };
                }
            }
            if (produced > 0) {
                return { text: `${first} 已取出 ${outItem}（本次 +${produced}/${target}，熔炉可能仍在烧或输入被退回）` };
            }
            return { text: `${first} 48 秒内未看到 ${outItem} 产出，可能燃料/槽位/熔炉位置有问题` };
        },
        verify(before, after, args) {
            const outItem = SMELT_RESULT[args.item_name] || '';
            if (!outItem) return { ok: true, reason: 'smelt 已执行（未映射产出物）' };
            const delta = inventoryCount(after, outItem) - inventoryCount(before, outItem);
            return { ok: delta > 0, reason: `${outItem} 背包变化 ${delta >= 0 ? '+' : ''}${delta}` };
        },
    },
    clear_furnace: {
        tool: 'clear_furnace',
        description: '走到熔炉取走烧好的成品；可传 x/y/z 指定炉子。smelt 返回 destination full 时先调用。',
        schema: {
            type: 'object',
            properties: {
                x: { type: 'integer' },
                y: { type: 'integer' },
                z: { type: 'integer' },
            },
            additionalProperties: false,
        },
        verify(before, after, args, result) {
            const text = String(result?.text || '');
            return { ok: notFailed(text), reason: text.slice(0, 160) || '熔炉没有返回内容' };
        },
    },
    pickup: {
        tool: 'pickup_nearby_items',
        description: '捡起附近掉落物。',
        schema: {
            type: 'object',
            properties: { radius: { type: 'integer', minimum: 4, maximum: 24 } },
            additionalProperties: false,
        },
        verify(before, after, args, result) {
            const text = String(result?.text || '');
            // "附近没有掉落物" means nothing to pick up, not a failure.
            return { ok: notFailed(text) || /没有掉落物|附近没有/.test(text), reason: text.slice(0, 80) || '工具返回拾取结果' };
        },
    },
    toss: {
        tool: 'toss_item',
        description: '从背包丢弃指定物品，腾出空间。',
        schema: {
            type: 'object',
            properties: { item_name: { type: 'string' }, count: { type: 'integer', minimum: 1, maximum: 64 } },
            required: ['item_name'],
            additionalProperties: false,
        },
        verify(before, after, args) {
            const delta = inventoryDelta(before, after, args.item_name);
            return { ok: delta < 0, reason: `${args.item_name} 背包变化 ${delta}` };
        },
    },
    give: {
        tool: 'give_to_player',
        description: '走到玩家身边并丢给他物品。',
        schema: {
            type: 'object',
            properties: {
                player_name: { type: 'string' }, item_name: { type: 'string' }, count: { type: 'integer', minimum: 1 },
            },
            required: ['player_name', 'item_name'],
            additionalProperties: false,
        },
        verify(before, after, args, result) {
            const delta = inventoryDelta(before, after, args.item_name);
            return { ok: delta < 0 || /已丢给/.test(result?.text || ''), reason: `${args.item_name} 背包变化 ${delta}` };
        },
    },
    say: {
        tool: 'chat',
        description: '在公屏说一句简短中文（任务中尽量少用）。',
        schema: {
            type: 'object',
            properties: { message: { type: 'string', maxLength: 160 } },
            required: ['message'],
            additionalProperties: false,
        },
        verify(before, after, args, result) {
            return { ok: notFailed(result?.text), reason: '已发送' };
        },
    },
    use_plugin: {
        tool: 'use_plugin',
        description: '运行已注册的热加载生存插件。plugin_name 必须来自 planner 里的实时插件列表（整理箱子/赶动物繁殖/收麦做面包等），params 按插件说明传。',
        schema: {
            type: 'object',
            properties: {
                plugin_name: { type: 'string' },
                params: { type: 'object' },
            },
            required: ['plugin_name'],
            additionalProperties: false,
        },
        verify(before, after, args, result) {
            const text = String(result?.text || '');
            return { ok: text.length > 0 && notFailed(text), reason: text.slice(0, 160) || `插件 ${args.plugin_name} 没有返回内容` };
        },
    },
};

export function skillByName(name) {
    return SKILLS[name] || null;
}

export function plannerCatalog() {
    const lines = ['可用技能（只能选这些，参数必须符合）：'];
    for (const [name, s] of Object.entries(SKILLS)) {
        const args = Object.entries(s.schema.properties || {})
            .map(([k, v]) => `${k}:${v.type}${s.schema.required?.includes(k) ? '' : '?'}`)
            .join(', ');
        lines.push(`- ${name}(${args}) — ${s.description}`);
    }
    return lines.join('\n');
}

export function planToolSchema() {
    return {
        type: 'function',
        function: {
            name: 'submit_plan',
            description: '提交下一步可执行计划。每一步必须是可用技能；运行时会真实执行并校验结果。',
            parameters: {
                type: 'object',
                properties: {
                    steps: {
                        type: 'array',
                        minItems: 0,
                        maxItems: 5,
                        items: {
                            type: 'object',
                            properties: {
                                skill: { type: 'string', enum: Object.keys(SKILLS) },
                                args: { type: 'object' },
                                expect: { type: 'string', description: '这一步行之有效的简短中文验收描述' },
                            },
                            required: ['skill', 'args'],
                        },
                    },
                    done: { type: 'boolean', description: '整个目标是否已经完成' },
                    summary: { type: 'string', description: '给玩家的 1 句简短说明' },
                },
                required: ['steps'],
            },
        },
    };
}
