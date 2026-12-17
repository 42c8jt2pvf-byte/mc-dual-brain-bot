// shoot 热加载插件契约测试。
//
// fake bot 只实现插件用到的 Mineflayer API：inventory.items、nearestEntity、
// equip、lookAt、activateItem、deactivateItem。插件负责返回中文原因，命中
// 结论仍由 brain verify 看世界状态，这里只断言调用契约。

import test from 'node:test';
import assert from 'node:assert/strict';
import {
    meta, run, clampCount, pickWeapon,
} from '../../body-mcp/plugins/library/shoot.mjs';

const NO_SLEEP = { async sleep() {} };

function makeEntity(name, { x = 0, y = 0, z = 6, health = 20, type = 'hostile', height = 1.8 } = {}) {
    return {
        name,
        type,
        health,
        height,
        position: {
            x,
            y,
            z,
            offset(dx, dy, dz) {
                return { x: x + dx, y: y + dy, z: z + dz };
            },
            distanceTo(p) {
                return Math.hypot(x - p.x, y - p.y, z - p.z);
            },
        },
    };
}

function makeBot({ items = [], entities = [], offHandThrows = false } = {}) {
    const calls = [];
    const bot = {
        calls,
        entity: {
            position: {
                x: 0,
                y: 0,
                z: 0,
                distanceTo(p) { return Math.hypot(p.x, p.y, p.z); },
            },
        },
        entities: {},
        inventory: { items: () => items },
        nearestEntity(predicate) {
            return entities.find(predicate) || null;
        },
        async equip(item, dest) {
            calls.push({ call: 'equip', item: item?.name, dest });
            if (offHandThrows && dest === 'off-hand') throw new Error('off-hand unsupported');
        },
        async lookAt(p) {
            calls.push({ call: 'lookAt', target: p });
        },
        activateItem(offHand) {
            calls.push({ call: 'activateItem', offHand: Boolean(offHand) });
        },
        deactivateItem() {
            calls.push({ call: 'deactivateItem' });
        },
    };
    entities.forEach((entity, index) => {
        entity.id = index;
        bot.entities[index] = entity;
    });
    return bot;
}

test('meta 声明 shoot v1', () => {
    assert.equal(meta.name, 'shoot');
    assert.equal(meta.version, 1);
    assert.match(meta.description, /射击|三叉戟|盾牌/);
});

test('clampCount 收敛到 1..10，非法值回落到 1', () => {
    assert.equal(clampCount(undefined), 1);
    assert.equal(clampCount(0), 1);
    assert.equal(clampCount(3.6), 4);
    assert.equal(clampCount(99), 10);
    assert.equal(clampCount('abc'), 1);
});

test('pickWeapon 优先显式武器，否则弓优先、弩其次', () => {
    const bow = { name: 'bow', count: 1 };
    const crossbow = { name: 'crossbow', count: 1 };
    assert.equal(pickWeapon([crossbow, bow], 'bow'), bow);
    assert.equal(pickWeapon([crossbow, bow]), bow);
    assert.equal(pickWeapon([crossbow]), crossbow);
    assert.equal(pickWeapon([bow], 'crossbow'), null);
    assert.equal(pickWeapon({ crossbow: 1 })?.name, 'crossbow');
    assert.equal(pickWeapon([]), null);
});

test('shoot 没有目标时返回中文原因且不装备', async () => {
    const bot = makeBot({ items: [{ name: 'bow', count: 1 }, { name: 'arrow', count: 8 }] });
    const out = await run(bot, { action: 'shoot', target: 'zombie' }, NO_SLEEP);
    assert.match(out, /没有找到 zombie/);
    assert.equal(bot.calls.length, 0);
});

test('shoot 没有箭时返回中文原因且不蓄力', async () => {
    const bot = makeBot({
        items: [{ name: 'bow', count: 1 }],
        entities: [makeEntity('zombie')],
    });
    const out = await run(bot, { action: 'shoot', target: 'zombie' }, NO_SLEEP);
    assert.match(out, /没有箭/);
    assert.equal(bot.calls.length, 0);
});

test('shoot 没有弓弩时返回中文原因', async () => {
    const bot = makeBot({
        items: [{ name: 'arrow', count: 8 }],
        entities: [makeEntity('zombie')],
    });
    const out = await run(bot, { action: 'shoot', target: 'zombie' }, NO_SLEEP);
    assert.match(out, /没有弓或弩/);
    assert.equal(bot.calls.length, 0);
});

test('shoot 正常路径：equip -> lookAt -> activateItem -> deactivateItem', async () => {
    const bot = makeBot({
        items: [{ name: 'bow', count: 1 }, { name: 'arrow', count: 8 }],
        entities: [makeEntity('zombie')],
    });
    const out = await run(bot, { action: 'shoot', target: 'zombie', weapon: 'bow', count: 2 }, NO_SLEEP);

    assert.deepEqual(bot.calls.map(c => c.call).slice(0, 4),
        ['equip', 'lookAt', 'activateItem', 'deactivateItem']);
    assert.equal(bot.calls[0].item, 'bow');
    assert.equal(bot.calls[0].dest, 'hand');
    assert.equal(bot.calls[2].offHand, false);
    assert.match(out, /已向 zombie 射箭 2 次（bow）/);
    assert.match(out, /剩余箭/);
    // 两发都射出了，不能把“射出”说成“命中”。
    assert.doesNotMatch(out, /命中/);
});

test('shield：盾牌装副手并持续举盾后放下', async () => {
    const bot = makeBot({ items: [{ name: 'shield', count: 1 }] });
    const out = await run(bot, { action: 'shield', duration_ms: 800 }, NO_SLEEP);

    assert.deepEqual(bot.calls.map(c => c.call), ['equip', 'activateItem', 'deactivateItem']);
    assert.equal(bot.calls[0].item, 'shield');
    assert.equal(bot.calls[0].dest, 'off-hand');
    assert.equal(bot.calls[1].offHand, true);
    assert.match(out, /格挡/);
});

test('shield：副手不受支持时返回明确错误', async () => {
    const bot = makeBot({ items: [{ name: 'shield', count: 1 }], offHandThrows: true });
    const out = await run(bot, { action: 'shield', duration_ms: 800 }, NO_SLEEP);
    assert.match(out, /不支持副手盾牌|off-hand/);
    assert.deepEqual(bot.calls.map(c => c.call), ['equip']);
});

test('trident：装备后蓄力投出', async () => {
    const bot = makeBot({
        items: [{ name: 'trident', count: 1 }],
        entities: [makeEntity('drowned')],
    });
    const out = await run(bot, { action: 'trident', target: 'drowned' }, NO_SLEEP);
    assert.deepEqual(bot.calls.map(c => c.call), ['lookAt', 'equip', 'activateItem', 'deactivateItem']);
    assert.equal(bot.calls[1].item, 'trident');
    assert.equal(bot.calls[1].dest, 'hand');
    assert.match(out, /投掷三叉戟/);
});
