// combat2 技能契约测试。
//
// 不碰 Minecraft：fake ctx.body.getState 按调用顺序返回快照，fake bus.run
// 记录调用顺序并返回中文文本。重点验证远程/盾牌的前置条件、插件不存在时
// 明确失败、风筝先退后打、规避/袭击后退以及 Boss 清单缺项。

import test from 'node:test';
import assert from 'node:assert/strict';
import { combat2Skills } from '../skills/combat2.mjs';

function state(overrides = {}) {
    return {
        position: { x: 0, y: 64, z: 0 },
        health: 20,
        food: 20,
        inventory: {},
        toolDurability: [],
        nearbyEntities: [],
        ...overrides,
    };
}

function ent(name, dist, type = 'hostile') {
    return { name, type, dist };
}

function makeCtx(states, responses = {}) {
    let index = 0;
    const calls = [];
    return {
        calls,
        body: {
            async getState() {
                const s = states[Math.min(index, states.length - 1)];
                index += 1;
                return s;
            },
        },
        bus: {
            async run(name, args, opts = {}) {
                calls.push({ name, args, opts });
                const res = responses[name];
                if (res === undefined) throw new Error(`unexpected tool ${name}`);
                return { text: typeof res === 'function' ? res(args) : res };
            },
        },
        log() {},
    };
}

test('ranged_attack 有弓有箭时调用 shoot 插件，verify 认可目标减少', async () => {
    const before = state({
        inventory: { bow: 1, arrow: 8 },
        nearbyEntities: [ent('zombie', 5), ent('zombie', 9)],
    });
    const after = state({
        inventory: { bow: 1, arrow: 7 },
        nearbyEntities: [ent('zombie', 5)],
    });
    const ctx = makeCtx([before], { use_plugin: '命中 zombie，造成 6 点伤害' });
    const args = { entity_type: 'zombie', weapon: 'bow', count: 1 };

    assert.equal(combat2Skills.ranged_attack.precheck(args, before), null);
    const res = await combat2Skills.ranged_attack.run(ctx, args, {});

    assert.deepEqual(ctx.calls.map(c => c.name), ['use_plugin']);
    assert.equal(ctx.calls[0].args.plugin_name, 'shoot');
    assert.deepEqual(ctx.calls[0].args.params, { action: 'shoot', target: 'zombie', weapon: 'bow', count: 1 });

    const verdict = combat2Skills.ranged_attack.verify(before, after, args, res);
    assert.equal(verdict.ok, true, verdict.reason);
});

test('ranged_attack 插件不存在时 verify 必须失败并说明', async () => {
    const before = state({ inventory: { bow: 1, arrow: 8 }, nearbyEntities: [ent('zombie', 6)] });
    const ctx = makeCtx([before], {
        use_plugin: '未找到热加载插件 shoot（可用：chest_organizer）。',
    });
    const args = { entity_type: 'zombie' };
    const res = await combat2Skills.ranged_attack.run(ctx, args, {});
    const verdict = combat2Skills.ranged_attack.verify(before, before, args, res);
    assert.equal(verdict.ok, false);
    assert.match(verdict.reason, /不存在/);
});

test('ranged_attack 没箭时 precheck 拒绝且不调用 body', async () => {
    const s = state({ inventory: { bow: 1 }, nearbyEntities: [ent('zombie', 6)] });
    const reason = combat2Skills.ranged_attack.precheck({ entity_type: 'zombie' }, s);
    assert.match(reason, /没有箭/);

    const ctx = makeCtx([s]);
    const res = await combat2Skills.ranged_attack.run(ctx, { entity_type: 'zombie' }, {});
    assert.match(res.text, /不开火/);
    assert.equal(ctx.calls.length, 0, '前置条件不满足时不能转发给插件');
});

test('shield_block 正常调用 shoot 的 shield 动作，血量下降时 verify 失败', async () => {
    const before = state({ inventory: { shield: 1 }, health: 20 });
    const after = state({ inventory: { shield: 1 }, health: 15 });
    const ctx = makeCtx([before], { use_plugin: '已举盾格挡 1500 毫秒。' });
    const args = { duration_ms: 1500 };

    assert.equal(combat2Skills.shield_block.precheck(args, before), null);
    const res = await combat2Skills.shield_block.run(ctx, args, {});
    assert.deepEqual(ctx.calls.map(c => c.name), ['use_plugin']);
    assert.deepEqual(ctx.calls[0].args.params, { action: 'shield', duration_ms: 1500 });

    const verdict = combat2Skills.shield_block.verify(before, after, args, res);
    assert.equal(verdict.ok, false);
    assert.match(verdict.reason, /血量 20->15/);
});

test('shield_block 血量未掉时 verify 通过', async () => {
    const before = state({ inventory: { shield: 1 }, health: 18 });
    const args = {};
    const res = { text: '已举盾格挡 2000 毫秒。' };
    const verdict = combat2Skills.shield_block.verify(before, before, args, res);
    assert.equal(verdict.ok, true, verdict.reason);
});

test('kite 距离近先 move_away，远了再 attack_entity', async () => {
    const near = state({ nearbyEntities: [ent('zombie', 4)] });
    const far = state({ nearbyEntities: [ent('zombie', 14)] });
    const gone = state({});
    const ctx = makeCtx([near, far, gone], {
        move_away: '已远离原位置',
        attack_entity: '正在攻击 zombie。',
    });
    const args = { entity_type: 'zombie', distance: 8 };
    const res = await combat2Skills.kite.run(ctx, args, {});

    assert.deepEqual(ctx.calls.map(c => c.name), ['move_away', 'attack_entity']);
    assert.equal(ctx.calls[0].args.distance, 8);
    assert.match(res.text, /拉开/);

    const after = state({ nearbyEntities: [ent('zombie', 12)] });
    const verdict = combat2Skills.kite.verify(near, after, args, res);
    assert.equal(verdict.ok, true, verdict.reason);
});

test('creeper_avoid 发现苦力怕就 move_away 并拉开距离', async () => {
    const before = state({ nearbyEntities: [ent('creeper', 5)] });
    const after = state({ nearbyEntities: [ent('creeper', 14)] });
    const ctx = makeCtx([before, after], { move_away: '已远离原位置' });

    const res = await combat2Skills.creeper_avoid.run(ctx, {}, {});
    assert.deepEqual(ctx.calls.map(c => c.name), ['move_away']);
    assert.equal(ctx.calls[0].args.distance, 12);

    const verdict = combat2Skills.creeper_avoid.verify(before, after, {}, res);
    assert.equal(verdict.ok, true, verdict.reason);
});

test('raid_defense 敌对 >=4 时先 move_away 而不是硬拼', async () => {
    const before = state({
        nearbyEntities: [
            ent('pillager', 6), ent('vindicator', 7),
            ent('pillager', 9), ent('ravager', 10),
        ],
    });
    const after = state({
        nearbyEntities: [ent('pillager', 13), ent('vindicator', 15)],
    });
    const ctx = makeCtx([before, after], { move_away: '已远离原位置' });

    const res = await combat2Skills.raid_defense.run(ctx, {}, {});
    assert.deepEqual(ctx.calls.map(c => c.name), ['move_away']);
    assert.equal(ctx.calls[0].args.distance, 16);

    const verdict = combat2Skills.raid_defense.verify(before, after, {}, res);
    assert.equal(verdict.ok, true, verdict.reason);
});

test('raid_defense 敌对 <4 时调用 defend_self', async () => {
    const before = state({ nearbyEntities: [ent('zombie', 5), ent('skeleton', 7)] });
    const after = state({ nearbyEntities: [ent('zombie', 4)] });
    const ctx = makeCtx([before], { defend_self: '已迎战附近敌对生物 zombie（当前血量 18/20）。' });

    const res = await combat2Skills.raid_defense.run(ctx, {}, {});
    assert.deepEqual(ctx.calls.map(c => c.name), ['defend_self']);
    assert.equal(combat2Skills.raid_defense.verify(before, after, {}, res).ok, true);
});

test('enderman_avoid 距离太近时拉开并 verify 距离变大', async () => {
    const before = state({ nearbyEntities: [ent('enderman', 6)] });
    const after = state({ nearbyEntities: [ent('enderman', 12)] });
    const ctx = makeCtx([before, after], { move_away: '已远离原位置' });

    const res = await combat2Skills.enderman_avoid.run(ctx, {}, {});
    assert.deepEqual(ctx.calls.map(c => c.name), ['move_away']);

    const verdict = combat2Skills.enderman_avoid.verify(before, after, {}, res);
    assert.equal(verdict.ok, true, verdict.reason);
});

test('trident_throw 投掷后目标没减少时，靠三叉戟耐久下降验收', () => {
    const before = state({
        inventory: { trident: 1 },
        toolDurability: ['trident:100%'],
        nearbyEntities: [ent('drowned', 6)],
    });
    const after = state({
        inventory: { trident: 1 },
        toolDurability: ['trident:99%'],
        nearbyEntities: [ent('drowned', 6)],
    });
    const args = { entity_type: 'drowned' };
    const verdict = combat2Skills.trident_throw.verify(before, after, args, { text: '已向 drowned 投掷三叉戟。' });
    assert.equal(verdict.ok, true, verdict.reason);
});

test('boss_prepare 缺弓/箭时清单明确指出缺项', async () => {
    const s = state({
        inventory: { iron_sword: 1, shield: 1, bread: 3, dirt: 32 },
    });
    const ctx = makeCtx([s]);
    const res = await combat2Skills.boss_prepare.run(ctx, {}, {});

    assert.match(res.text, /Boss 准备清单/);
    assert.match(res.text, /弓\/弩 缺/);
    assert.match(res.text, /箭 缺/);
    assert.match(res.text, /还缺：/);
    assert.equal(res.ready, false);
    assert.deepEqual(res.missing, ['弓/弩', '箭']);
    assert.equal(combat2Skills.boss_prepare.verify(s, s, {}, res).ok, true);
});

test('boss_prepare 装备齐全时 ready 为 true', async () => {
    const s = state({
        inventory: {
            iron_sword: 1, shield: 1, bow: 1, arrow: 32,
            dirt: 64, bread: 8,
        },
    });
    const ctx = makeCtx([s]);
    const res = await combat2Skills.boss_prepare.run(ctx, {}, {});
    assert.equal(res.ready, true, res.text);
    assert.deepEqual(res.missing, []);
    assert.match(res.text, /清单齐全/);
});
