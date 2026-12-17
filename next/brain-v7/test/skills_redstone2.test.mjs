// 红石/装饰技能测试：正常路径、前置条件拒绝、verify 拒绝假成功，
// 以及体层做不到的事情（朝向、GUI 装填、悬空）必须如实写进 reason。

import test from 'node:test';
import assert from 'node:assert/strict';
import { redstone2Skills } from '../skills/redstone2.mjs';
import { validateSchema } from '../skills/_core.mjs';

const state = (over = {}) => ({
    position: { x: 0, y: 64, z: 0 },
    health: 20, food: 20, freeSlots: 10,
    inventory: {}, heldItem: 'air',
    env: { inWater: false, oxygen: 20 },
    nearbyEntities: [],
    ...over,
});

/**
 * 假体层：place_block 真的扣物品，use_on_block 返回体层同款右键文本。
 * run 回调返回非 undefined 时覆盖默认行为（用于模拟悬空等失败）。
 */
function makeCtx({ inventory = {}, run } = {}) {
    const calls = [];
    const inv = { ...inventory };
    const ctx = {
        bus: {
            async run(name, args) {
                calls.push({ name, args: { ...args } });
                if (typeof run === 'function') {
                    const out = await run(name, args, { calls, inv });
                    if (out !== undefined) return out;
                }
                if (name === 'place_block') {
                    const have = Number(inv[args.block_name] || 0);
                    if (have <= 0) return { text: `纯生存校验失败：背包里没有 ${args.block_name}。` };
                    inv[args.block_name] = have - 1;
                    return { text: `已在 (${args.x}, ${args.y}, ${args.z}) 手动放置 1 个 ${args.block_name}（消耗背包物品）。` };
                }
                if (name === 'use_on_block') {
                    return { text: `已对 (${args.x}, ${args.y}, ${args.z}) 的方块执行右键交互。` };
                }
                if (name === 'use_plugin' && args.plugin_name === 'vehicle') {
                    const kind = args.params?.kind;
                    const have = Number(inv[kind] || 0);
                    if (have <= 0) return { text: `插件 vehicle 执行失败：背包里没有 ${kind}` };
                    inv[kind] = have - 1;
                    return { text: `vehicle 已在 (${args.params.x}, ${args.params.y}, ${args.params.z}) 放置 ${kind}。` };
                }
                return { text: 'ok' };
            },
        },
        body: { async getState() { return state({ inventory: { ...inv } }); } },
        log() {},
    };
    return { ctx, calls, inv };
}

test('button 放置后右键按下，verify 看背包减少', async () => {
    const { ctx, calls } = makeCtx({ inventory: { stone_button: 2 } });
    const out = await redstone2Skills.button.run(ctx, { x: 1, y: 64, z: 1 }, {});
    assert.deepEqual(calls.map(c => c.name), ['place_block', 'use_on_block']);
    assert.equal(calls[0].args.block_name, 'stone_button');
    assert.equal(out.pressed, true);
    const verdict = redstone2Skills.button.verify(
        state({ inventory: { stone_button: 2 } }),
        state({ inventory: { stone_button: 1 } }),
        { x: 1, y: 64, z: 1 }, out);
    assert.equal(verdict.ok, true, JSON.stringify(verdict));
});

test('button 没有按钮时 precheck 拒绝', () => {
    const reason = redstone2Skills.button.precheck({ x: 1, y: 64, z: 1 }, state());
    assert.match(String(reason), /没有 stone_button/);
});

test('button 允许文本按下作为验收，但纯文本假成功被拒绝', () => {
    const pressed = redstone2Skills.button.verify(state(), state(),
        { x: 1, y: 64, z: 1 }, { text: '已对 (1, 64, 1) 的 stone_button 执行右键交互。' });
    assert.equal(pressed.ok, true, JSON.stringify(pressed));
    const fake = redstone2Skills.button.verify(state(), state(),
        { x: 1, y: 64, z: 1 }, { text: '已放置' });
    assert.equal(fake.ok, false, JSON.stringify(fake));
});

test('button 拒绝非 stone/oak 的 block_name', () => {
    const errs = validateSchema(redstone2Skills.button.schema,
        { x: 1, y: 64, z: 1, block_name: 'acacia_button' });
    assert.ok(errs.length > 0);
});

test('redstone_wire 沿 X 铺 4 格，redstone 背包 -4', async () => {
    const { ctx, calls } = makeCtx({ inventory: { redstone: 10 } });
    const out = await redstone2Skills.redstone_wire.run(ctx,
        { x: 5, y: 64, z: 5, count: 4, axis: 'x' }, {});
    assert.equal(calls.length, 4);
    assert.deepEqual(calls.map(c => c.args.x), [5, 6, 7, 8]);
    assert.deepEqual(calls.map(c => c.args.z), [5, 5, 5, 5]);
    assert.match(out.text, /4\/4 格红石粉/);
    const verdict = redstone2Skills.redstone_wire.verify(
        state({ inventory: { redstone: 10 } }),
        state({ inventory: { redstone: 6 } }),
        { x: 5, y: 64, z: 5, count: 4 }, out);
    assert.equal(verdict.ok, true, JSON.stringify(verdict));
    assert.match(verdict.reason, /-4/);
});

test('redstone_wire 红石粉不够时 precheck 拒绝', () => {
    const reason = redstone2Skills.redstone_wire.precheck(
        { x: 5, y: 64, z: 5, count: 6 }, state({ inventory: { redstone: 3 } }));
    assert.match(String(reason), /只有 3 个/);
});

test('repeater delay=4 时右键 3 次（默认 1 刻，点 delay-1 次）', async () => {
    const { ctx, calls } = makeCtx({ inventory: { repeater: 2 } });
    const out = await redstone2Skills.repeater.run(ctx,
        { x: 1, y: 64, z: 1, delay: 4, facing: 'east' }, {});
    const uses = calls.filter(c => c.name === 'use_on_block');
    assert.equal(uses.length, 3);
    assert.match(out.text, /点击 3 次对应 4 刻/);
    const verdict = redstone2Skills.repeater.verify(
        state({ inventory: { repeater: 2 } }),
        state({ inventory: { repeater: 1 } }),
        { x: 1, y: 64, z: 1, delay: 4 }, out);
    assert.equal(verdict.ok, true, JSON.stringify(verdict));
    assert.match(verdict.reason, /朝向由放置面决定/);
});

test('piston 悬空（体层返回失败文本）→ verify false', async () => {
    const { ctx, calls } = makeCtx({
        inventory: { piston: 1 },
        run(name) {
            if (name === 'place_block') {
                return { text: '目标位置 (1,64,1) 周围没有可依附的实体方块，无法放置。' };
            }
            return undefined;
        },
    });
    const out = await redstone2Skills.piston.run(ctx, { x: 1, y: 64, z: 1 }, {});
    assert.equal(calls.filter(c => c.name === 'use_on_block').length, 0);
    const verdict = redstone2Skills.piston.verify(
        state({ inventory: { piston: 1 } }),
        state({ inventory: { piston: 1 } }),
        { x: 1, y: 64, z: 1 }, out);
    assert.equal(verdict.ok, false, JSON.stringify(verdict));
    assert.match(verdict.reason, /悬空|依附/);
    assert.match(verdict.reason, /朝向由放置面决定/);
});

test('note_block tune=24 时右键 24 次并写出音高 F#5', async () => {
    const { ctx, calls } = makeCtx({ inventory: { note_block: 1 } });
    const out = await redstone2Skills.note_block.run(ctx,
        { x: 2, y: 64, z: 2, tune: 24 }, {});
    assert.equal(calls.filter(c => c.name === 'use_on_block').length, 24);
    assert.match(out.text, /音高 F#5/);
    assert.match(out.text, /右键 24 次/);
    const verdict = redstone2Skills.note_block.verify(
        state({ inventory: { note_block: 1 } }),
        state({ inventory: { note_block: 0 } }),
        { x: 2, y: 64, z: 2, tune: 24 }, out);
    assert.equal(verdict.ok, true, JSON.stringify(verdict));
    assert.match(verdict.reason, /F#5/);
});

test('rail 沿 +X 连续放 3 格并验收材料', async () => {
    const { ctx, calls } = makeCtx({ inventory: { rail: 5 } });
    const out = await redstone2Skills.rail.run(ctx,
        { x: 2, y: 64, z: 2, kind: 'rail', count: 3 }, {});
    const places = calls.filter(c => c.name === 'place_block');
    assert.equal(places.length, 3);
    assert.deepEqual(places.map(c => c.args.x), [2, 3, 4]);
    assert.deepEqual(places.map(c => c.args.z), [2, 2, 2]);
    assert.match(out.text, /3\/3 格 rail/);
    const verdict = redstone2Skills.rail.verify(
        state({ inventory: { rail: 5 } }),
        state({ inventory: { rail: 2 } }),
        { x: 2, y: 64, z: 2, kind: 'rail', count: 3 }, out);
    assert.equal(verdict.ok, true, JSON.stringify(verdict));
    assert.match(verdict.reason, /-3/);
});

test('beacon 放好但效果需玩家，verify 通过且 reason 含「需玩家」', async () => {
    const { ctx, calls } = makeCtx({ inventory: { beacon: 1 } });
    const out = await redstone2Skills.beacon.run(ctx,
        { x: 0, y: 64, z: 0, effect: 'speed' }, {});
    assert.equal(calls.length, 1, '信标不调用 use_on_block 假装开 GUI');
    assert.match(out.text, /需玩家/);
    const verdict = redstone2Skills.beacon.verify(
        state({ inventory: { beacon: 1 } }),
        state({ inventory: { beacon: 0 } }),
        { x: 0, y: 64, z: 0, effect: 'speed' }, out);
    assert.equal(verdict.ok, true, JSON.stringify(verdict));
    assert.match(verdict.reason, /需玩家/);
    assert.match(verdict.reason, /speed/);
});

test('dispenser 装填参数被 schema 拒绝，precheck 也写明装填需玩家', () => {
    const errs = validateSchema(redstone2Skills.dispenser_place.schema,
        { x: 0, y: 64, z: 0, load_item: 'arrow' });
    assert.ok(errs.length > 0, 'schema 不允许装填参数');
    const reason = redstone2Skills.dispenser_place.precheck(
        { x: 0, y: 64, z: 0, load_item: 'arrow' }, state({ inventory: { dispenser: 1 } }));
    assert.match(String(reason), /装填需玩家/);
});

test('dispenser 只放置，不假装装填', async () => {
    const { ctx, calls } = makeCtx({ inventory: { dispenser: 1 } });
    const out = await redstone2Skills.dispenser_place.run(ctx, { x: 0, y: 64, z: 0 }, {});
    assert.equal(calls.length, 1);
    assert.equal(calls[0].args.block_name, 'dispenser');
    assert.match(out.text, /装填需玩家/);
    const verdict = redstone2Skills.dispenser_place.verify(
        state({ inventory: { dispenser: 1 } }),
        state({ inventory: { dispenser: 0 } }),
        { x: 0, y: 64, z: 0 }, out);
    assert.equal(verdict.ok, true, JSON.stringify(verdict));
    assert.match(verdict.reason, /装填需玩家/);
});

test('lever on:false 只放置不点击，verify 看材料减少', async () => {
    const { ctx, calls } = makeCtx({ inventory: { lever: 2 } });
    const out = await redstone2Skills.lever.run(ctx,
        { x: 1, y: 64, z: 1, on: false }, {});
    assert.equal(calls.length, 1);
    assert.equal(out.skipped, true);
    const verdict = redstone2Skills.lever.verify(
        state({ inventory: { lever: 2 } }),
        state({ inventory: { lever: 1 } }),
        { x: 1, y: 64, z: 1, on: false }, out);
    assert.equal(verdict.ok, true, JSON.stringify(verdict));
    assert.match(verdict.reason, /默认关闭/);
});

test('comparator subtract 模式右键 1 次，compare 不点击', async () => {
    const sub = makeCtx({ inventory: { comparator: 2 } });
    const subOut = await redstone2Skills.comparator.run(sub.ctx,
        { x: 0, y: 64, z: 0, mode: 'subtract' }, {});
    assert.equal(sub.calls.filter(c => c.name === 'use_on_block').length, 1);
    assert.match(subOut.text, /减法模式/);
    const cmp = makeCtx({ inventory: { comparator: 1 } });
    await redstone2Skills.comparator.run(cmp.ctx, { x: 0, y: 64, z: 0, mode: 'compare' }, {});
    assert.equal(cmp.calls.filter(c => c.name === 'use_on_block').length, 0);
});

test('observer 与 hopper 放置后 verify 材料减少，并提示朝向不确定', async () => {
    const obs = makeCtx({ inventory: { observer: 1 } });
    const obsOut = await redstone2Skills.observer.run(obs.ctx, { x: 0, y: 64, z: 0 }, {});
    assert.match(obsOut.text, /朝向/);
    assert.equal(redstone2Skills.observer.verify(
        state({ inventory: { observer: 1 } }),
        state({ inventory: { observer: 0 } }),
        { x: 0, y: 64, z: 0 }, obsOut).ok, true);

    const hop = makeCtx({ inventory: { hopper: 1 } });
    const hopOut = await redstone2Skills.hopper_place.run(hop.ctx, { x: 0, y: 64, z: 0 }, {});
    assert.match(hopOut.text, /朝向/);
    const hopVerdict = redstone2Skills.hopper_place.verify(
        state({ inventory: { hopper: 1 } }),
        state({ inventory: { hopper: 0 } }),
        { x: 0, y: 64, z: 0 }, hopOut);
    assert.equal(hopVerdict.ok, true, JSON.stringify(hopVerdict));
    assert.match(hopVerdict.reason, /朝向由放置面决定/);
});

test('redstone_clock 用 2 个中继器 + 2 格红石粉，verify 材料各 -2', async () => {
    const { ctx, calls } = makeCtx({ inventory: { repeater: 2, redstone: 2 } });
    const out = await redstone2Skills.redstone_clock.run(ctx,
        { x: 0, y: 64, z: 0, period: 3 }, {});
    assert.equal(calls.filter(c => c.name === 'place_block').length, 4);
    assert.equal(calls.filter(c => c.name === 'use_on_block').length, 1, 'period=3 时一只中继器点 1 次');
    assert.equal(out.placedCount, 4);
    const verdict = redstone2Skills.redstone_clock.verify(
        state({ inventory: { repeater: 2, redstone: 2 } }),
        state({ inventory: { repeater: 0, redstone: 0 } }),
        { x: 0, y: 64, z: 0, period: 3 }, out);
    assert.equal(verdict.ok, true, JSON.stringify(verdict));
    assert.match(verdict.reason, /未启动循环执行/);
});

test('redstone_clock 材料不够时 precheck 拒绝', () => {
    const reason = redstone2Skills.redstone_clock.precheck(
        { x: 0, y: 64, z: 0 }, state({ inventory: { repeater: 1, redstone: 4 } }));
    assert.match(String(reason), /需要 2 个中继器/);
});

test('redstone_clock verify 要求两种材料都减少，数量不足会写明', () => {
    const verdict = redstone2Skills.redstone_clock.verify(
        state({ inventory: { repeater: 3, redstone: 3 } }),
        state({ inventory: { repeater: 2, redstone: 2 } }),
        { x: 0, y: 64, z: 0 }, { clicksOk: true });
    assert.equal(verdict.ok, true, JSON.stringify(verdict));
    assert.match(verdict.reason, /数量不完整/);
    const fake = redstone2Skills.redstone_clock.verify(
        state({ inventory: { repeater: 3, redstone: 3 } }),
        state({ inventory: { repeater: 3, redstone: 3 } }),
        { x: 0, y: 64, z: 0 }, { text: '已放好时钟' });
    assert.equal(fake.ok, false, JSON.stringify(fake));
});

test('lamp 放灯 + 红石粉 + 拉杆并拉下，verify 三种材料都减少', async () => {
    const { ctx, calls } = makeCtx({ inventory: { redstone_lamp: 1, redstone: 1, lever: 1 } });
    const out = await redstone2Skills.lamp.run(ctx, { x: 0, y: 64, z: 0 }, {});
    assert.deepEqual(calls.map(c => c.args.block_name).filter(Boolean),
        ['redstone_lamp', 'redstone', 'lever']);
    assert.equal(calls.filter(c => c.name === 'use_on_block').length, 1);
    const verdict = redstone2Skills.lamp.verify(
        state({ inventory: { redstone_lamp: 1, redstone: 1, lever: 1 } }),
        state({ inventory: {} }),
        { x: 0, y: 64, z: 0 }, out);
    assert.equal(verdict.ok, true, JSON.stringify(verdict));
    assert.match(verdict.reason, /需玩家确认/);
});

test('item_frame 是实体，走 vehicle 插件 placeEntity 并 verify 物品减少', async () => {
    const { ctx, calls, inv } = makeCtx({ inventory: { item_frame: 1, diamond: 1 } });
    const out = await redstone2Skills.item_frame.run(ctx,
        { x: 1, y: 64, z: 1, item: 'diamond' }, {});
    assert.equal(calls.length, 1, '展示框不能走 place_block');
    assert.equal(calls[0].name, 'use_plugin');
    assert.equal(calls[0].args.plugin_name, 'vehicle');
    assert.deepEqual(calls[0].args.params,
        { kind: 'item_frame', action: 'place', x: 1, y: 64, z: 1, item: 'diamond' });
    assert.equal(inv.item_frame, 0);
    const verdict = redstone2Skills.item_frame.verify(
        state({ inventory: { item_frame: 1 } }),
        state({ inventory: { item_frame: 0 } }),
        { x: 1, y: 64, z: 1 }, out);
    assert.equal(verdict.ok, true, JSON.stringify(verdict));
    assert.match(verdict.reason, /placeEntity/);
});

test('armor_stand 走 vehicle 插件，不使用 place_block', async () => {
    const { ctx, calls } = makeCtx({ inventory: { armor_stand: 1 } });
    const out = await redstone2Skills.armor_stand.run(ctx, { x: 0, y: 64, z: 0 }, {});
    assert.deepEqual(calls.map(c => c.name), ['use_plugin']);
    assert.deepEqual(calls[0].args.params,
        { kind: 'armor_stand', action: 'place', x: 0, y: 64, z: 0 });
    const verdict = redstone2Skills.armor_stand.verify(
        state({ inventory: { armor_stand: 1 } }),
        state({ inventory: { armor_stand: 0 } }),
        { x: 0, y: 64, z: 0 }, out);
    assert.equal(verdict.ok, true, JSON.stringify(verdict));
});

test('item_frame 缺物品时 precheck 拒绝，插件假成功也过不了 verify', () => {
    assert.match(String(redstone2Skills.item_frame.precheck({ x: 0, y: 64, z: 0 }, state())),
        /没有 item_frame/);
    assert.match(String(redstone2Skills.item_frame.precheck(
        { x: 0, y: 64, z: 0, item: 'diamond' }, state({ inventory: { item_frame: 1 } }))),
    /没有要用的 diamond/);
    const fake = redstone2Skills.item_frame.verify(
        state({ inventory: { item_frame: 1 } }),
        state({ inventory: { item_frame: 1 } }),
        { x: 0, y: 64, z: 0 },
        { text: 'vehicle 已在 (0,64,0) 放置 item_frame。' });
    assert.equal(fake.ok, false, JSON.stringify(fake));
});

test('bell 放置并敲响，verify 需要背包减少和敲击文本', async () => {
    const { ctx, calls } = makeCtx({ inventory: { bell: 1 } });
    const out = await redstone2Skills.bell.run(ctx, { x: 0, y: 64, z: 0 }, {});
    assert.deepEqual(calls.map(c => c.name), ['place_block', 'use_on_block']);
    const verdict = redstone2Skills.bell.verify(
        state({ inventory: { bell: 1 } }),
        state({ inventory: { bell: 0 } }),
        { x: 0, y: 64, z: 0 }, out);
    assert.equal(verdict.ok, true, JSON.stringify(verdict));
    const noText = redstone2Skills.bell.verify(
        state({ inventory: { bell: 1 } }),
        state({ inventory: { bell: 0 } }),
        { x: 0, y: 64, z: 0 }, { text: '已在 (0,64,0) 手动放置 1 个 bell。' });
    assert.equal(noText.ok, false, JSON.stringify(noText));
});
