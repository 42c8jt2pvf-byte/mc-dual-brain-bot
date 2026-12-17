// gathering2 技能族契约测试：正常路径、假成功拒绝、前置拒绝。
//
// 不碰 Minecraft：fake ctx 的 bus.run 记录调用顺序并返回中文文本；
// 背包 before/after 是唯一验收依据，文本只用于解释。

import test from 'node:test';
import assert from 'node:assert/strict';

import { gathering2Skills } from '../skills/gathering2.mjs';
import { validateSchema } from '../skills/_core.mjs';

function baseState(over = {}) {
    return {
        position: { x: 0, y: 64, z: 0 },
        health: 20,
        food: 20,
        freeSlots: 10,
        inventory: {},
        heldItem: 'empty',
        env: { inWater: false, oxygen: 20, time: 'day' },
        nearbyEntities: [],
        droppedItems: [],
        knownChestsSummary: [],
        ...over,
    };
}

/** fake ctx：getState 按数组顺序返回；bus.run 记录调用并按 handler 返回。 */
function ctxWith(states, handlers = {}) {
    const calls = [];
    const list = Array.isArray(states) ? states : [states];
    let i = 0;
    const ctx = {
        body: { getState: async () => list[Math.min(i++, list.length - 1)] },
        bus: {
            run: async (name, args, opts) => {
                calls.push({ name, args, opts });
                const handler = handlers[name];
                if (typeof handler === 'function') return handler(args, calls.length);
                if (Array.isArray(handler)) return handler.shift() ?? { text: '' };
                return { text: '' };
            },
        },
        log() {},
    };
    return { ctx, calls };
}

// ---------------------------------------------------------------------------
// 前置条件（所有技能共用）
// ---------------------------------------------------------------------------

test('通用前置：背包空位<=1、6 格内敌对且血<=12、缺氧都要拒绝', () => {
    const args = { count: 1 };
    assert.match(gathering2Skills.gather_clay.precheck(args, baseState({ freeSlots: 1 })), /空位/);
    assert.match(
        gathering2Skills.chop_tree.precheck({}, baseState({
            health: 12,
            nearbyEntities: [{ name: 'zombie', type: 'hostile', dist: 5 }],
        })),
        /zombie/,
    );
    assert.match(
        gathering2Skills.gather_sand.precheck(args, baseState({ env: { inWater: true, oxygen: 8 } })),
        /缺氧/,
    );
    assert.equal(gathering2Skills.gather_clay.precheck(args, baseState()), null);
});

// ---------------------------------------------------------------------------
// chop_tree
// ---------------------------------------------------------------------------

test('chop_tree 正常：scan → collect → pickup → 树根补种，verify 看原木增量', async () => {
    const { ctx, calls } = ctxWith(
        baseState({ inventory: { oak_sapling: 1 } }),
        {
            scan_area: () => ({ text: '找到 2 处 oak_log：(5, 70, 3), (6, 66, 4)' }),
            collect_blocks: () => ({ text: '已采集 3 个 oak_log' }),
            pickup_nearby_items: () => ({ text: '捡起 3 个 oak_log' }),
            place_block: () => ({ text: '已在 (6, 66, 4) 手动放置 1 个 oak_sapling（消耗背包物品）。' }),
        },
    );
    const args = { tree_type: 'oak', count: 3 };
    const before = baseState({ inventory: { oak_sapling: 1 } });

    const result = await gathering2Skills.chop_tree.run(ctx, args, {});
    const after = baseState({ inventory: { oak_log: 3 } });
    const verdict = gathering2Skills.chop_tree.verify(before, after, args, result);

    assert.deepEqual(calls.map(c => c.name), ['scan_area', 'collect_blocks', 'pickup_nearby_items', 'place_block']);
    assert.equal(calls[0].args.block_name, 'oak_log');
    assert.equal(calls[0].args.radius, 24);
    assert.deepEqual(calls[3].args, { x: 6, y: 66, z: 4, block_name: 'oak_sapling' });
    assert.equal(verdict.ok, true, verdict.reason);
    assert.match(verdict.reason, /oak_log \+3/);
    assert.match(verdict.reason, /已补种/);
});

test('chop_tree 没有树苗：不补种、不报错，reason 写明未补种', async () => {
    const { ctx, calls } = ctxWith(
        baseState({ inventory: {} }),
        {
            scan_area: () => ({ text: '找到 1 处 birch_log：(2, 68, 2)' }),
            collect_blocks: () => ({ text: '已采集 2 个 birch_log' }),
            pickup_nearby_items: () => ({ text: '捡起 2 个 birch_log' }),
        },
    );
    const args = { tree_type: 'birch', count: 2 };
    const before = baseState();

    const result = await gathering2Skills.chop_tree.run(ctx, args, {});
    const after = baseState({ inventory: { birch_log: 2 } });
    const verdict = gathering2Skills.chop_tree.verify(before, after, args, result);

    assert.ok(!calls.some(c => c.name === 'place_block'));
    assert.match(result.text, /未补种/);
    assert.equal(verdict.ok, true, verdict.reason);
    assert.match(verdict.reason, /未补种/);
});

test('chop_tree 假成功：文本说已采集但原木没增加 → verify false', async () => {
    const args = { tree_type: 'oak', count: 3 };
    const result = { found: true, log: 'oak_log', sapling: 'oak_sapling', replanted: false, text: '已采集 3 个 oak_log' };
    const verdict = gathering2Skills.chop_tree.verify(baseState(), baseState(), args, result);

    assert.equal(verdict.ok, false);
    assert.match(verdict.reason, /没增加/);
});

test('chop_tree 附近没有原木：返回 found:false，不调用 collect_blocks', async () => {
    const { ctx, calls } = ctxWith(baseState(), {
        scan_area: () => ({ text: '半径 24 格内未找到 oak_log。' }),
    });
    const result = await gathering2Skills.chop_tree.run(ctx, {}, {});
    const verdict = gathering2Skills.chop_tree.verify(baseState(), baseState(), {}, result);

    assert.equal(result.found, false);
    assert.deepEqual(calls.map(c => c.name), ['scan_area']);
    assert.equal(verdict.ok, false);
});

// ---------------------------------------------------------------------------
// forage
// ---------------------------------------------------------------------------

test('forage 浆果丛：用 use_on_block 右键采摘，verify 看甜浆果增量', async () => {
    const { ctx, calls } = ctxWith(baseState(), {
        scan_area: () => ({ text: '找到 2 处 sweet_berry_bush：(3, 65, 2), (4, 65, 2)' }),
        use_on_block: () => ({ text: '已对 (3, 65, 2) 的 sweet_berry_bush 执行右键交互。' }),
    });
    const args = { item: 'sweet_berries', count: 2 };
    const before = baseState();

    const result = await gathering2Skills.forage.run(ctx, args, {});
    const after = baseState({ inventory: { sweet_berries: 2 } });
    const verdict = gathering2Skills.forage.verify(before, after, args, result);

    assert.deepEqual(calls.map(c => c.name), ['scan_area', 'use_on_block', 'use_on_block']);
    assert.deepEqual(calls[1].args, { x: 3, y: 65, z: 2 });
    assert.equal(verdict.ok, true, verdict.reason);
    assert.match(verdict.reason, /sweet_berries \+2/);
});

test('forage 蘑菇：走 collect_blocks，假成功被 verify 拒绝', async () => {
    const { ctx, calls } = ctxWith(baseState(), {
        scan_area: () => ({ text: '找到 1 处 brown_mushroom：(7, 63, 1)' }),
        collect_blocks: () => ({ text: '已采集 2 个 brown_mushroom' }),
        pickup_nearby_items: () => ({ text: '捡起 2 个 brown_mushroom' }),
    });
    const args = { item: 'brown_mushroom', count: 2 };
    const before = baseState();
    const result = await gathering2Skills.forage.run(ctx, args, {});

    assert.deepEqual(calls.map(c => c.name), ['scan_area', 'collect_blocks', 'pickup_nearby_items']);
    const verdict = gathering2Skills.forage.verify(before, before, args, result);
    assert.equal(verdict.ok, false);
    assert.match(verdict.reason, /没增加/);

    const okVerdict = gathering2Skills.forage.verify(
        before, baseState({ inventory: { brown_mushroom: 2 } }), args, result,
    );
    assert.equal(okVerdict.ok, true, okVerdict.reason);
});

test('forage 找不到目标：found:false + verify 拒绝', async () => {
    const { ctx, calls } = ctxWith(baseState(), {
        scan_area: () => ({ text: '半径 16 格内未找到 kelp。' }),
    });
    const result = await gathering2Skills.forage.run(ctx, { item: 'kelp', count: 1 }, {});
    assert.equal(result.found, false);
    assert.ok(!calls.some(c => c.name === 'collect_blocks'));
    assert.equal(gathering2Skills.forage.verify(baseState(), baseState(), { item: 'kelp' }, result).ok, false);
});

// ---------------------------------------------------------------------------
// fish
// ---------------------------------------------------------------------------

test('fish 正常：先确认插件目录，再交给 use_plugin，verify 看鱼增量', async () => {
    const { ctx, calls } = ctxWith(baseState({ inventory: { fishing_rod: 1 } }), {
        list_plugins: () => ({ text: '已注册热加载插件（1个）：\n- fish (v1): 自动钓鱼' }),
        use_plugin: () => ({ text: '已钓到 2 条鱼' }),
    });
    const args = { count: 2, radius: 8 };
    const before = baseState({ inventory: { fishing_rod: 1 } });

    const result = await gathering2Skills.fish.run(ctx, args, {});
    const after = baseState({ inventory: { fishing_rod: 1, cod: 2 } });
    const verdict = gathering2Skills.fish.verify(before, after, args, result);

    assert.deepEqual(calls.map(c => c.name), ['list_plugins', 'use_plugin']);
    assert.deepEqual(calls[1].args, { plugin_name: 'fish', params: { count: 2, radius: 8 } });
    assert.equal(verdict.ok, true, verdict.reason);
    assert.match(verdict.reason, /鱼 \+2/);
});

test('fish 插件不存在：明确失败，不转发 use_plugin', async () => {
    const { ctx, calls } = ctxWith(baseState({ inventory: { fishing_rod: 1 } }), {
        list_plugins: () => ({ text: '已注册热加载插件（1个）：\n- station (v1): 工作站 GUI' }),
    });
    const result = await gathering2Skills.fish.run(ctx, { count: 1 }, {});
    const verdict = gathering2Skills.fish.verify(baseState(), baseState(), {}, result);

    assert.equal(result.pluginMissing, true);
    assert.match(result.text, /fish 不存在/);
    assert.deepEqual(calls.map(c => c.name), ['list_plugins']);
    assert.equal(verdict.ok, false);
    assert.match(verdict.reason, /fish/);
});

test('fish 假成功：插件说钓到但四种鱼都没增加 → verify false', () => {
    const verdict = gathering2Skills.fish.verify(
        baseState(), baseState(), { count: 1 },
        { text: '已钓到 1 条鱼' },
    );
    assert.equal(verdict.ok, false);
    assert.match(verdict.reason, /没增加/);
});

test('fish 没有鱼竿 → precheck 拒绝', () => {
    assert.match(gathering2Skills.fish.precheck({ count: 1 }, baseState()), /鱼竿/);
});

// ---------------------------------------------------------------------------
// shear
// ---------------------------------------------------------------------------

test('shear 正常：按羊数量 interact_entity，verify 看羊毛增量', async () => {
    const sheepState = baseState({
        inventory: { shears: 1 },
        nearbyEntities: [
            { name: 'sheep', type: 'passive', dist: 4 },
            { name: 'sheep', type: 'passive', dist: 6 },
        ],
    });
    const afterState = baseState({
        inventory: { shears: 1, white_wool: 2 },
        nearbyEntities: sheepState.nearbyEntities,
    });
    const { ctx, calls } = ctxWith([sheepState, afterState], {
        interact_entity: () => ({ text: '已与附近的 sheep 交互（使用 shears）。' }),
    });
    const args = { count: 2 };
    const before = baseState({ inventory: { shears: 1 } });

    const result = await gathering2Skills.shear.run(ctx, args, {});
    const after = baseState({ inventory: { shears: 1, white_wool: 2 } });
    const verdict = gathering2Skills.shear.verify(before, after, args, result);

    assert.deepEqual(calls.map(c => c.name), ['interact_entity', 'interact_entity']);
    assert.deepEqual(calls[0].args, { entity_type: 'sheep', item_name: 'shears' });
    assert.match(result.text, /羊毛 \+2/);
    assert.equal(verdict.ok, true, verdict.reason);
    assert.match(verdict.reason, /羊毛 \+2/);
});

test('shear 没有剪刀 → precheck 拒绝', () => {
    assert.match(gathering2Skills.shear.precheck({ count: 1 }, baseState()), /剪刀/);
});

test('shear 假成功：交互成功但羊毛没增加 → verify false，文本提示可能没毛', async () => {
    const sheepState = baseState({
        inventory: { shears: 1 },
        nearbyEntities: [{ name: 'sheep', type: 'passive', dist: 4 }],
    });
    const { ctx } = ctxWith([sheepState, sheepState], {
        interact_entity: () => ({ text: '已与附近的 sheep 交互（使用 shears）。' }),
    });
    const before = baseState({ inventory: { shears: 1 } });
    const result = await gathering2Skills.shear.run(ctx, { count: 1 }, {});
    const verdict = gathering2Skills.shear.verify(before, before, { count: 1 }, result);

    assert.match(result.text, /羊可能没有毛/);
    assert.equal(verdict.ok, false);
    assert.match(verdict.reason, /没毛|没增加/);
});

// ---------------------------------------------------------------------------
// milk
// ---------------------------------------------------------------------------

test('milk 正常：interact_entity 持桶，verify 看 milk_bucket 增量', async () => {
    const { ctx, calls } = ctxWith(baseState({ inventory: { bucket: 1 } }), {
        interact_entity: () => ({ text: '已与附近的 cow 交互（使用 bucket）。' }),
    });
    const args = { animal: 'cow' };
    const before = baseState({ inventory: { bucket: 1 } });

    const result = await gathering2Skills.milk.run(ctx, args, {});
    const after = baseState({ inventory: { milk_bucket: 1 } });
    const verdict = gathering2Skills.milk.verify(before, after, args, result);

    assert.deepEqual(calls[0].args, { entity_type: 'cow', item_name: 'bucket' });
    assert.equal(verdict.ok, true, verdict.reason);
    assert.match(verdict.reason, /milk_bucket \+1/);
});

test('milk 没有空桶 → precheck 拒绝；假成功 → verify false', async () => {
    assert.match(gathering2Skills.milk.precheck({ animal: 'cow' }, baseState()), /空桶/);

    const { ctx } = ctxWith(baseState({ inventory: { bucket: 1 } }), {
        interact_entity: () => ({ text: '已与附近的 cow 交互（使用 bucket）。' }),
    });
    const before = baseState({ inventory: { bucket: 1 } });
    const result = await gathering2Skills.milk.run(ctx, { animal: 'cow' }, {});
    const verdict = gathering2Skills.milk.verify(before, before, { animal: 'cow' }, result);
    assert.equal(verdict.ok, false);
});

// ---------------------------------------------------------------------------
// collect_eggs
// ---------------------------------------------------------------------------

test('collect_eggs 正常：有掉落物就捡，verify 看 egg 增量', async () => {
    const st = baseState({ droppedItems: ['(1,64,1)@1.0m', '(2,64,1)@2.0m'] });
    const { ctx, calls } = ctxWith(st, {
        pickup_nearby_items: () => ({ text: '已前往捡取 2 处附近掉落物。' }),
    });
    const args = { radius: 8 };
    const before = baseState();

    const result = await gathering2Skills.collect_eggs.run(ctx, args, {});
    const after = baseState({ inventory: { egg: 2 } });
    const verdict = gathering2Skills.collect_eggs.verify(before, after, args, result);

    assert.deepEqual(calls[0].args, { radius: 8 });
    assert.equal(result.nothing, false);
    assert.equal(verdict.ok, true, verdict.reason);
    assert.match(verdict.reason, /egg \+2/);
});

test('collect_eggs 没有掉落物：verify 通过并说明没有掉落物', async () => {
    const { ctx } = ctxWith(baseState({ droppedItems: [] }), {
        pickup_nearby_items: () => ({ text: '附近 8 格内没有掉落物。' }),
    });
    const result = await gathering2Skills.collect_eggs.run(ctx, { radius: 8 }, {});
    const verdict = gathering2Skills.collect_eggs.verify(baseState(), baseState(), { radius: 8 }, result);

    assert.equal(result.nothing, true);
    assert.equal(verdict.ok, true, verdict.reason);
    assert.match(verdict.reason, /没有掉落物/);
});

test('collect_eggs 假成功：有掉落物但 egg 没增加 → verify false', async () => {
    const st = baseState({ droppedItems: ['(1,64,1)@1.0m'] });
    const { ctx } = ctxWith(st, {
        pickup_nearby_items: () => ({ text: '已前往捡取 1 处附近掉落物。' }),
    });
    const result = await gathering2Skills.collect_eggs.run(ctx, { radius: 8 }, {});
    const verdict = gathering2Skills.collect_eggs.verify(baseState(), baseState(), { radius: 8 }, result);

    assert.equal(result.nothing, false);
    assert.equal(verdict.ok, false);
    assert.match(verdict.reason, /没增加/);
});

// ---------------------------------------------------------------------------
// harvest_honey
// ---------------------------------------------------------------------------

test('harvest_honey bottle：use_on_block 持玻璃瓶，verify 看蜂蜜瓶增量', async () => {
    const { ctx, calls } = ctxWith(baseState({ inventory: { glass_bottle: 1 } }), {
        scan_area: () => ({ text: '找到 1 处 beehive：(4, 66, 1)' }),
        use_on_block: () => ({ text: '已对 (4, 66, 1) 的 beehive 执行右键交互（手持 glass_bottle）。' }),
    });
    const before = baseState({ inventory: { glass_bottle: 1 } });

    const result = await gathering2Skills.harvest_honey.run(ctx, {}, {});
    const after = baseState({ inventory: { honey_bottle: 1 } });
    const verdict = gathering2Skills.harvest_honey.verify(before, after, {}, result);

    assert.deepEqual(calls.map(c => c.name), ['scan_area', 'use_on_block']);
    assert.deepEqual(calls[1].args, { x: 4, y: 66, z: 1, item_name: 'glass_bottle' });
    assert.equal(verdict.ok, true, verdict.reason);
    assert.match(verdict.reason, /honey_bottle \+1/);
});

test('harvest_honey shear：verify 看蜜脾增量；没有剪刀/玻璃瓶时拒绝', async () => {
    const { ctx } = ctxWith(baseState({ inventory: { shears: 1 } }), {
        scan_area: () => ({ text: '找到 1 处 bee_nest：(8, 64, 3)' }),
        use_on_block: () => ({ text: '已对 (8, 64, 3) 的 bee_nest 执行右键交互（手持 shears）。' }),
    });
    const before = baseState({ inventory: { shears: 1 } });
    const result = await gathering2Skills.harvest_honey.run(ctx, { mode: 'shear' }, {});
    const after = baseState({ inventory: { shears: 1, honeycomb: 1 } });
    const verdict = gathering2Skills.harvest_honey.verify(before, after, { mode: 'shear' }, result);

    assert.equal(verdict.ok, true, verdict.reason);
    assert.match(verdict.reason, /honeycomb \+1/);
    assert.match(gathering2Skills.harvest_honey.precheck({ mode: 'bottle' }, baseState()), /玻璃瓶/);
    assert.match(gathering2Skills.harvest_honey.precheck({ mode: 'shear' }, baseState()), /剪刀/);
});

test('harvest_honey 被激怒的蜜蜂 → precheck 劝离', () => {
    const st = baseState({
        inventory: { glass_bottle: 1 },
        nearbyEntities: [{ name: 'bee', type: 'hostile', dist: 4 }],
    });
    assert.match(gathering2Skills.harvest_honey.precheck({ mode: 'bottle' }, st), /蜜蜂/);
});

test('harvest_honey 假成功：文本成功但物品没增加 → verify false', () => {
    const verdict = gathering2Skills.harvest_honey.verify(
        baseState(), baseState(), { mode: 'bottle' },
        { found: true, mode: 'bottle', text: '已对 (4, 66, 1) 的 beehive 执行右键交互。' },
    );
    assert.equal(verdict.ok, false);
    assert.match(verdict.reason, /没增加/);
});

// ---------------------------------------------------------------------------
// 普通方块采集：雪/黏土/沙子/砂砾/甘蔗/仙人掌/竹子/海带
// ---------------------------------------------------------------------------

test('gather_snow 正常：雪层优先；verify 看雪球增量', async () => {
    const { ctx, calls } = ctxWith(baseState(), {
        scan_area: (args) => (args.block_name === 'snow'
            ? { text: '找到 2 处 snow：(1, 65, 1), (2, 65, 1)' }
            : { text: '半径 16 格内未找到 snow_block。' }),
        collect_blocks: () => ({ text: '已采集 4 个 snow' }),
        pickup_nearby_items: () => ({ text: '捡起 4 个 snowball' }),
    });
    const args = { count: 4 };
    const before = baseState();

    const result = await gathering2Skills.gather_snow.run(ctx, args, {});
    const after = baseState({ inventory: { snowball: 4 } });
    const verdict = gathering2Skills.gather_snow.verify(before, after, args, result);

    assert.equal(calls[0].args.block_name, 'snow');
    assert.equal(calls[1].args.block_name, 'snow');
    assert.equal(verdict.ok, true, verdict.reason);
    assert.match(verdict.reason, /雪球\+?|雪球\/雪块/);

    const fake = gathering2Skills.gather_snow.verify(before, before, args, result);
    assert.equal(fake.ok, false);
});

test('gather_snow 没有雪层时回退雪块', async () => {
    const { ctx, calls } = ctxWith(baseState(), {
        scan_area: (args) => (args.block_name === 'snow'
            ? { text: '半径 16 格内未找到 snow。' }
            : { text: '找到 1 处 snow_block：(3, 64, 3)' }),
        collect_blocks: () => ({ text: '已采集 1 个 snow_block' }),
        pickup_nearby_items: () => ({ text: '捡起 1 个 snow_block' }),
    });
    const args = { count: 1 };
    const result = await gathering2Skills.gather_snow.run(ctx, args, {});
    const verdict = gathering2Skills.gather_snow.verify(
        baseState(), baseState({ inventory: { snow_block: 1 } }), args, result,
    );

    assert.deepEqual(calls[0].args.block_name, 'snow');
    assert.deepEqual(calls[1].args.block_name, 'snow_block');
    assert.equal(calls[2].args.block_name, 'snow_block');
    assert.equal(verdict.ok, true, verdict.reason);
});

function assertSimpleGather({ skill, block, item, count = 3 }) {
    return async () => {
        const { ctx, calls } = ctxWith(baseState(), {
            scan_area: () => ({ text: `找到 3 处 ${block}：(1, 64, 1), (2, 64, 1), (3, 64, 1)` }),
            collect_blocks: () => ({ text: `已采集 ${count} 个 ${block}` }),
            pickup_nearby_items: () => ({ text: `捡起 ${count} 个 ${item}` }),
        });
        const args = { count };
        const before = baseState();
        const result = await gathering2Skills[skill].run(ctx, args, {});
        const after = baseState({ inventory: { [item]: count } });
        const verdict = gathering2Skills[skill].verify(before, after, args, result);

        assert.equal(calls[0].args.block_name, block);
        assert.equal(calls[1].args.block_name, block);
        assert.equal(verdict.ok, true, verdict.reason);
        assert.match(verdict.reason, new RegExp(`${item} \\+${count}`));

        const fake = gathering2Skills[skill].verify(before, before, args, result);
        assert.equal(fake.ok, false, `${skill} 假成功必须被拒绝`);
        assert.match(fake.reason, /没增加/);
    };
}

test('gather_clay 正常 + 假成功拒绝', assertSimpleGather({
    skill: 'gather_clay', block: 'clay', item: 'clay_ball', count: 4,
}));

test('gather_sand 正常 + 假成功拒绝', assertSimpleGather({
    skill: 'gather_sand', block: 'sand', item: 'sand', count: 5,
}));

test('gather_gravel 正常 + 假成功拒绝（燧石也算）', async () => {
    const { ctx } = ctxWith(baseState(), {
        scan_area: () => ({ text: '找到 2 处 gravel：(1, 63, 1), (2, 63, 1)' }),
        collect_blocks: () => ({ text: '已采集 2 个 gravel' }),
        pickup_nearby_items: () => ({ text: '捡起 1 个 gravel、1 个 flint' }),
    });
    const args = { count: 2 };
    const before = baseState();
    const result = await gathering2Skills.gather_gravel.run(ctx, args, {});
    const after = baseState({ inventory: { gravel: 1, flint: 1 } });
    const verdict = gathering2Skills.gather_gravel.verify(before, after, args, result);

    assert.equal(verdict.ok, true, verdict.reason);
    assert.match(verdict.reason, /砂砾\/燧石 \+2/);
    assert.equal(gathering2Skills.gather_gravel.verify(before, before, args, result).ok, false);
});

test('gather_sugar_cane 正常 + 假成功拒绝', assertSimpleGather({
    skill: 'gather_sugar_cane', block: 'sugar_cane', item: 'sugar_cane', count: 3,
}));

test('gather_cactus 正常 + 假成功拒绝', assertSimpleGather({
    skill: 'gather_cactus', block: 'cactus', item: 'cactus', count: 2,
}));

test('gather_bamboo 正常 + 假成功拒绝', assertSimpleGather({
    skill: 'gather_bamboo', block: 'bamboo', item: 'bamboo', count: 4,
}));

test('gather_kelp 正常 + 假成功拒绝', assertSimpleGather({
    skill: 'gather_kelp', block: 'kelp', item: 'kelp', count: 6,
}));

test('gather_* 找不到方块：verify 拒绝并保持 found:false', async () => {
    const { ctx, calls } = ctxWith(baseState(), {
        scan_area: () => ({ text: '半径 16 格内未找到 clay。' }),
    });
    const result = await gathering2Skills.gather_clay.run(ctx, { count: 2 }, {});
    const verdict = gathering2Skills.gather_clay.verify(baseState(), baseState(), { count: 2 }, result);

    assert.equal(result.found, false);
    assert.deepEqual(calls.map(c => c.name), ['scan_area']);
    assert.equal(verdict.ok, false);
});

// ---------------------------------------------------------------------------
// gather_nether
// ---------------------------------------------------------------------------

const NETHER_CASES = [
    { resource: 'nether_quartz', block: 'nether_quartz_ore', item: 'nether_quartz' },
    { resource: 'glowstone', block: 'glowstone', item: 'glowstone_dust' },
    { resource: 'ancient_debris', block: 'ancient_debris', item: 'ancient_debris' },
];

for (const c of NETHER_CASES) {
    test(`gather_nether ${c.resource}：scan → collect，verify 看 ${c.item} 增量`, async () => {
        const { ctx, calls } = ctxWith(baseState(), {
            scan_area: () => ({ text: `找到 1 处 ${c.block}：(10, 40, -5)` }),
            collect_blocks: () => ({ text: `已采集 2 个 ${c.block}` }),
            pickup_nearby_items: () => ({ text: `捡起 2 个 ${c.item}` }),
        });
        const args = { resource: c.resource, count: 2 };
        const before = baseState();
        const result = await gathering2Skills.gather_nether.run(ctx, args, {});
        const after = baseState({ inventory: { [c.item]: 2 } });
        const verdict = gathering2Skills.gather_nether.verify(before, after, args, result);

        assert.equal(calls[0].args.block_name, c.block);
        assert.equal(calls[1].args.block_name, c.block);
        assert.equal(verdict.ok, true, verdict.reason);
        assert.match(verdict.reason, new RegExp(c.item));

        const fake = gathering2Skills.gather_nether.verify(before, before, args, result);
        assert.equal(fake.ok, false, `${c.resource} 假成功必须被拒绝`);
    });
}

test('gather_nether 不支持资源：precheck 与 schema 都拒绝', () => {
    assert.match(
        gathering2Skills.gather_nether.precheck({ resource: 'ruby', count: 1 }, baseState()),
        /不支持/,
    );
    const errors = validateSchema(gathering2Skills.gather_nether.schema, { resource: 'ruby', count: 1 });
    assert.ok(errors.some(e => /enum|one of/.test(e)));
});

// ---------------------------------------------------------------------------
// schema
// ---------------------------------------------------------------------------

test('schema：树种/数量/钓鱼条数/取蜜模式/觅食物品都有限制', () => {
    assert.deepEqual(validateSchema(gathering2Skills.chop_tree.schema, { tree_type: 'oak', count: 4 }), []);
    assert.ok(validateSchema(gathering2Skills.chop_tree.schema, { tree_type: 'cherry', count: 4 }).length > 0);
    assert.ok(validateSchema(gathering2Skills.chop_tree.schema, { tree_type: 'oak', count: 0 }).length > 0);
    assert.ok(validateSchema(gathering2Skills.chop_tree.schema, { tree_type: 'oak', count: 17 }).length > 0);

    assert.deepEqual(validateSchema(gathering2Skills.fish.schema, { count: 5, radius: 32 }), []);
    assert.ok(validateSchema(gathering2Skills.fish.schema, { count: 6 }).length > 0);
    assert.ok(validateSchema(gathering2Skills.fish.schema, { radius: 33 }).length > 0);

    assert.deepEqual(validateSchema(gathering2Skills.harvest_honey.schema, { mode: 'shear' }), []);
    assert.ok(validateSchema(gathering2Skills.harvest_honey.schema, { mode: 'drink' }).length > 0);

    assert.deepEqual(validateSchema(gathering2Skills.forage.schema, { item: 'glow_berries', count: 2 }), []);
    assert.ok(validateSchema(gathering2Skills.forage.schema, { item: 'apple' }).length > 0);

    assert.deepEqual(validateSchema(gathering2Skills.collect_eggs.schema, { radius: 16 }), []);
    assert.ok(validateSchema(gathering2Skills.collect_eggs.schema, { radius: 17 }).length > 0);
});

test('技能数量：gathering2 导出 16 个技能且 id 与 key 一致', () => {
    const entries = Object.entries(gathering2Skills);
    assert.equal(entries.length, 16);
    for (const [key, skill] of entries) assert.equal(skill.id, key);
});
