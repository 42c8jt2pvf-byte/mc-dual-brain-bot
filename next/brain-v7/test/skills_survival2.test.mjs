// survival2 技能族测试：灾害自救与环境应变。
//
// 用 fake body/bus 只验证 MC 规则和可证伪的 verify()；不依赖真实服务器。

import assert from 'node:assert/strict';
import test from 'node:test';
import { survival2Skills } from '../skills/survival2.mjs';

function makeState(over = {}) {
    return {
        connected: true,
        position: { x: 0, y: 64, z: 0 },
        health: 20,
        food: 20,
        inventory: {},
        freeSlots: 20,
        nearbyEntities: [],
        env: { inWater: false, oxygen: 20 },
        ...over,
    };
}

/** Fake ctx：getState 按顺序取快照（用完重复最后一张），bus.run 记录调用。 */
function makeCtx(states, reply = () => ({ text: 'ok' })) {
    let i = 0;
    const calls = [];
    const ctx = {
        calls,
        body: {
            async getState() {
                const idx = Math.min(i, states.length - 1);
                i++;
                return JSON.parse(JSON.stringify(states[idx]));
            },
        },
        bus: {
            async run(name, args, opts) {
                calls.push({ name, args, opts });
                return reply(name, args);
            },
        },
        log() {},
    };
    return ctx;
}

const busNames = (ctx) => ctx.calls.map(c => c.name);

// ------------------------------------------------------------ 着火 / 岩浆

test('extinguish_fire 有水桶：装备水桶并在脚下 use_on_block，验收看水桶变空桶', async () => {
    const before = makeState({ inventory: { water_bucket: 1 } });
    const after = makeState({ inventory: { bucket: 1 } });
    const ctx = makeCtx([before, after], (name) => ({
        text: name === 'equip_item'
            ? '已装备 water_bucket。'
            : '已对 (0, 64, 0) 的 grass_block 执行右键交互（手持 water_bucket）。',
    }));

    const out = await survival2Skills.extinguish_fire.run(ctx, {}, {});
    assert.deepEqual(busNames(ctx), ['equip_item', 'use_on_block'], JSON.stringify(busNames(ctx)));
    assert.equal(ctx.calls[0].args.item_name, 'water_bucket');
    assert.equal(ctx.calls[1].args.item_name, 'water_bucket');
    assert.equal(ctx.calls[1].args.y, 64, '先浇自己脚下');

    const verdict = survival2Skills.extinguish_fire.verify(before, after, {}, out);
    assert.equal(verdict.ok, true, JSON.stringify(verdict));
    assert.match(verdict.reason, /water_bucket 1->0/);
});

test('extinguish_fire 没水桶：不碰水桶，改 move_away 撤离，没位移不算成功', async () => {
    const before = makeState({ inventory: { dirt: 2 } });
    const after = makeState({ position: { x: 8, y: 64, z: 0 } });
    const ctx = makeCtx([before, after], () => ({ text: '已远离原位置，现位于 (8, 64, 0)。' }));

    const out = await survival2Skills.extinguish_fire.run(ctx, {}, {});
    assert.deepEqual(busNames(ctx), ['move_away'], JSON.stringify(busNames(ctx)));
    assert.match(out.text, /没有 water_bucket/);
    assert.match(out.text, /不要再挖矿/);

    const verdict = survival2Skills.extinguish_fire.verify(before, after, {}, out);
    assert.equal(verdict.ok, true, JSON.stringify(verdict));

    // 只有文字没有位移：不认。
    const fake = survival2Skills.extinguish_fire.verify(before, before, {}, out);
    assert.equal(fake.ok, false, JSON.stringify(fake));
});

test('escape_lava 先 move_away 再 go_to_land，位置变了且岩浆字段 false 才算成功', async () => {
    const before = makeState({ env: { inWater: false, oxygen: 20, lava: true } });
    const after = makeState({
        position: { x: 0, y: 64, z: 6 },
        env: { inWater: false, oxygen: 20, lava: false },
    });
    const ctx = makeCtx([before], (name) => ({
        text: name === 'move_away'
            ? '已远离原位置，现位于 (0, 64, 6)。'
            : '已朝陆地走到 (6, 64, 6)，已离开水面。',
    }));

    const out = await survival2Skills.escape_lava.run(ctx, {}, {});
    assert.deepEqual(busNames(ctx), ['move_away', 'go_to_land'], JSON.stringify(busNames(ctx)));
    assert.match(out.text, /不要用水桶浇岩浆/);

    const verdict = survival2Skills.escape_lava.verify(before, after, {}, out);
    assert.equal(verdict.ok, true, JSON.stringify(verdict));
});

test('escape_lava 位置变了但 env.lava 仍是 true → verify false', () => {
    const before = makeState({ env: { inWater: false, oxygen: 20, lava: true } });
    const after = makeState({
        position: { x: 0, y: 64, z: 8 },
        env: { inWater: false, oxygen: 20, lava: true },
    });
    const verdict = survival2Skills.escape_lava.verify(before, after, {}, { text: '已离开岩浆' });
    assert.equal(verdict.ok, false, JSON.stringify(verdict));
    assert.match(verdict.reason, /仍在岩浆/);
});

// ------------------------------------------------------------------ 溺水

test('avoid_drowning 调 go_to_surface，带「先脱装备/别挖」提示，氧气回升才认', async () => {
    const before = makeState({ env: { inWater: true, oxygen: 4 } });
    const after = makeState({ env: { inWater: true, oxygen: 18 } });
    const ctx = makeCtx([before, after], () => ({ text: '已上行至 (0, 70, 0)。' }));

    assert.equal(survival2Skills.avoid_drowning.precheck({}, before), null);
    const out = await survival2Skills.avoid_drowning.run(ctx, {}, {});
    assert.deepEqual(busNames(ctx), ['go_to_surface']);
    assert.match(out.text, /脱掉\/收起|脱掉|收起/);
    assert.match(out.text, /不要在水下挖/);

    const verdict = survival2Skills.avoid_drowning.verify(before, after, {}, out);
    assert.equal(verdict.ok, true, JSON.stringify(verdict));

    // 氧气没回升、还在水里 → 不认。
    const stuck = survival2Skills.avoid_drowning.verify(before, before, {}, out);
    assert.equal(stuck.ok, false, JSON.stringify(stuck));
});

// -------------------------------------------------------------- 摔落 / 回血

test('fall_safe 逐格 dig_block + go_to_position 下降，掉血 <4 且 y 下降才成功', async () => {
    const s0 = makeState({ position: { x: 0, y: 64, z: 0 } });
    const s1 = makeState({ position: { x: 0, y: 63, z: 0 } });
    const s2 = makeState({ position: { x: 0, y: 62, z: 0 } });
    const ctx = makeCtx([s0, s1, s2], (name) => ({
        text: name === 'dig_block' ? '已挖开草方块。' : '已到达 (0, 63, 0)。',
    }));

    const out = await survival2Skills.fall_safe.run(ctx, { depth: 2 }, {});
    assert.deepEqual(busNames(ctx),
        ['dig_block', 'go_to_position', 'dig_block', 'go_to_position'], JSON.stringify(busNames(ctx)));
    assert.equal(out.via, 'dig');

    const verdict = survival2Skills.fall_safe.verify(s0, s2, { depth: 2 }, out);
    assert.equal(verdict.ok, true, JSON.stringify(verdict));

    const hurt = survival2Skills.fall_safe.verify(s0,
        makeState({ position: { x: 0, y: 62, z: 0 }, health: 15 }), { depth: 2 }, out);
    assert.equal(hurt.ok, false, '掉血 5 不能算安全落地');
});

test('wait_regen 两次 getState 达标 → true，且不调用任何写工具', async () => {
    const ctx = makeCtx([makeState({ health: 6 }), makeState({ health: 12 })]);
    const out = await survival2Skills.wait_regen.run(ctx, { target_hp: 10, timeout_s: 5 }, {});

    assert.equal(out.reached, true, JSON.stringify(out));
    assert.equal(ctx.calls.length, 0, `只读等待不得调用写工具: ${busNames(ctx)}`);

    const verdict = survival2Skills.wait_regen.verify(
        makeState({ health: 6 }), makeState({ health: 12 }), { target_hp: 10 }, out);
    assert.equal(verdict.ok, true, JSON.stringify(verdict));
});

test('wait_regen 超时仍没到目标 → ok=false，reason 写明超时', async () => {
    const ctx = makeCtx([makeState({ health: 6 })]);
    const out = await survival2Skills.wait_regen.run(ctx, { target_hp: 20, timeout_s: 5 }, {});

    assert.equal(out.reached, false, JSON.stringify(out));
    assert.equal(ctx.calls.length, 0);

    const verdict = survival2Skills.wait_regen.verify(
        makeState({ health: 6 }), makeState({ health: 6 }), { target_hp: 20 }, out);
    assert.equal(verdict.ok, false, JSON.stringify(verdict));
    assert.match(verdict.reason, /未到目标|超时/);
});

// ------------------------------------------------------------- 牛奶 / 金苹果

test('drink_milk 没牛奶时 precheck 直接拒绝', () => {
    const reason = survival2Skills.drink_milk.precheck({}, makeState({ inventory: { bucket: 1 } }));
    assert.ok(reason, '没有牛奶必须拒绝');
    assert.match(reason, /milk_bucket|牛奶/);
    assert.equal(survival2Skills.drink_milk.precheck({}, makeState({ inventory: { milk_bucket: 1 } })), null);
});

test('drink_milk 调 eat_food(milk_bucket)，验收牛奶桶减少且负面效果消失', async () => {
    const before = makeState({ inventory: { milk_bucket: 1 }, effects: ['poison'] });
    const after = makeState({ inventory: {}, effects: [] });
    const ctx = makeCtx([before], () => ({
        text: '已吃下 milk_bucket（当前饱食度 20/20，血量 20/20）。',
    }));

    const out = await survival2Skills.drink_milk.run(ctx, {}, {});
    assert.deepEqual(busNames(ctx), ['eat_food']);
    assert.equal(ctx.calls[0].args.food_name, 'milk_bucket');

    const verdict = survival2Skills.drink_milk.verify(before, after, {}, out);
    assert.equal(verdict.ok, true, JSON.stringify(verdict));

    // 体层说成功但牛奶桶没减少：不认。
    const fake = survival2Skills.drink_milk.verify(before, before, {}, out);
    assert.equal(fake.ok, false, JSON.stringify(fake));
});

test('eat_golden_apple 没苹果 precheck 拒绝；吃了且回血/回饥饿 → true', async () => {
    assert.match(String(survival2Skills.eat_golden_apple.precheck({}, makeState())), /golden_apple/);

    const before = makeState({ health: 8, food: 14, inventory: { golden_apple: 1 } });
    const after = makeState({ health: 12, food: 16, inventory: {} });
    const ctx = makeCtx([before], () => ({
        text: '已吃下 golden_apple（当前饱食度 16/20，血量 12/20）。',
    }));

    const out = await survival2Skills.eat_golden_apple.run(ctx, {}, {});
    assert.deepEqual(busNames(ctx), ['eat_food']);
    assert.equal(ctx.calls[0].args.food_name, 'golden_apple');

    const verdict = survival2Skills.eat_golden_apple.verify(before, after, {}, out);
    assert.equal(verdict.ok, true, JSON.stringify(verdict));

    const fake = survival2Skills.eat_golden_apple.verify(before, before, {}, out);
    assert.equal(fake.ok, false, '金苹果没减少不能算吃下');
});

// --------------------------------------------------------- 重生点 / 回家

test('set_spawn 没床 precheck 拒绝；有床调 sleep_in_bed 并认「已躺」文本', async () => {
    assert.match(String(survival2Skills.set_spawn.precheck({}, makeState())), /没有床/);
    assert.equal(survival2Skills.set_spawn.precheck({}, makeState({ inventory: { white_bed: 1 } })), null);

    const bed = makeState({ inventory: { white_bed: 1 } });
    const ctx = makeCtx([bed], () => ({ text: '已躺床上睡觉。' }));
    const out = await survival2Skills.set_spawn.run(ctx, {}, {});

    assert.deepEqual(busNames(ctx), ['sleep_in_bed']);
    assert.equal(survival2Skills.set_spawn.verify(bed, bed, {}, out).ok, true);

    const fail = survival2Skills.set_spawn.verify(bed, bed, {}, { text: '附近 24 格内没找到床。' });
    assert.equal(fail.ok, false, JSON.stringify(fail));
});

test('return_home 自己分段 go_to_position，按真实距离验收', async () => {
    const start = makeState({ position: { x: 0, y: 64, z: 0 } });
    const end = makeState({ position: { x: 10, y: 64, z: 0 } });
    const ctx = makeCtx([start, end], () => ({ text: '已到达 (10, 64, 0)。' }));

    const out = await survival2Skills.return_home.run(ctx, { x: 10, y: 64, z: 0, range: 2 }, {});
    assert.ok(busNames(ctx).every(name => name === 'go_to_position'), JSON.stringify(busNames(ctx)));
    assert.equal(out.arrived, true, JSON.stringify(out));

    const args = { x: 10, y: 64, z: 0, range: 2 };
    assert.equal(survival2Skills.return_home.verify(start, end, args, out).ok, true);

    const far = makeState({ position: { x: 30, y: 64, z: 0 } });
    assert.equal(survival2Skills.return_home.verify(start, far, args, out).ok, false);
});

// ------------------------------------------------------- 天气 / 夜晚 / 袭击

test('weather_shelter 天气字段缺失时明确说明，并 dig_down 搭掩体', async () => {
    const before = makeState({ position: { x: 0, y: 64, z: 0 } });
    const after = makeState({ position: { x: 0, y: 61, z: 0 } });
    const ctx = makeCtx([before, after], (name) => ({
        text: name === 'get_terrain_map'
            ? '# 地形图 9x9 空地很多'
            : '已安全向下挖掘 3 格，现位于 (0, 61, 0)。',
    }));

    const out = await survival2Skills.weather_shelter.run(ctx, {}, {});
    assert.ok(busNames(ctx).includes('get_terrain_map'), JSON.stringify(busNames(ctx)));
    assert.ok(busNames(ctx).includes('dig_down'), JSON.stringify(busNames(ctx)));
    assert.match(out.text, /未回读天气字段/);

    const verdict = survival2Skills.weather_shelter.verify(before, after, {}, out);
    assert.equal(verdict.ok, true, JSON.stringify(verdict));

    // 天气明确是晴：precheck 拒绝，别浪费方块。
    const clear = makeState({ env: { inWater: false, oxygen: 20, isRaining: false } });
    assert.match(String(survival2Skills.weather_shelter.precheck({}, clear)), /晴|不需要/);
});

test('night_shelter 睡觉失败后改 dig_down 钻进地下', async () => {
    const night = makeState({ isDay: false, timeOfDay: 14000, position: { x: 0, y: 64, z: 0 } });
    const after = makeState({ isDay: false, timeOfDay: 14000, position: { x: 0, y: 61, z: 0 } });
    const ctx = makeCtx([night, after], (name) => ({
        text: name === 'sleep_in_bed'
            ? '附近 24 格内没找到床。'
            : '已安全向下挖掘 3 格，现位于 (0, 61, 0)。',
    }));

    const out = await survival2Skills.night_shelter.run(ctx, {}, {});
    assert.deepEqual(busNames(ctx), ['sleep_in_bed', 'dig_down'], JSON.stringify(busNames(ctx)));
    assert.equal(out.slept, false, JSON.stringify(out));
    assert.equal(out.dug, true, JSON.stringify(out));

    const verdict = survival2Skills.night_shelter.verify(night, after, {}, out);
    assert.equal(verdict.ok, true, JSON.stringify(verdict));
});

test('raid_hide 远离袭击，仍被贴近就钻掩体；最近敌对距离变大才成功', async () => {
    const before = makeState({ nearbyEntities: [{ name: 'pillager', type: 'hostile', dist: 5 }] });
    const close = makeState({ nearbyEntities: [{ name: 'pillager', type: 'hostile', dist: 6 }] });
    const ctx = makeCtx([before, close], (name) => ({
        text: name === 'move_away'
            ? '已远离原位置，现位于 (0, 64, 6)。'
            : '已安全向下挖掘 2 格。',
    }));

    const out = await survival2Skills.raid_hide.run(ctx, {}, {});
    assert.deepEqual(busNames(ctx), ['move_away', 'dig_down'], JSON.stringify(busNames(ctx)));

    const escaped = makeState({ nearbyEntities: [{ name: 'pillager', type: 'hostile', dist: 18 }] });
    assert.equal(survival2Skills.raid_hide.verify(before, escaped, {}, out).ok, true);

    const worse = makeState({ nearbyEntities: [{ name: 'pillager', type: 'hostile', dist: 4 }] });
    assert.equal(survival2Skills.raid_hide.verify(before, worse, {}, out).ok, false);

    assert.ok(survival2Skills.raid_hide.precheck({}, makeState()), '附近没敌对时 precheck 应拒绝');
});

test('lightning_avoid 先 move_away 再 go_to_land，验收按位移', async () => {
    const before = makeState({
        position: { x: 0, y: 100, z: 0 },
        env: { inWater: true, oxygen: 12, isRaining: true, thunder: true },
    });
    const after = makeState({
        position: { x: 0, y: 66, z: 12 },
        env: { inWater: false, oxygen: 20, isRaining: true },
    });
    const ctx = makeCtx([before], (name) => ({
        text: name === 'move_away'
            ? '已远离原位置，现位于 (0, 66, 12)。'
            : '已朝陆地走到 (0, 66, 12)，已离开水面。',
    }));

    const out = await survival2Skills.lightning_avoid.run(ctx, {}, {});
    assert.deepEqual(busNames(ctx), ['move_away', 'go_to_land'], JSON.stringify(busNames(ctx)));
    assert.match(out.text, /雷暴/);

    assert.equal(survival2Skills.lightning_avoid.verify(before, after, {}, out).ok, true);
    assert.equal(survival2Skills.lightning_avoid.verify(before, before, {}, out).ok, false);

    const clear = makeState({ env: { inWater: false, oxygen: 20, isRaining: false } });
    assert.match(String(survival2Skills.lightning_avoid.precheck({}, clear)), /雷暴|不需要/);
});

// ------------------------------------------------------------- 饥饿 / 存包

test('hunger_manage 只读诊断：不调用任何写工具，文本含饥饿建议', async () => {
    const ctx = makeCtx([makeState({
        food: 8,
        health: 12,
        saturation: 2,
        inventory: { bread: 2, golden_apple: 1 },
    })]);

    const out = await survival2Skills.hunger_manage.run(ctx, {}, {});
    assert.equal(ctx.calls.length, 0, `只读技能不得调用写工具: ${busNames(ctx)}`);
    assert.match(out.text, /饥饿 8\/20/);
    assert.match(out.text, /eat|吃/);

    assert.equal(survival2Skills.hunger_manage.verify({}, {}, {}, out).ok, true);
    assert.equal(survival2Skills.hunger_manage.verify({}, {}, {}, { text: '' }).ok, false);
});

test('emergency_stash 存进 1 种物品 → true；背包没变 → false', async () => {
    const before = makeState({
        inventory: { diamond: 3, iron_ingot: 5 },
        knownChestsSummary: ['chest(2,64,2): 空'],
    });
    const after = makeState({
        inventory: { diamond: 0, iron_ingot: 5 },
        knownChestsSummary: ['chest(2,64,2): diamondx3'],
    });
    const ctx = makeCtx([before], () => ({ text: '已存入 3 个 diamond 到箱子（账本已更新）。' }));

    const out = await survival2Skills.emergency_stash.run(ctx, { items: { diamond: 3 } }, {});
    assert.deepEqual(busNames(ctx), ['chest_action'], JSON.stringify(busNames(ctx)));
    assert.equal(ctx.calls[0].args.action, 'deposit');
    assert.equal(ctx.calls[0].args.x, 2, '应该存到已知箱子坐标');

    const args = { items: { diamond: 3 } };
    assert.equal(survival2Skills.emergency_stash.verify(before, after, args, out).ok, true);

    const fake = survival2Skills.emergency_stash.verify(before, before, args, out);
    assert.equal(fake.ok, false, '文字说已存入但背包没减少不能认');
});

test('emergency_stash 没有箱子：提示背着跑，不逐个物品重复撞墙', async () => {
    const before = makeState({ inventory: { diamond: 2, iron_ingot: 4 } });
    const ctx = makeCtx([before], () => ({ text: '附近 16 格内未找到箱子。' }));

    const out = await survival2Skills.emergency_stash.run(ctx,
        { items: { diamond: 2, iron_ingot: 4 } }, {});

    assert.equal(out.noChest, true, JSON.stringify(out));
    assert.match(out.text, /背着/);
    assert.equal(busNames(ctx).length, 1, JSON.stringify(busNames(ctx)));

    const verdict = survival2Skills.emergency_stash.verify(before, before,
        { items: { diamond: 2, iron_ingot: 4 } }, out);
    assert.equal(verdict.ok, false);
});
