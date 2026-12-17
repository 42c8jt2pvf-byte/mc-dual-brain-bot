// portal 插件测试：找不到门、坐标不是门、走进去后维度变化成功。
// fake bot 的 setControlState('forward', true) 模拟“进入门”后维度切换。

import test from 'node:test';
import assert from 'node:assert/strict';

import { run, meta } from '../../body-mcp/plugins/library/portal.mjs';

function makePos(x = 0, y = 64, z = 0) {
    const p = { x, y, z };
    p.distanceTo = (o) => Math.hypot(p.x - o.x, p.y - o.y, p.z - o.z);
    return p;
}

function makeBlock(name, x = 0, y = 64, z = 0) {
    return { name, position: makePos(x, y, z) };
}

function makeBot({ block = null, dimension = 'minecraft:overworld', targetDimension = 'minecraft:the_nether' } = {}) {
    const bot = {
        entity: { position: makePos(0, 64, 0) },
        game: { dimension },
        blockAt: () => block,
        findBlock: (opts) => (block && opts.matching(block) ? block : null),
        lookAt: async () => { bot.looked = true; },
        controls: [],
        setControlState: (state, on) => {
            bot.controls.push([state, on]);
            if (state === 'forward' && on) bot.game.dimension = targetDimension;
        },
    };
    return bot;
}

test('portal meta is present', () => {
    assert.equal(meta.name, 'portal');
    assert.equal(typeof run, 'function');
});

test('nether portal missing returns a clear reason', async () => {
    const bot = makeBot({ block: null });
    const out = await run(bot, { kind: 'nether' });
    assert.match(out, /未找到下界传送门/);
    assert.match(out, /nether_portal/);
    assert.equal(bot.controls.length, 0);
});

test('exact coordinates that are not a portal are rejected', async () => {
    const bot = makeBot({ block: makeBlock('stone', 1, 64, 1) });
    const out = await run(bot, { kind: 'nether', x: 1, y: 64, z: 1 });
    assert.match(out, /不是下界传送门/);
    assert.match(out, /stone/);
});

test('walking into a nether portal succeeds when the dimension changes', async () => {
    const bot = makeBot({ block: makeBlock('nether_portal') });
    const out = await run(bot, { kind: 'nether', x: 0, y: 64, z: 0, wait_ms: 1000 });
    assert.match(out, /已进入下界/);
    assert.match(out, /the_nether/);
    assert.ok(bot.looked, 'portal entry must look at the portal');
    assert.deepEqual(bot.controls[0], ['forward', true]);
    assert.ok(bot.controls.some(([state, on]) => state === 'forward' && on === false), 'forward must be released');
});

test('end portal missing explains eyes/frame are needed', async () => {
    const bot = makeBot({ block: null });
    const out = await run(bot, { kind: 'end' });
    assert.match(out, /未找到末地传送门/);
    assert.match(out, /末影之眼/);
});

test('already in the target dimension returns early without walking', async () => {
    const bot = makeBot({ block: null, dimension: 'minecraft:the_nether' });
    const out = await run(bot, { kind: 'nether' });
    assert.match(out, /已经在下界/);
    assert.equal(bot.controls.length, 0);
});

test('end portal entry reports success on a real end dimension change', async () => {
    const bot = makeBot({
        block: makeBlock('end_portal'),
        targetDimension: 'minecraft:the_end',
    });
    const out = await run(bot, { kind: 'end', x: 0, y: 64, z: 0, wait_ms: 1000 });
    assert.match(out, /已进入末地/);
    assert.match(out, /the_end/);
});
