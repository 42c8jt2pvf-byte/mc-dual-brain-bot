// vehicle 插件测试：无船/无鞍错误、travel 控制状态开关、上下船与骑乘。
// fake bot 用 events/控制状态记录行为，不依赖 mineflayer-pathfinder。

import test from 'node:test';
import assert from 'node:assert/strict';

import { run, matchesVehicleKind, meta } from '../../body-mcp/plugins/library/vehicle.mjs';

function makePos(x = 0, y = 64, z = 0) {
    const p = { x, y, z };
    p.distanceTo = (o) => Math.hypot(p.x - o.x, p.y - o.y, p.z - o.z);
    return p;
}

function makeBot({ entities = {}, items = [], findBlock = () => null } = {}) {
    const bot = {
        entity: { position: makePos(0, 64, 0) },
        entities,
        inventory: { items: () => items },
        findBlock,
        controls: [],
        setControlState: (state, on) => {
            bot.controls.push([state, on]);
            // 模拟船到岸：一按前进就到达 x=100，测试无需真等 20 秒。
            if (state === 'forward' && on) bot.entity.position.x = 100;
        },
        lookAt: async (p) => { bot.lookedAt = p; },
        mount: async (e) => { bot.mounted = e; bot.entity.vehicle = e; },
        dismount: async () => { bot.dismounted = true; bot.entity.vehicle = null; },
        blockAt: () => null,
    };
    return bot;
}

test('vehicle meta and kind mapping', () => {
    assert.equal(meta.name, 'vehicle');
    assert.equal(matchesVehicleKind('boat', 'oak_boat'), true);
    assert.equal(matchesVehicleKind('boat', 'bamboo_raft'), true);
    assert.equal(matchesVehicleKind('minecart', 'minecart'), true);
    assert.equal(matchesVehicleKind('minecart', 'chest_minecart'), true);
    assert.equal(matchesVehicleKind('horse', 'horse'), true);
    assert.equal(matchesVehicleKind('pig', 'pig'), true);
    assert.equal(matchesVehicleKind('boat', 'minecart'), false);
});

test('boat place without water returns a clear reason', async () => {
    const bot = makeBot({ findBlock: () => null });
    const out = await run(bot, { kind: 'boat', action: 'place' });
    assert.match(out, /没有水面/);
    assert.equal(bot.controls.length, 0);
});

test('minecart place without rails returns a clear reason', async () => {
    const bot = makeBot({ findBlock: () => null });
    const out = await run(bot, { kind: 'minecart', action: 'place' });
    assert.match(out, /没有铁轨/);
});

test('horse board without saddle returns a clear reason and never mounts', async () => {
    const bot = makeBot({
        entities: { 1: { name: 'horse', position: makePos(2, 64, 0) } },
    });
    const out = await run(bot, { kind: 'horse', action: 'board' });
    assert.match(out, /没有鞍/);
    assert.equal(bot.mounted, undefined);
});

test('pig board without carrot_on_a_stick returns a clear reason', async () => {
    const bot = makeBot({
        entities: { 1: { name: 'pig', position: makePos(2, 64, 0) } },
        items: [{ type: 1, name: 'saddle', count: 1 }],
    });
    const out = await run(bot, { kind: 'pig', action: 'board' });
    assert.match(out, /没有胡萝卜钓竿/);
    assert.equal(bot.mounted, undefined);
});

test('boat board mounts the nearest boat and reports it', async () => {
    const boat = { name: 'oak_boat', position: makePos(2, 64, 0) };
    const bot = makeBot({ entities: { 1: boat } });
    const out = await run(bot, { kind: 'boat', action: 'board' });
    assert.match(out, /已上船/);
    assert.equal(bot.mounted, boat);
});

test('travel turns forward on, reaches the target and always turns controls off', async () => {
    const boat = { name: 'oak_boat', position: makePos(0, 64, 0) };
    const bot = makeBot();
    bot.entity.vehicle = boat;
    const out = await run(bot, { kind: 'boat', action: 'travel', x: 100, y: 64, z: 0, timeout_ms: 3000 });
    assert.match(out, /已到达/);
    assert.deepEqual(bot.controls[0], ['forward', true]);
    assert.ok(bot.controls.some(([state, on]) => state === 'forward' && on === false), 'forward must be released');
    assert.ok(bot.lookedAt, 'travel must look at the target');
});

test('travel without a nearby boat returns the boarding reason', async () => {
    const bot = makeBot({ entities: {} });
    const out = await run(bot, { kind: 'boat', action: 'travel', x: 30, y: 64, z: 0 });
    assert.match(out, /没有可乘坐的船/);
});

test('dismount calls bot.dismount', async () => {
    const bot = makeBot();
    bot.entity.vehicle = { name: 'oak_boat' };
    const out = await run(bot, { kind: 'boat', action: 'dismount' });
    assert.match(out, /已从船上下来/);
    assert.equal(bot.dismounted, true);
    assert.equal(bot.entity.vehicle, null);
});
