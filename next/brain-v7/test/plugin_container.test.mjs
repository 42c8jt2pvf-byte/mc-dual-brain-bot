// container 插件测试：kind 映射、找不到容器、打开失败、deposit 真实调用、
// 分类保留工具/食物/种子/火把。fake bot 只实现插件会触碰的最小 API。

import test from 'node:test';
import assert from 'node:assert/strict';

import { run, matchesKind, meta } from '../../body-mcp/plugins/library/container.mjs';

function makePos(x = 0, y = 64, z = 0) {
    const p = { x, y, z };
    p.distanceTo = (o) => Math.hypot(p.x - o.x, p.y - o.y, p.z - o.z);
    return p;
}

function makeBlock(name, x = 0, y = 64, z = 0) {
    return { name, position: makePos(x, y, z) };
}

function makeWindow({ contents = [], depositError = null } = {}) {
    const window = {
        contents,
        deposits: [],
        withdraws: [],
        closed: false,
        containerItems: () => window.contents,
        deposit: async (type, metadata, count) => {
            if (depositError) throw depositError;
            window.deposits.push({ type, metadata, count });
        },
        withdraw: async (type, metadata, count) => {
            window.withdraws.push({ type, metadata, count });
        },
        close: () => { window.closed = true; },
    };
    return window;
}

function makeBot({ block = null, window = null, openError = null, items = [] } = {}) {
    const bot = {
        entity: { position: makePos(0, 64, 0) },
        inventory: { items: () => items },
        findBlock: (opts) => {
            bot.lastFind = opts;
            return opts.matching(block) ? block : null;
        },
        blockAt: () => block,
        openContainer: async (b) => {
            if (openError) throw openError;
            bot.opened = b;
            return window;
        },
        activateBlock: async (b) => { bot.activated = b; },
    };
    return bot;
}

test('container meta is present and kind mapping covers all supported blocks', () => {
    assert.equal(meta.name, 'container');
    assert.equal(typeof run, 'function');
    assert.equal(matchesKind('shulker_box', { name: 'white_shulker_box' }), true);
    assert.equal(matchesKind('shulker_box', { name: 'shulker_box' }), true);
    assert.equal(matchesKind('ender_chest', { name: 'ender_chest' }), true);
    assert.equal(matchesKind('hopper', { name: 'hopper' }), true);
    assert.equal(matchesKind('dropper', { name: 'dropper' }), true);
    assert.equal(matchesKind('dispenser', { name: 'dispenser' }), true);
    assert.equal(matchesKind('chest', { name: 'trapped_chest' }), true);
    assert.equal(matchesKind('barrel', { name: 'barrel' }), true);
    assert.equal(matchesKind('sort', { name: 'chest' }), true);
    assert.equal(matchesKind('hopper', { name: 'chest' }), false);
    assert.equal(matchesKind('shulker_box', { name: 'chest' }), false);
});

test('missing container returns a Chinese reason, not an exception', async () => {
    const bot = makeBot({ block: null });
    const out = await run(bot, { kind: 'hopper', action: 'list' });
    assert.match(out, /未找到漏斗/);
});

test('opening the container fails -> reported as text, window closed if any', async () => {
    const bot = makeBot({ block: makeBlock('chest'), openError: new Error('窗口被占用') });
    const out = await run(bot, { kind: 'chest', action: 'list' });
    assert.match(out, /失败/);
    assert.match(out, /窗口被占用/);
});

test('deposit uses window.deposit with the real item type and count', async () => {
    const window = makeWindow();
    const bot = makeBot({
        block: makeBlock('shulker_box', 1, 64, 2),
        window,
        items: [{ type: 42, name: 'cobblestone', count: 64 }],
    });
    const out = await run(bot, { kind: 'shulker_box', action: 'deposit', item: 'cobblestone', count: 10 });
    assert.match(out, /已存入 10 个 cobblestone/);
    assert.deepEqual(window.deposits, [{ type: 42, metadata: null, count: 10 }]);
    assert.equal(window.closed, true, 'window must be closed');
});

test('list summarizes container contents', async () => {
    const window = makeWindow({ contents: [{ type: 1, name: 'iron_ingot', count: 12 }] });
    const bot = makeBot({ block: makeBlock('barrel'), window });
    const out = await run(bot, { kind: 'barrel', action: 'list' });
    assert.match(out, /木桶/);
    assert.match(out, /iron_ingotx12/);
});

test('withdraw uses window.withdraw for hopper out transfer', async () => {
    const window = makeWindow({ contents: [{ type: 7, name: 'iron_ingot', count: 5 }] });
    const bot = makeBot({ block: makeBlock('hopper'), window });
    const out = await run(bot, { kind: 'hopper', action: 'transfer', direction: 'out', item: 'iron_ingot', count: 3 });
    assert.match(out, /已从漏斗/);
    assert.match(out, /取出 3 个 iron_ingot/);
    assert.deepEqual(window.withdraws, [{ type: 7, metadata: null, count: 3 }]);
});

test('sort deposits junk but keeps tools, food, seeds and torches', async () => {
    const window = makeWindow();
    const bot = makeBot({
        block: makeBlock('chest'),
        window,
        items: [
            { type: 1, name: 'diamond_pickaxe', count: 1 },
            { type: 2, name: 'bread', count: 5 },
            { type: 3, name: 'wheat_seeds', count: 8 },
            { type: 4, name: 'torch', count: 16 },
            { type: 5, name: 'cobblestone', count: 12 },
            { type: 6, name: 'dirt', count: 5 },
        ],
    });
    const out = await run(bot, { kind: 'sort', action: 'sort' });
    assert.deepEqual(window.deposits.map(d => d.type), [5, 6]);
    assert.deepEqual(window.deposits.map(d => d.count), [12, 5]);
    assert.match(out, /存入 2 组共 17 件杂物/);
    assert.equal(window.closed, true);
});

test('dispenser dispense deposits the item then activates the block after closing', async () => {
    const window = makeWindow();
    const block = makeBlock('dispenser', 3, 64, 3);
    const bot = makeBot({ block, window, items: [{ type: 9, name: 'arrow', count: 16 }] });
    const out = await run(bot, { kind: 'dispenser', action: 'dispense', item: 'arrow', count: 4 });
    assert.deepEqual(window.deposits, [{ type: 9, metadata: null, count: 4 }]);
    assert.equal(window.closed, true);
    assert.equal(bot.activated, block);
    assert.match(out, /已启动发射器/);
    assert.match(out, /4 个 arrow/);
});
