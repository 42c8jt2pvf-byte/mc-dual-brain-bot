// fish 热加载插件契约测试：参数钳制、水面挑选、诚实失败、正常调用 bot.fish()。
//
// 不连接服务器：fake bot 只实现插件会碰到的字段。钓鱼状态机由 mineflayer
// 自带的 bot.fish() 负责，这里只验证插件正确调用它、不自己发 activateItem。

import test from 'node:test';
import assert from 'node:assert/strict';

import {
    meta, clampParams, pickWaterBlock, run,
} from '../../body-mcp/plugins/library/fish.mjs';

function vec(x, y, z) {
    return {
        x, y, z,
        distanceTo(o) {
            return Math.hypot(this.x - o.x, this.y - o.y, this.z - o.z);
        },
        offset(dx, dy, dz) {
            return vec(this.x + dx, this.y + dy, this.z + dz);
        },
    };
}

function makeBot({ pos = vec(0, 64, 0), water = null, rod = true, fish } = {}) {
    const calls = [];
    const waterBlock = water ? { name: 'water', position: water } : null;
    const bot = {
        entity: { position: pos },
        inventory: { items: () => (rod ? [{ name: 'fishing_rod', count: 1 }] : []) },
        findBlocks: () => (waterBlock ? [waterBlock.position] : []),
        findBlock: () => waterBlock,
        blockAt: () => null,
        lookAt: async () => {
            calls.push(['lookAt']);
        },
        setControlState: (state, value) => {
            calls.push(['control', state, value]);
        },
        equip: async (item, slot) => {
            calls.push(['equip', item.name, slot]);
        },
        activateItem: () => {
            calls.push(['activateItem']);
        },
        deactivateItem: () => {
            calls.push(['deactivateItem']);
        },
        fish: fish || (async () => {
            calls.push(['fish']);
        }),
    };
    return { bot, calls };
}

test('meta 契约：name=fish、version=1、有中文描述', () => {
    assert.equal(meta.name, 'fish');
    assert.equal(meta.version, 1);
    assert.match(meta.description, /钓鱼|fish/);
});

test('clampParams：默认 1/16，超范围截断，非法值回默认', () => {
    assert.deepEqual(clampParams(), { count: 1, radius: 16 });
    assert.deepEqual(clampParams({}), { count: 1, radius: 16 });
    assert.deepEqual(clampParams({ count: 99, radius: 1 }), { count: 5, radius: 4 });
    assert.deepEqual(clampParams({ count: -3, radius: 999 }), { count: 1, radius: 32 });
    assert.deepEqual(clampParams({ count: '3', radius: '24' }), { count: 3, radius: 24 });
    assert.deepEqual(clampParams({ count: 'abc', radius: undefined }), { count: 1, radius: 16 });
    assert.deepEqual(clampParams(null), { count: 1, radius: 16 });
});

test('pickWaterBlock：没有水返回 null，只认 water，水面取 y 最高', () => {
    assert.equal(pickWaterBlock([]), null);
    assert.equal(pickWaterBlock([{ name: 'stone', position: vec(0, 64, 0) }]), null);
    assert.equal(pickWaterBlock([{ name: 'water' }]), null);

    const deep = { name: 'water', position: vec(1, 62, 1) };
    const surface = { name: 'water', position: vec(1, 64, 1) };
    assert.equal(pickWaterBlock([deep, surface]), surface);

    const flowing = { name: 'flowing_water', position: vec(2, 64, 2) };
    const still = { name: 'water', position: vec(3, 64, 2) };
    assert.equal(pickWaterBlock([flowing, still]), still);
});

test('没有水面：返回明确失败，不装备鱼竿也不调用 bot.fish', async () => {
    const { bot, calls } = makeBot();
    const text = await run(bot, {}, {});

    assert.match(text, /钓鱼失败/);
    assert.match(text, /没有水面/);
    assert.ok(!calls.some(c => c[0] === 'equip' || c[0] === 'fish' || c[0] === 'activateItem'));
});

test('没有鱼竿：返回明确失败，不调用 bot.fish', async () => {
    const { bot, calls } = makeBot({ water: vec(1, 63, 0), rod: false });
    const text = await run(bot, {}, {});

    assert.match(text, /没有鱼竿/);
    assert.ok(!calls.some(c => c[0] === 'fish' || c[0] === 'activateItem'));
});

test('mineflayer 没有 bot.fish()：诚实失败，不自己抛竿', async () => {
    const { bot, calls } = makeBot({ water: vec(1, 63, 0) });
    delete bot.fish;
    const text = await run(bot, {}, {});

    assert.match(text, /bot\.fish/);
    assert.ok(!calls.some(c => c[0] === 'activateItem'));
});

test('正常路径：装备鱼竿后调用 bot.fish()，返回已钓到 N 条鱼', async () => {
    const { bot, calls } = makeBot({ water: vec(1, 63, 0) });
    const text = await run(bot, {}, {});

    assert.equal(text, '已钓到 1 条鱼。');
    assert.deepEqual(calls.map(c => c[0]), ['lookAt', 'equip', 'fish']);
    assert.deepEqual(calls[1], ['equip', 'fishing_rod', 'hand']);
    assert.ok(!calls.some(c => c[0] === 'activateItem'), '不要自己发 activateItem');
});

test('离水太远且没有 pathfinder：诚实失败，不抛竿', async () => {
    const { bot, calls } = makeBot({ water: vec(20, 64, 0) });
    const text = await run(bot, { radius: 32 }, {});

    assert.match(text, /没有 pathfinder/);
    assert.ok(!calls.some(c => c[0] === 'fish'));
    assert.ok(calls.some(c => c[0] === 'control' && c[1] === 'forward' && c[2] === true));
});

test('bot.fish() reject（超时/断线）：收杆并返回中文原因', async () => {
    const { bot, calls } = makeBot({
        water: vec(1, 63, 0),
        fish: async () => {
            throw new Error('连接断开');
        },
    });
    const text = await run(bot, {}, {});

    assert.match(text, /钓鱼失败/);
    assert.match(text, /连接断开/);
    assert.ok(calls.some(c => c[0] === 'deactivateItem'), '失败后要收杆');
    assert.ok(!calls.some(c => c[0] === 'activateItem'));
});

test('已钓到但中途失败：返回部分结果和原因', async () => {
    let n = 0;
    const { bot } = makeBot({
        water: vec(1, 63, 0),
        fish: async () => {
            n += 1;
            if (n > 1) throw new Error('等待鱼上钩超时（30 秒）');
        },
    });
    const text = await run(bot, { count: 2 }, {});

    assert.match(text, /已钓到 1 条鱼/);
    assert.match(text, /目标 2/);
    assert.match(text, /超时/);
});
