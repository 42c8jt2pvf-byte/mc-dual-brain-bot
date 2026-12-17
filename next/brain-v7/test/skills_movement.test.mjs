// Focused tests for the v7 movement + combat skill families.
//
// These tests use a fake body/bus: the point is the Minecraft rules and the
// falsifiable verify(), not pathfinding itself.

import assert from 'node:assert/strict';
import test from 'node:test';
import { movementSkills } from '../skills/movement.mjs';
import { combatSkills } from '../skills/combat.mjs';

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

const zombie = (dist, over = {}) => ({ name: 'zombie', type: 'hostile', dist, ...over });

/** Fake ctx: getState walks the given snapshot list, bus.run records calls. */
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

// ---------------------------------------------------------------- movement

test('goto 长距离按 <=24 格分段，到达后按坐标判定成功', async () => {
    const start = makeState({ position: { x: 0, y: 64, z: 0 } });
    const end = makeState({ position: { x: 49, y: 64, z: 0 } });
    const ctx = makeCtx([start, end], () => ({ text: '已到达 (49, 64, 0)。' }));

    const out = await movementSkills.goto.run(ctx, { x: 50, y: 64, z: 0 }, {});
    assert.match(out.text, /已到达/, JSON.stringify(out));
    assert.equal(out.arrived, true);

    const legs = ctx.calls.filter(c => c.name === 'go_to_position');
    assert.equal(legs.length, 1);
    const hop = Math.hypot(legs[0].args.x - 0, legs[0].args.z - 0);
    assert.ok(hop <= 24.0001, `单段不得超过 24 格，实际 ${hop}`);

    const verdict = movementSkills.goto.verify(start, end, { x: 50, y: 64, z: 0 }, out);
    assert.equal(verdict.ok, true, JSON.stringify(verdict));
});

test('goto 文本说已到达但坐标没到 → verify false', async () => {
    const start = makeState({ position: { x: 0, y: 64, z: 0 } });
    const end = makeState({ position: { x: 2, y: 64, z: 0 } });
    const verdict = movementSkills.goto.verify(start, end, { x: 50, y: 64, z: 0 },
        { text: '已到达 (50, 64, 0)。' });
    assert.equal(verdict.ok, false, '文本不能单独作数');
    assert.match(verdict.reason, /距目标/);
});

test('goto 连续 3 段位移 <2 格判卡住并停止', async () => {
    let n = 0;
    const ctx = makeCtx([], () => ({ text: '寻路未完成：timeout' }));
    ctx.body.getState = async () => {
        n++;
        return makeState({ position: { x: n * 0.5, y: 64, z: 0 } });
    };

    const out = await movementSkills.goto.run(ctx, { x: 50, y: 64, z: 0 }, {});
    assert.match(out.text, /卡住/, JSON.stringify(out));
    assert.equal(out.stuck, true);
    assert.ok(ctx.calls.length <= 5, `卡住后应尽快停手，实际 ${ctx.calls.length} 段`);

    const verdict = movementSkills.goto.verify(
        makeState({ position: { x: 0, y: 64, z: 0 } }),
        makeState({ position: { x: 2.5, y: 64, z: 0 } }),
        { x: 50, y: 64, z: 0 },
        out,
    );
    assert.equal(verdict.ok, false);
});

test('goto 在水里且氧气 <14 时直接拒绝并建议 surface', async () => {
    const wet = makeState({ env: { inWater: true, oxygen: 8 } });
    const reason = movementSkills.goto.precheck({ x: 10, y: 64, z: 10 }, wet);
    assert.ok(reason, '必须拒绝');
    assert.match(reason, /surface/);

    const ctx = makeCtx([wet]);
    const out = await movementSkills.goto.run(ctx, { x: 10, y: 64, z: 10 }, {});
    assert.match(out.text, /surface/);
    assert.equal(ctx.calls.length, 0, '拒绝时不得调用寻路');
});

test('goto 目标高差 >20 时提示需要上下层分段走', async () => {
    const start = makeState({ position: { x: 0, y: 64, z: 0 } });
    const top = makeState({ position: { x: 0, y: 100, z: 0 } });
    const ctx = makeCtx([start, top], () => ({ text: '已到达 (0, 100, 0)。' }));
    const out = await movementSkills.goto.run(ctx, { x: 0, y: 100, z: 0 }, {});
    assert.match(out.text, /需要上下层，分段走/, JSON.stringify(out));
    assert.match(out.text, /已到达/);
});

test('goto_player 找不到玩家 → verify false；在身边则 true', async () => {
    const noPlayer = movementSkills.goto_player.verify(
        makeState({ nearbyEntities: [] }),
        makeState({ nearbyEntities: [zombie(3)] }),
        { player_name: 'Steve' },
        { text: '已到达玩家身边。' },
    );
    assert.equal(noPlayer.ok, false, JSON.stringify(noPlayer));
    assert.match(noPlayer.reason, /找不到玩家/);

    const near = movementSkills.goto_player.verify(
        makeState({ nearbyEntities: [{ name: 'Steve', type: 'player', dist: 8 }] }),
        makeState({ nearbyEntities: [{ name: 'Steve', type: 'player', dist: 3 }] }),
        { player_name: 'Steve' },
        { text: 'ok' },
    );
    assert.equal(near.ok, true, JSON.stringify(near));
});

test('follow 跟丢或没靠近 → verify false；更近 → true', async () => {
    const before = makeState({ nearbyEntities: [{ name: 'Alex', type: 'player', dist: 9 }] });
    const lost = movementSkills.follow.verify(before, makeState({ nearbyEntities: [] }),
        { player_name: 'Alex', distance: 3 }, { text: '跟随 10 秒。' });
    assert.equal(lost.ok, false);

    const closer = movementSkills.follow.verify(before,
        makeState({ nearbyEntities: [{ name: 'Alex', type: 'player', dist: 4 }] }),
        { player_name: 'Alex', distance: 3 }, { text: '跟随 10 秒。' });
    assert.equal(closer.ok, true, JSON.stringify(closer));

    // 没有玩家在场时 precheck 直接拒绝
    assert.ok(movementSkills.follow.precheck({ player_name: 'Alex' }, makeState()));
});

test('flee 位移不足 → verify false；位移够且文本对上 → true', async () => {
    const before = makeState({ position: { x: 0, y: 64, z: 0 } });
    const barely = movementSkills.flee.verify(before,
        makeState({ position: { x: 1, y: 64, z: 0 } }),
        { distance: 12 }, { text: '已远离 12 格。' });
    assert.equal(barely.ok, false, JSON.stringify(barely));

    const ran = movementSkills.flee.verify(before,
        makeState({ position: { x: 6, y: 64, z: 0 } }),
        { distance: 12 }, { text: '已远离 12 格。' });
    assert.equal(ran.ok, true, JSON.stringify(ran));

    // 文本缺失时不算成功
    const silent = movementSkills.flee.verify(before,
        makeState({ position: { x: 6, y: 64, z: 0 } }),
        { distance: 12 }, { text: 'ok' });
    assert.equal(silent.ok, false);
});

test('flee 从水里出发但出来仍在水里且氧气没回升 → false 并标注', async () => {
    const wet = makeState({ position: { x: 0, y: 62, z: 0 }, env: { inWater: true, oxygen: 6 } });
    const stillWet = makeState({ position: { x: 6, y: 62, z: 0 }, env: { inWater: true, oxygen: 6 } });
    const verdict = movementSkills.flee.verify(wet, stillWet, { distance: 12 }, { text: '已远离。' });
    assert.equal(verdict.ok, false, JSON.stringify(verdict));
    assert.match(verdict.reason, /仍未脱险/);
});

test('surface 说已上行但氧气没回升且仍在水里 → false', async () => {
    const wet = makeState({ env: { inWater: true, oxygen: 8 } });
    const verdict = movementSkills.surface.verify(wet, makeState({ env: { inWater: true, oxygen: 8 } }),
        {}, { text: '已上行至水面附近，但上方是封闭空间。' });
    assert.equal(verdict.ok, false, JSON.stringify(verdict));

    const up = movementSkills.surface.verify(wet, makeState({ env: { inWater: true, oxygen: 20 } }),
        {}, { text: '已上行至水面附近。' });
    assert.equal(up.ok, true, JSON.stringify(up));
});

test('land 以 env.inWater 为准，文本只是补充', async () => {
    const dry = movementSkills.land.verify(makeState({ env: { inWater: true, oxygen: 5 } }),
        makeState({ env: { inWater: false, oxygen: 20 } }), {}, { text: 'ok' });
    assert.equal(dry.ok, true, JSON.stringify(dry));

    const wet = movementSkills.land.verify(makeState({ env: { inWater: true } }),
        makeState({ env: { inWater: true } }), {}, { text: '没找到陆地，先向上游。' });
    assert.equal(wet.ok, false);
});

// ------------------------------------------------------------------ combat

test('attack 苦力怕不近战：不调用 attack_entity，建议 flee', async () => {
    const state = makeState({ nearbyEntities: [{ name: 'creeper', type: 'hostile', dist: 4 }] });
    const ctx = makeCtx([state]);
    const out = await combatSkills.attack.run(ctx, { entity_type: 'creeper' }, {});

    assert.deepEqual(busNames(ctx), [], `苦力怕不该触发任何打击动作: ${busNames(ctx)}`);
    assert.match(out.text, /苦力怕/);
    assert.match(out.text, /flee/);
    assert.equal(out.refused, true);
    assert.ok(combatSkills.attack.precheck({ entity_type: 'creeper' }, state));

    const verdict = combatSkills.attack.verify(state, state, { entity_type: 'creeper' }, out);
    assert.equal(verdict.ok, false, '没打就不能算成功');
});

test('attack 血 <=6 单只怪仍可打；血 <=6 面对 3 只怪必须拒绝', async () => {
    const single = makeState({ health: 6, food: 16, nearbyEntities: [zombie(3)] });
    const soloCtx = makeCtx([single], () => ({ text: '正在攻击 zombie。' }));
    await combatSkills.attack.run(soloCtx, { entity_type: 'zombie' }, {});
    assert.ok(busNames(soloCtx).includes('attack_entity'), `单怪应允许出手: ${busNames(soloCtx)}`);
    assert.equal(combatSkills.attack.precheck({ entity_type: 'zombie' }, single), null);

    const many = makeState({
        health: 6,
        nearbyEntities: [zombie(3), { name: 'skeleton', type: 'hostile', dist: 5 }, { name: 'spider', type: 'hostile', dist: 6 }],
    });
    const crowdCtx = makeCtx([many]);
    const out = await combatSkills.attack.run(crowdCtx, { entity_type: 'zombie' }, {});
    assert.equal(busNames(crowdCtx).includes('attack_entity'), false, '多怪残血不能硬拼');
    assert.match(out.text, /不开战/);
    assert.ok(combatSkills.attack.precheck({ entity_type: 'zombie' }, many));
});

test('attack 饥饿 <=6 且有食物时先 eat_food 再打（只一次）', async () => {
    const state = makeState({ food: 4, inventory: { bread: 3 }, nearbyEntities: [zombie(4)] });
    const ctx = makeCtx([state], (name) => ({ text: name === 'attack_entity' ? '正在攻击 zombie。' : '已吃下 bread。' }));
    const out = await combatSkills.attack.run(ctx, { entity_type: 'zombie' }, {});

    assert.deepEqual(busNames(ctx), ['eat_food', 'attack_entity'], JSON.stringify(busNames(ctx)));
    assert.match(out.text, /补给/);
});

test('attack verify 认数量和存活，不单靠文本', async () => {
    const before = makeState({ nearbyEntities: [zombie(4), zombie(7)] });
    const killed = makeState({ nearbyEntities: [zombie(7)] });
    const killedVerdict = combatSkills.attack.verify(before, killed, { entity_type: 'zombie' }, { text: 'ok' });
    assert.equal(killedVerdict.ok, true, JSON.stringify(killedVerdict));

    const dead = makeState({ health: 0, nearbyEntities: [zombie(4), zombie(7)] });
    const deadVerdict = combatSkills.attack.verify(before, dead, { entity_type: 'zombie' }, { text: '正在攻击 zombie' });
    assert.equal(deadVerdict.ok, false, '自己死了不算成功');
});

test('fight_or_flee 三只怪 → 走 move_away，不调用 attack_entity', async () => {
    const state = makeState({
        health: 16,
        nearbyEntities: [zombie(4), { name: 'skeleton', type: 'hostile', dist: 5 }, { name: 'spider', type: 'hostile', dist: 7 }],
    });
    const ctx = makeCtx([state], () => ({ text: '已远离 16 格。' }));
    const out = await combatSkills.fight_or_flee.run(ctx, {}, {});

    assert.deepEqual(busNames(ctx), ['move_away'], JSON.stringify(busNames(ctx)));
    assert.equal(out.choice, 'flee');
    assert.match(out.text, /决策 flee/);

    const verdict = combatSkills.fight_or_flee.verify(state, state, {}, out);
    assert.equal(verdict.ok, false, '没拉开距离就不能说成功');
});

test('fight_or_flee 单怪高血量 → 真的 attack_entity', async () => {
    const state = makeState({ health: 18, nearbyEntities: [zombie(4)] });
    const ctx = makeCtx([state], () => ({ text: '正在攻击 zombie。' }));
    const out = await combatSkills.fight_or_flee.run(ctx, { entity_type: 'zombie' }, {});

    assert.deepEqual(busNames(ctx), ['attack_entity']);
    assert.equal(out.choice, 'attack');
    assert.match(out.text, /决策 attack/);

    const after = makeState({ health: 17, nearbyEntities: [] });
    const verdict = combatSkills.fight_or_flee.verify(state, after, { entity_type: 'zombie' }, out);
    assert.equal(verdict.ok, true, JSON.stringify(verdict));
});

test('fight_or_flee 苦力怕优先跑，不会改成打', async () => {
    const state = makeState({ health: 20, nearbyEntities: [{ name: 'creeper', type: 'hostile', dist: 8 }] });
    const ctx = makeCtx([state], () => ({ text: '已远离 16 格。' }));
    const out = await combatSkills.fight_or_flee.run(ctx, {}, {});
    assert.deepEqual(busNames(ctx), ['move_away']);
    assert.equal(out.choice, 'flee');
});

test('defend 血量掉到 3 → 仍需提示撤退', async () => {
    const before = makeState({ health: 20, nearbyEntities: [zombie(5)] });
    const after = makeState({ health: 3, nearbyEntities: [zombie(6)] });
    const verdict = combatSkills.defend.verify(before, after, {}, { text: '已迎战 1 只附近敌对生物。' });

    assert.equal(verdict.ok, true, JSON.stringify(verdict));
    assert.match(verdict.reason, /撤退/, JSON.stringify(verdict));
    assert.match(verdict.reason, /血量 20->3/);
});

test('defend 血量没下降或敌人被赶走 → 成功', async () => {
    const before = makeState({ health: 18, nearbyEntities: [zombie(4)] });
    const after = makeState({ health: 18, nearbyEntities: [zombie(9)] });
    const verdict = combatSkills.defend.verify(before, after, {}, { text: '已击退附近的敌对生物。' });
    assert.equal(verdict.ok, true, JSON.stringify(verdict));
});
