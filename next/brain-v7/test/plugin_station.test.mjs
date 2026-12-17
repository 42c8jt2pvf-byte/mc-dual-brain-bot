// station 插件契约测试：kind→方块映射、参数钳制、找不到工作站、
// 打开窗口失败时关窗并返回中文原因，以及药水动作的基本成功路径。
//
// 不连接真实 Mineflayer：fake bot 只实现插件实际调用的接口。

import test from 'node:test';
import assert from 'node:assert/strict';

import { meta, run, stationBlockName, clampCount } from '../../body-mcp/plugins/library/station.mjs';

function fakePosition(distance = 1) {
    return {
        x: 0, y: 64, z: 0,
        distanceTo() { return distance; },
    };
}

test('meta 暴露插件名、版本与参数说明', () => {
    assert.equal(meta.name, 'station');
    assert.equal(meta.version, 1);
    assert.match(meta.description, /附魔|铁砧|酿造/);
    assert.match(meta.params.kind, /anvil/);
});

test('stationBlockName 覆盖全部工作站 kind', () => {
    const expected = {
        anvil: 'anvil',
        enchant: 'enchanting_table',
        brew: 'brewing_stand',
        stonecutter: 'stonecutter',
        smithing: 'smithing_table',
        grindstone: 'grindstone',
        loom: 'loom',
        cartography: 'cartography_table',
        blast_furnace: 'blast_furnace',
        smoker: 'smoker',
    };
    for (const [kind, block] of Object.entries(expected)) {
        assert.equal(stationBlockName(kind), block, kind);
    }
    assert.equal(stationBlockName('ANVIL'), 'anvil', 'kind 应忽略大小写');
    assert.equal(stationBlockName('potion'), null, '喝药水不需要工作站方块');
    assert.equal(stationBlockName('unknown'), null);
});

test('clampCount 把数量限制在 1..64', () => {
    assert.equal(clampCount(), 1);
    assert.equal(clampCount(0), 1);
    assert.equal(clampCount(-8), 1);
    assert.equal(clampCount(3.7), 4);
    assert.equal(clampCount('12'), 12);
    assert.equal(clampCount(9999), 64);
    assert.equal(clampCount('abc'), 1);
});

test('未知 kind 返回中文错误，不打开任何窗口', async () => {
    const out = await run({}, { kind: 'furnace', action: 'smelt' }, {});
    assert.match(out, /未知工作站类型/);
    assert.match(out, /可用/);
});

test('不支持的 action 在找方块前就拒绝', async () => {
    const out = await run({}, { kind: 'anvil', action: 'smelt' }, {});
    assert.match(out, /铁砧不支持 action=smelt/);
    assert.match(out, /可用：repair\/rename/);
});

test('找不到工作站时返回中文原因', async () => {
    const bot = {
        findBlock: () => null,
        inventory: { items: () => [] },
    };
    const out = await run(bot, { kind: 'grindstone', action: 'disenchant', item: 'diamond_sword' }, {});
    assert.match(out, /没有找到砂轮/);
    assert.match(out, /grindstone/);
});

test('打开窗口失败时关闭已开的窗口并报错', async () => {
    let closed = 0;
    const win = {
        type: 'minecraft:enchant',
        close() { closed += 1; },
    };
    const bot = {
        entity: { position: fakePosition(1) },
        findBlock: () => ({
            name: 'enchanting_table',
            position: { x: 1, y: 64, z: 1 },
        }),
        inventory: { items: () => [] },
        currentWindow: null,
        async openEnchantmentTable() {
            this.currentWindow = win;
            throw new Error('窗口被服务器拒绝');
        },
    };
    const out = await run(bot, {
        kind: 'enchant', action: 'enchant', item: 'diamond_pickaxe', level: 30,
    }, {});
    assert.match(out, /附魔台操作失败/);
    assert.match(out, /窗口被服务器拒绝/);
    assert.equal(closed, 1, '失败时必须在 finally 里关窗');
    assert.equal(bot.currentWindow, null);
});

test('potion kind 没有药水时返回中文失败', async () => {
    const bot = { inventory: { items: () => [] } };
    const out = await run(bot, { kind: 'potion', action: 'drink' }, {});
    assert.match(out, /饮用药水失败/);
    assert.match(out, /没有可饮用的药水/);
});

test('potion kind 饮用药水成功时报告剩余数量', async () => {
    const potion = { name: 'potion', type: 373, metadata: 0, count: 1 };
    let consumed = false;
    let equipped = null;
    const bot = {
        inventory: { items: () => (consumed ? [] : [potion]) },
        async equip(item) { equipped = item; },
        async consume() { consumed = true; },
    };
    const out = await run(bot, { kind: 'potion', action: 'drink', potion: 'potion' }, {});
    assert.equal(equipped, potion);
    assert.match(out, /饮下药水/);
    assert.match(out, /本次 -1/);
});

test('工作站动作失败时保留底层的具体原因', async () => {
    const bot = {
        entity: { position: fakePosition(1) },
        findBlock: () => ({
            name: 'smithing_table',
            position: { x: 1, y: 64, z: 1 },
        }),
        inventory: { items: () => [] },
        currentWindow: null,
        async openBlock() {
            return {
                type: 'minecraft:smithing',
                slots: [],
                inventoryStart: 4,
                inventoryEnd: 40,
                close() {},
            };
        },
    };
    const out = await run(bot, {
        kind: 'smithing',
        action: 'upgrade',
        template: 'netherite_upgrade_smithing_template',
        base: 'diamond_pickaxe',
        addition: 'netherite_ingot',
    }, {});
    assert.match(out, /锻造台操作失败/);
    assert.match(out, /背包里没有/);
});
