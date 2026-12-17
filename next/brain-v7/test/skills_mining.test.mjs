import test from 'node:test';
import assert from 'node:assert/strict';

import { miningSkills, bestPickaxe, ORE_BLOCKS } from '../skills/mining.mjs';
import { validateSchema } from '../skills/_core.mjs';

function baseState(over = {}) {
    return {
        position: { x: 0, y: 64, z: 0 },
        health: 20,
        food: 20,
        freeSlots: 10,
        inventory: { iron_pickaxe: 1 },
        heldItem: 'iron_pickaxe',
        env: { inWater: false, oxygen: 20, time: 'day' },
        nearbyEntities: [],
        knownChestsSummary: [],
        ...over,
    };
}

/** fake ctx.bus.run：记录调用；handler 可以是函数或返回序列数组。 */
function fakeCtx(handlers = {}) {
    const calls = [];
    const ctx = {
        body: { getState: async () => baseState() },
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

test('collect 正常：文本 + 背包 oak_log 0→3 才 ok，并调用 pickup', async () => {
    const { ctx, calls } = fakeCtx({
        collect_blocks: () => ({ text: '已采集 3 个 oak_log' }),
        pickup_nearby_items: () => ({ text: '捡起 3 个 oak_log' }),
    });
    const args = { block_name: 'oak_log', count: 3 };
    const before = baseState({ inventory: { iron_pickaxe: 1 } });

    assert.equal(miningSkills.collect.precheck(args, before), null);
    const result = await miningSkills.collect.run(ctx, args, {});
    const after = baseState({ inventory: { iron_pickaxe: 1, oak_log: 3 } });
    const verdict = miningSkills.collect.verify(before, after, args, result);

    assert.equal(verdict.ok, true);
    assert.match(verdict.reason, /oak_log/);
    assert.deepEqual(calls.map(c => c.name), ['collect_blocks', 'pickup_nearby_items']);
    assert.deepEqual(calls[0].args, { block_name: 'oak_log', count: 3 });
    assert.equal(calls[1].args.radius, 6);
});

test('collect 假成功：文本说已采集但背包没变 → verify false', async () => {
    const { ctx } = fakeCtx({
        collect_blocks: () => ({ text: '已采集 2 个 oak_log' }),
        pickup_nearby_items: () => ({ text: '附近没有掉落物' }),
    });
    const args = { block_name: 'oak_log', count: 2 };
    const before = baseState({ inventory: { iron_pickaxe: 1 } });
    const result = await miningSkills.collect.run(ctx, args, {});
    const verdict = miningSkills.collect.verify(before, before, args, result);

    assert.equal(verdict.ok, false);
    assert.match(verdict.reason, /没增加/);
});

test('collect 部分完成：只收到 1/3 仍 ok，但 reason 写明部分完成', async () => {
    const { ctx } = fakeCtx({
        collect_blocks: () => ({ text: '已采集 1 个 oak_log' }),
        pickup_nearby_items: () => ({ text: '捡起 1 个 oak_log' }),
    });
    const args = { block_name: 'oak_log', count: 3 };
    const before = baseState({ inventory: { iron_pickaxe: 1 } });
    const result = await miningSkills.collect.run(ctx, args, {});
    const after = baseState({ inventory: { iron_pickaxe: 1, oak_log: 1 } });
    const verdict = miningSkills.collect.verify(before, after, args, result);

    assert.equal(verdict.ok, true);
    assert.match(verdict.reason, /部分完成 1\/3/);
});

test('collect 背包没有空位 → precheck 拒绝', () => {
    const args = { block_name: 'oak_log', count: 3 };
    const reason = miningSkills.collect.precheck(args, baseState({ freeSlots: 1 }));
    assert.ok(reason);
    assert.match(reason, /空位/);
    assert.equal(miningSkills.collect.precheck(args, baseState({ freeSlots: 2 })), null);
});

test('collect 铁矿石用木镐 → precheck 拒绝（木镐挖不到掉落）', () => {
    const args = { block_name: 'iron_ore', count: 2 };
    const wooden = miningSkills.collect.precheck(args, baseState({ inventory: { wooden_pickaxe: 1 } }));
    assert.ok(wooden);
    assert.match(wooden, /石镐/);

    assert.equal(miningSkills.collect.precheck(args, baseState({ inventory: { stone_pickaxe: 1 } })), null);
    assert.equal(miningSkills.collect.precheck(args, baseState({ inventory: { iron_pickaxe: 1 } })), null);
});

test('mine 找不到目标：直接返回，不调用 collect_blocks', async () => {
    const { ctx, calls } = fakeCtx({
        scan_area: () => ({ text: '附近 16 格没有 iron_ore' }),
    });
    const result = await miningSkills.mine.run(ctx, { block_name: 'iron_ore', count: 3 }, {});

    assert.equal(result.found, false);
    assert.match(result.text, /附近 16 格没有 iron_ore/);
    assert.deepEqual(calls.map(c => c.name), ['scan_area']);
    assert.equal(calls[0].args.block_name, 'iron_ore');
    assert.equal(calls[0].args.radius, 16);
});

test('mine 正常：scan → collect → pickup，verify 看 raw_iron 增量', async () => {
    const { ctx, calls } = fakeCtx({
        scan_area: () => ({ text: '扫描到 2 个 iron_ore：iron_ore(12, 45, -3)，iron_ore(14, 44, -5)' }),
        collect_blocks: () => ({ text: '已采集 2 个 iron_ore' }),
        pickup_nearby_items: () => ({ text: '捡起 2 个 raw_iron' }),
    });
    const args = { block_name: 'iron_ore', count: 2 };
    const before = baseState({ inventory: { iron_pickaxe: 1, raw_iron: 0 } });

    const result = await miningSkills.mine.run(ctx, args, {});
    const after = baseState({ inventory: { iron_pickaxe: 1, raw_iron: 2 } });
    const verdict = miningSkills.mine.verify(before, after, args, result);

    assert.deepEqual(calls.map(c => c.name), ['scan_area', 'collect_blocks', 'pickup_nearby_items']);
    assert.equal(calls[1].args.block_name, 'iron_ore');
    assert.equal(calls[1].args.count, 2);
    assert.equal(verdict.ok, true);
    assert.match(verdict.reason, /raw_iron \+2/);
});

test('mine 假成功：文本已采集但 raw_iron 没增加 → verify false', async () => {
    const { ctx } = fakeCtx({
        scan_area: () => ({ text: '扫描到 iron_ore(12, 45, -3)' }),
        collect_blocks: () => ({ text: '已采集 2 个 iron_ore' }),
        pickup_nearby_items: () => ({ text: '附近没有掉落物' }),
    });
    const args = { block_name: 'iron_ore', count: 2 };
    const before = baseState({ inventory: { iron_pickaxe: 1 } });
    const result = await miningSkills.mine.run(ctx, args, {});
    const verdict = miningSkills.mine.verify(before, before, args, result);

    assert.equal(verdict.ok, false);
    assert.match(verdict.reason, /没增加/);
});

test('mine precheck：空位/敌对低血/水中/氧气/镐等级', () => {
    const args = { block_name: 'iron_ore', count: 2 };

    assert.match(miningSkills.mine.precheck(args, baseState({ freeSlots: 2 })), /空位/);
    assert.match(
        miningSkills.mine.precheck(args, baseState({ health: 12, nearbyEntities: [{ name: 'zombie', type: 'hostile', dist: 5 }] })),
        /zombie/,
    );
    assert.match(miningSkills.mine.precheck(args, baseState({ env: { inWater: true, oxygen: 20 } })), /水中/);
    assert.match(miningSkills.mine.precheck(args, baseState({ env: { inWater: false, oxygen: 8 } })), /氧气/);
    assert.match(miningSkills.mine.precheck(args, baseState({ inventory: { wooden_pickaxe: 1 } })), /石镐/);
    assert.equal(miningSkills.mine.precheck(args, baseState({ inventory: { stone_pickaxe: 1 } })), null);

    // 黑曜石/远古残骸要钻石镐。
    assert.match(
        miningSkills.mine.precheck({ block_name: 'obsidian', count: 1 }, baseState({ inventory: { iron_pickaxe: 1 } })),
        /钻石镐/,
    );
    assert.equal(
        miningSkills.mine.precheck({ block_name: 'obsidian', count: 1 }, baseState({ inventory: { diamond_pickaxe: 1 } })),
        null,
    );
});

test('mine 挖到 y<=0：reason 提示深板岩区', async () => {
    const { ctx } = fakeCtx({
        scan_area: () => ({ text: '扫描到 diamond_ore(-20, -12, 40)' }),
        collect_blocks: () => ({ text: '已采集 1 个 diamond_ore' }),
        pickup_nearby_items: () => ({ text: '捡起 1 个 diamond' }),
    });
    const args = { block_name: 'diamond_ore', count: 1 };
    const before = baseState({ inventory: { iron_pickaxe: 1 } });
    const result = await miningSkills.mine.run(ctx, args, {});
    const after = baseState({ position: { x: -20, y: -12, z: 40 }, inventory: { iron_pickaxe: 1, diamond: 1 } });
    const verdict = miningSkills.mine.verify(before, after, args, result);

    assert.equal(verdict.ok, true);
    assert.match(verdict.reason, /深板岩区/);
});

test('ore 映射与非法 ore 的 schema 校验', () => {
    assert.deepEqual(validateSchema(miningSkills.ore.schema, { ore: 'diamond', count: 4 }), []);
    const bad = validateSchema(miningSkills.ore.schema, { ore: 'ruby', count: 4 });
    assert.ok(bad.some(e => /one of|enum/.test(e)));
    assert.ok(validateSchema(miningSkills.ore.schema, { ore: 'diamond', count: 99 }).length > 0);

    assert.deepEqual(ORE_BLOCKS.iron, ['iron_ore', 'deepslate_iron_ore']);
    assert.deepEqual(ORE_BLOCKS.ancient_debris, ['ancient_debris']);
    assert.deepEqual(ORE_BLOCKS.quartz, ['nether_quartz_ore']);

    assert.match(
        miningSkills.ore.precheck({ ore: 'ancient_debris', count: 1 }, baseState({ inventory: { iron_pickaxe: 1 } })),
        /钻石镐/,
    );
    assert.equal(
        miningSkills.ore.precheck({ ore: 'iron', count: 2 }, baseState({ inventory: { stone_pickaxe: 1 } })),
        null,
    );
});

test('ore 找不到主世界矿：继续扫深板岩变体，都没有则不 collect', async () => {
    const { ctx, calls } = fakeCtx({
        scan_area: (args) => ({ text: `附近 16 格没有 ${args.block_name}` }),
    });
    const result = await miningSkills.ore.run(ctx, { ore: 'iron', count: 2 }, {});

    assert.equal(result.found, false);
    assert.deepEqual(calls.map(c => c.args.block_name), ['iron_ore', 'deepslate_iron_ore']);
    assert.ok(!calls.some(c => c.name === 'collect_blocks'));
});

test('ore 正常：扫到深板岩铁矿后用对应方块采集，verify 认 raw_iron', async () => {
    const { ctx, calls } = fakeCtx({
        scan_area: (args) => (args.block_name === 'deepslate_iron_ore'
            ? { text: '扫描到 1 个 deepslate_iron_ore：deepslate_iron_ore(3, -5, 8)' }
            : { text: '附近 16 格没有 iron_ore' }),
        collect_blocks: () => ({ text: '已采集 1 个 deepslate_iron_ore' }),
        pickup_nearby_items: () => ({ text: '捡起 1 个 raw_iron' }),
    });
    const args = { ore: 'iron', count: 1 };
    const before = baseState({ inventory: { iron_pickaxe: 1 } });

    const result = await miningSkills.ore.run(ctx, args, {});
    const after = baseState({ inventory: { iron_pickaxe: 1, raw_iron: 1 } });
    const verdict = miningSkills.ore.verify(before, after, args, result);

    assert.equal(calls.find(c => c.name === 'collect_blocks').args.block_name, 'deepslate_iron_ore');
    assert.equal(verdict.ok, true);
    assert.match(verdict.reason, /raw_iron/);
});

test('dig verify：空气/失败词判失败，正常成功', async () => {
    const args = { x: 1, y: 64, z: 2 };
    const ok = miningSkills.dig.verify(baseState(), baseState(), args, '已挖掉 (1,64,2) 的 stone');
    assert.equal(ok.ok, true);

    const air = miningSkills.dig.verify(baseState(), baseState(), args, '目标位置是空气，无需挖');
    assert.equal(air.ok, false);
    assert.match(air.reason, /不是可挖方块/);

    const failed = miningSkills.dig.verify(baseState(), baseState(), args, '挖掘失败：不可达');
    assert.equal(failed.ok, false);

    const empty = miningSkills.dig.verify(baseState(), baseState(), args, '');
    assert.equal(empty.ok, false);
});

test('bestPickaxe：金镐排在石镐前，tier 优先', () => {
    assert.deepEqual(bestPickaxe(baseState({ inventory: { stone_pickaxe: 1, golden_pickaxe: 1 } })), { name: 'golden_pickaxe', tier: 2 });
    assert.deepEqual(bestPickaxe(baseState({ inventory: { iron_pickaxe: 1, diamond_pickaxe: 1 } })), { name: 'diamond_pickaxe', tier: 4 });
    assert.equal(bestPickaxe(baseState({ inventory: {} })), null);
});
