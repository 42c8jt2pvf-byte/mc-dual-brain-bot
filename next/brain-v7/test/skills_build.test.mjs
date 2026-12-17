// Placement verification when the body's own fallback does the placement.
//
// The body consumes the item and replies "已在 (...) 手动放置 ...". Inventory
// snapshots can lag one tick, which used to make the brain treat a real
// placement as a failure and replan forever. These cases pin the fix.

import test from 'node:test';
import assert from 'node:assert/strict';

import { buildSkills } from '../skills/build.mjs';

const state = (inventory = {}) => ({
    position: { x: 0, y: 64, z: 0 },
    health: 20, food: 20,
    inventory,
    nearbyEntities: [],
    env: { inWater: false, inLava: false, oxygen: 20 },
});

test('place accepts the body manual-placement confirmation even with a stale snapshot', () => {
    const s = state({ torch: 8 });
    const verdict = buildSkills.place.verify(
        s, s, { x: -330, y: 63, z: 131, block_name: 'torch' },
        { text: '已在 (-330, 63, 131) 手动放置 1 个 torch（消耗背包物品）。' },
    );
    assert.equal(verdict.ok, true, verdict.reason);
});

test('place still rejects a text-only claim that names another block', () => {
    const s = state({ torch: 8 });
    const verdict = buildSkills.place.verify(
        s, s, { x: 1, y: 64, z: 1, block_name: 'torch' },
        { text: '已在 (1, 64, 1) 手动放置 1 个 oak_planks（消耗背包物品）。' },
    );
    assert.equal(verdict.ok, false, verdict.reason);
});

test('torch accepts manual placement when the inventory snapshot has not caught up', () => {
    const s = state({ torch: 8 });
    const verdict = buildSkills.torch.verify(
        s, s, {},
        { text: '已在 (-321, 64, 132) 手动放置 1 个 torch（消耗背包物品）。' },
    );
    assert.equal(verdict.ok, true, verdict.reason);
});

test('torch still rejects a reply with neither inventory change nor placement evidence', () => {
    const s = state({ torch: 8 });
    const verdict = buildSkills.torch.verify(s, s, {}, { text: '附近没有可依附的方块。' });
    assert.equal(verdict.ok, false, verdict.reason);
});
