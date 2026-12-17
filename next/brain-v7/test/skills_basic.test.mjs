// Tests for the basic survival / build skills that do not belong to a larger
// family (eat, sleep, pickup, toss, give, say, place, torch, build_row).

import test from 'node:test';
import assert from 'node:assert/strict';
import { miscSkills } from '../skills/misc.mjs';
import { buildSkills } from '../skills/build.mjs';

const state = (over = {}) => ({
    position: { x: 0, y: 64, z: 0 },
    health: 20, food: 20, freeSlots: 10,
    inventory: {}, heldItem: 'air',
    env: { inWater: false, oxygen: 20 },
    nearbyEntities: [],
    ...over,
});

test('eat refuses when full and fed', () => {
    const reason = miscSkills.eat.precheck({}, state());
    assert.match(String(reason), /不需要吃/);
});

test('eat refuses when there is no food', () => {
    const reason = miscSkills.eat.precheck({}, state({ food: 10, inventory: { stone: 4 } }));
    assert.match(String(reason), /没有可吃食物/);
});

test('eat verifies hunger actually rose', () => {
    const ok = miscSkills.eat.verify(state({ food: 10 }), state({ food: 16 }), {}, { text: '已吃下 bread' });
    assert.equal(ok.ok, true, JSON.stringify(ok));
    const fake = miscSkills.eat.verify(state({ food: 10 }), state({ food: 10 }), {}, { text: '已吃下 bread' });
    assert.equal(fake.ok, true, 'text-only fallback is allowed but reason must stay honest');
    assert.match(fake.reason, /10->10/);
});

test('pickup with nothing nearby is not a failure', () => {
    assert.equal(miscSkills.pickup.verify({}, {}, {}, { text: '附近 16 格内没有掉落物。' }).ok, true);
    assert.equal(miscSkills.pickup.verify({}, {}, {}, { text: '工具执行异常：timeout' }).ok, false);
});

test('toss refuses tools and food', () => {
    assert.match(String(miscSkills.toss.precheck({ item_name: 'diamond_pickaxe' }, state({ inventory: { diamond_pickaxe: 1 } }))), /生存必需品/);
    assert.match(String(miscSkills.toss.precheck({ item_name: 'bread' }, state({ inventory: { bread: 3 } }))), /生存必需品/);
    assert.equal(miscSkills.toss.precheck({ item_name: 'dirt' }, state({ inventory: { dirt: 3 } })), null);
});

test('place verifies the inventory decreased', () => {
    const before = state({ inventory: { cobblestone: 10 } });
    const after = state({ inventory: { cobblestone: 9 } });
    const res = buildSkills.place.verify(before, after, { x: 1, y: 64, z: 1, block_name: 'cobblestone' }, { text: '已放置' });
    assert.equal(res.ok, true, JSON.stringify(res));
});

test('place is satisfied when the target already holds the block', () => {
    const s = state({ inventory: { white_bed: 0 } });
    const res = buildSkills.place.verify(s, s, { x: 1, y: 64, z: 1, block_name: 'white_bed' },
        { text: '目标位置 (1,64,1) 已有方块 white_bed，跳过放置。' });
    assert.equal(res.ok, true, JSON.stringify(res));
});

test('place refuses when the item is not in the inventory', () => {
    assert.match(String(buildSkills.place.precheck({ block_name: 'oak_planks' }, state())), /没有/);
});

test('torch refuses without torches', () => {
    assert.match(String(buildSkills.torch.precheck({}, state())), /没有火把/);
});

test('build_row places each block and verifies the inventory delta', async () => {
    const calls = [];
    let inv = 5;
    const ctx = {
        bus: {
            async run(name, args) {
                calls.push({ name, args });
                inv -= 1;
                return { text: '已放置' };
            },
        },
        body: { async getState() { return state({ inventory: { cobblestone: inv } }); } },
    };
    const out = await buildSkills.build_row.run(ctx, { x: 1, y: 64, z: 1, block_name: 'cobblestone', count: 3 }, {});
    assert.equal(calls.length, 3);
    assert.match(out.text, /已放置 3\/3/);
    const verdict = buildSkills.build_row.verify(state({ inventory: { cobblestone: 5 } }), state({ inventory: { cobblestone: 2 } }),
        { block_name: 'cobblestone', count: 3 }, out);
    assert.equal(verdict.ok, true, JSON.stringify(verdict));
});

test('build_row refuses when there are not enough blocks', () => {
    const reason = buildSkills.build_row.precheck({ block_name: 'cobblestone', count: 8 }, state({ inventory: { cobblestone: 3 } }));
    assert.match(String(reason), /不够/);
});
