// Husbandry skill tests. The body is faked: getState replays snapshots and
// bus.run records tool calls with scripted texts. The important cases are the
// ones where the body text looks successful but the backpack did not change.

import test from 'node:test';
import assert from 'node:assert/strict';

import { husbandrySkills } from '../skills/husbandry.mjs';

const inv = (obj) => ({ inventory: { ...obj } });
const P = { x: 3, y: 64, z: -2 };

/** Fake body: getState replays snapshots, bus.run records calls + scripted replies. */
function makeCtx(states, replies = []) {
    let i = 0;
    const calls = [];
    const queue = [...replies];
    const ctx = {
        body: {
            getState: async () => states[Math.min(i++, states.length - 1)] || inv({}),
        },
        bus: {
            run: async (name, args) => {
                calls.push({ name, args });
                const next = queue.shift();
                if (next === undefined) return { text: '' };
                return typeof next === 'string' ? { text: next } : next;
            },
        },
        log: () => {},
    };
    return { ctx, calls };
}

const IDS = [
    'bonemeal', 'plant_crop', 'plant_nether_wart', 'plant_sugar_cane',
    'plant_cactus', 'plant_tree', 'compost', 'tame_animal', 'leash_animal',
    'ride_animal', 'dismount', 'feed_animal', 'name_animal',
];

test('husbandry exports typed, verifiable skills', () => {
    assert.equal(Object.keys(husbandrySkills).length, IDS.length);
    for (const id of IDS) {
        const skill = husbandrySkills[id];
        assert.ok(skill, `${id} missing`);
        assert.equal(skill.id, id, `${id} id mismatch`);
        assert.equal(skill.schema.type, 'object', `${id} needs object schema`);
        assert.equal(typeof skill.verify, 'function', `${id} needs verify`);
    }
});

// ---------- bonemeal ----------

test('bonemeal: consumes one bone meal and verifies the backpack drop', async () => {
    const before = inv({ bone_meal: 3 });
    const after = inv({ bone_meal: 2 });
    const { ctx, calls } = makeCtx([before], ['已对 (3,64,-2) 的 wheat 执行右键交互（手持 bone_meal）。']);
    const res = await husbandrySkills.bonemeal.run(ctx, { ...P, count: 1 }, {});
    assert.equal(calls[0].name, 'use_on_block');
    assert.equal(calls[0].args.item_name, 'bone_meal');
    assert.equal(calls[0].args.x, 3);
    const verdict = husbandrySkills.bonemeal.verify(before, after, { ...P, count: 1 }, res);
    assert.equal(verdict.ok, true);
    assert.match(verdict.reason, /farmland|方块信息|目标/);
});

test('bonemeal: success text with unchanged backpack -> verify false', () => {
    const same = inv({ bone_meal: 3 });
    const verdict = husbandrySkills.bonemeal.verify(same, same, { ...P, count: 1 },
        { text: '已对 (3,64,-2) 的 wheat 执行右键交互（手持 bone_meal）。' });
    assert.equal(verdict.ok, false);
    assert.match(verdict.reason, /没减少/);
});

test('bonemeal: precheck needs bone meal, enough count, and a safe field', () => {
    assert.match(husbandrySkills.bonemeal.precheck({ ...P, count: 1 }, inv({ wheat_seeds: 2 })), /骨粉/);
    assert.match(husbandrySkills.bonemeal.precheck({ ...P, count: 3 }, inv({ bone_meal: 1 })), /不够/);
    const low = { ...inv({ bone_meal: 4 }), health: 8 };
    assert.match(husbandrySkills.bonemeal.precheck({ ...P, count: 1 }, low), /血量/);
    assert.equal(husbandrySkills.bonemeal.precheck({ ...P, count: 1 }, inv({ bone_meal: 4 })), null);
});

// ---------- plant_crop ----------

test('plant_crop: no matching seed -> precheck rejects', () => {
    const reason = husbandrySkills.plant_crop.precheck(
        { crop: 'carrot', ...P },
        inv({ wheat_seeds: 4 }),
    );
    assert.match(reason, /carrot/);
});

test('plant_crop: uses the right seed item and verify needs the seed to drop', async () => {
    const before = inv({ wheat_seeds: 5 });
    const after = inv({ wheat_seeds: 4 });
    const { ctx, calls } = makeCtx([before], ['已对 (3,64,-2) 的 farmland 执行右键交互（手持 wheat_seeds）。']);
    const res = await husbandrySkills.plant_crop.run(ctx, { crop: 'wheat', ...P }, {});
    assert.equal(calls[0].name, 'use_on_block');
    assert.equal(calls[0].args.item_name, 'wheat_seeds');
    const ok = husbandrySkills.plant_crop.verify(before, after, { crop: 'wheat', ...P }, res);
    assert.equal(ok.ok, true);
    const fake = husbandrySkills.plant_crop.verify(before, before, { crop: 'wheat', ...P }, res);
    assert.equal(fake.ok, false);
});

test('plant_crop: precheck rejects a hostile within 6 blocks and low health', () => {
    const hostile = {
        ...inv({ carrot: 2 }),
        nearbyEntities: [{ name: 'zombie', type: 'hostile', dist: 5 }],
    };
    assert.match(husbandrySkills.plant_crop.precheck({ crop: 'carrot', ...P }, hostile), /zombie/);
    const low = { ...inv({ carrot: 2 }), health: 10 };
    assert.match(husbandrySkills.plant_crop.precheck({ crop: 'carrot', ...P }, low), /血量/);
    assert.equal(husbandrySkills.plant_crop.precheck({ crop: 'carrot', ...P }, inv({ carrot: 2 })), null);
});

// ---------- plant_nether_wart ----------

test('plant_nether_wart: plant on soul sand and verify nether_wart drops', async () => {
    const before = inv({ nether_wart: 2 });
    const after = inv({ nether_wart: 1 });
    const { ctx, calls } = makeCtx([before], ['已对 (3,64,-2) 的 soul_sand 执行右键交互（手持 nether_wart）。']);
    const res = await husbandrySkills.plant_nether_wart.run(ctx, P, {});
    assert.equal(calls[0].args.item_name, 'nether_wart');
    assert.equal(husbandrySkills.plant_nether_wart.verify(before, after, P, res).ok, true);
    const fake = husbandrySkills.plant_nether_wart.verify(before, before, P, res);
    assert.equal(fake.ok, false);
});

// ---------- plant_sugar_cane ----------

test('plant_sugar_cane: stacks upward with place_block and verifies the drop', async () => {
    const before = inv({ sugar_cane: 2 });
    const after = inv({});
    const { ctx, calls } = makeCtx([before], [
        '已在 (3, 64, -2) 手动放置 1 个 sugar_cane（消耗背包物品）。',
        '已在 (3, 65, -2) 手动放置 1 个 sugar_cane（消耗背包物品）。',
    ]);
    const res = await husbandrySkills.plant_sugar_cane.run(ctx, { ...P, count: 2 }, {});
    assert.equal(calls[0].name, 'place_block');
    assert.equal(calls[0].args.block_name, 'sugar_cane');
    assert.equal(calls[0].args.y, 64);
    assert.equal(calls[1].args.y, 65);
    assert.equal(husbandrySkills.plant_sugar_cane.verify(before, after, { ...P, count: 2 }, res).ok, true);
});

test('plant_sugar_cane: "placed" text with unchanged inventory -> verify false', () => {
    const same = inv({ sugar_cane: 2 });
    const verdict = husbandrySkills.plant_sugar_cane.verify(same, same, { ...P, count: 1 },
        { text: '已在 (3, 64, -2) 手动放置 1 个 sugar_cane（消耗背包物品）。' });
    assert.equal(verdict.ok, false);
});

// ---------- plant_cactus ----------

test('plant_cactus: places cactus and rejects a text-only success', async () => {
    const before = inv({ cactus: 1 });
    const { ctx, calls } = makeCtx([before], ['已在 (3, 64, -2) 手动放置 1 个 cactus（消耗背包物品）。']);
    const res = await husbandrySkills.plant_cactus.run(ctx, { ...P, count: 1 }, {});
    assert.equal(calls[0].args.block_name, 'cactus');
    assert.equal(husbandrySkills.plant_cactus.verify(before, inv({}), { ...P, count: 1 }, res).ok, true);
    assert.equal(husbandrySkills.plant_cactus.verify(before, before, { ...P, count: 1 }, res).ok, false);
});

// ---------- plant_tree ----------

test('plant_tree: spacing below 5 blocks -> precheck rejects', () => {
    const reason = husbandrySkills.plant_tree.precheck(
        { sapling: 'oak_sapling', ...P, count: 2, spacing: 3 },
        inv({ oak_sapling: 2 }),
    );
    assert.match(reason, /间距/);
});

test('plant_tree: count>1 lays trees out 5 blocks apart on +x', async () => {
    const before = inv({ oak_sapling: 2 });
    const after = inv({});
    const { ctx, calls } = makeCtx([before], [
        '已在 (3, 64, -2) 手动放置 1 个 oak_sapling（消耗背包物品）。',
        '已在 (8, 64, -2) 手动放置 1 个 oak_sapling（消耗背包物品）。',
    ]);
    const res = await husbandrySkills.plant_tree.run(ctx, { sapling: 'oak_sapling', ...P, count: 2 }, {});
    assert.equal(calls[0].args.x, 3);
    assert.equal(calls[1].args.x, 8);
    assert.equal(husbandrySkills.plant_tree.verify(before, after,
        { sapling: 'oak_sapling', ...P, count: 2 }, res).ok, true);
});

// ---------- compost ----------

test('compost: non-compostable item and bone meal are rejected', () => {
    assert.match(husbandrySkills.compost.precheck(
        { item: 'cobblestone', ...P }, inv({ cobblestone: 8 })), /不可堆肥/);
    assert.match(husbandrySkills.compost.precheck(
        { item: 'bone_meal', ...P }, inv({ bone_meal: 8 })), /骨粉/);
    assert.equal(husbandrySkills.compost.precheck(
        { item: 'wheat_seeds', ...P }, inv({ wheat_seeds: 8 })), null);
});

test('compost: uses the item on the composter and verifies consumption', async () => {
    const before = inv({ wheat_seeds: 3 });
    const after = inv({ wheat_seeds: 2 });
    const { ctx, calls } = makeCtx([before], ['已对 (3,64,-2) 的 composter 执行右键交互（手持 wheat_seeds）。']);
    const res = await husbandrySkills.compost.run(ctx, { item: 'wheat_seeds', ...P, count: 1 }, {});
    assert.equal(calls[0].name, 'use_on_block');
    assert.equal(calls[0].args.item_name, 'wheat_seeds');
    assert.equal(husbandrySkills.compost.verify(before, after,
        { item: 'wheat_seeds', ...P, count: 1 }, res).ok, true);
    assert.equal(husbandrySkills.compost.verify(before, before,
        { item: 'wheat_seeds', ...P, count: 1 }, res).ok, false);
});

// ---------- tame_animal ----------

test('tame_animal: cow + bone is not a tameable animal -> precheck rejects', () => {
    const reason = husbandrySkills.tame_animal.precheck({ animal: 'cow' }, inv({ bone: 3 }));
    assert.match(reason, /不能驯服/);
});

test('tame_animal: correct food is fed and verified by food drop + taming text', async () => {
    const before = inv({ bone: 2 });
    const after = inv({ bone: 1 });
    const { ctx, calls } = makeCtx([before], ['已驯服附近的 wolf（爱心）。']);
    const res = await husbandrySkills.tame_animal.run(ctx, { animal: 'wolf', count: 1 }, {});
    assert.equal(calls[0].name, 'interact_entity');
    assert.equal(calls[0].args.entity_type, 'wolf');
    assert.equal(calls[0].args.item_name, 'bone');
    const verdict = husbandrySkills.tame_animal.verify(before, after, { animal: 'wolf', count: 1 }, res);
    assert.equal(verdict.ok, true);
    const fake = husbandrySkills.tame_animal.verify(before, before, { animal: 'wolf', count: 1 }, res);
    assert.equal(fake.ok, false);
});

test('tame_animal: generic interact text without taming/hearts -> verify false', async () => {
    const before = inv({ bone: 2 });
    const after = inv({ bone: 1 });
    const { ctx } = makeCtx([before], ['已与附近的 wolf 交互（使用 bone）。']);
    const res = await husbandrySkills.tame_animal.run(ctx, { animal: 'wolf', count: 1 }, {});
    const verdict = husbandrySkills.tame_animal.verify(before, after, { animal: 'wolf', count: 1 }, res);
    assert.equal(verdict.ok, false);
    assert.match(verdict.reason, /驯服|爱心|trust/);
});

// ---------- leash_animal ----------

test('leash_animal: holds lead and verifies lead consumption', async () => {
    const before = inv({ lead: 2 });
    const after = inv({ lead: 1 });
    const { ctx, calls } = makeCtx([before], ['已用拴绳拴住 cow。']);
    const res = await husbandrySkills.leash_animal.run(ctx, { animal: 'cow' }, {});
    assert.equal(calls[0].args.item_name, 'lead');
    assert.equal(husbandrySkills.leash_animal.verify(before, after, { animal: 'cow' }, res).ok, true);
    // 文本出现「拴住」时按契约可算通过；既没拴住文本、lead 也没减少则必须失败。
    assert.equal(husbandrySkills.leash_animal.verify(before, before, { animal: 'cow' },
        { text: '已与附近的 cow 交互（使用 lead）。' }).ok, false);
});

// ---------- ride_animal / dismount ----------

test('ride_animal: calls the vehicle plugin and verifies the mount text', async () => {
    const { ctx, calls } = makeCtx([inv({})], ['已骑上 horse，可以出发了。']);
    const res = await husbandrySkills.ride_animal.run(ctx, { animal: 'horse', ...P }, {});
    assert.equal(calls[0].name, 'use_plugin');
    assert.equal(calls[0].args.plugin_name, 'vehicle');
    assert.deepEqual(calls[0].args.params, { kind: 'horse', action: 'board', x: 3, y: 64, z: -2 });
    assert.equal(husbandrySkills.ride_animal.verify(inv({}), inv({}), { animal: 'horse', ...P }, res).ok, true);
});

test('ride_animal: missing vehicle plugin -> run reports it and verify false', async () => {
    const { ctx } = makeCtx([inv({})], ['未找到热加载插件 vehicle（可用：station）。']);
    const res = await husbandrySkills.ride_animal.run(ctx, { animal: 'horse' }, {});
    assert.match(String(res.text), /不可用|未找到/);
    assert.equal(husbandrySkills.ride_animal.verify(inv({}), inv({}), { animal: 'horse' }, res).ok, false);
});

test('dismount: calls vehicle dismount and verifies the text', async () => {
    const { ctx, calls } = makeCtx([inv({})], ['已下马。']);
    const res = await husbandrySkills.dismount.run(ctx, {}, {});
    assert.equal(calls[0].args.plugin_name, 'vehicle');
    assert.deepEqual(calls[0].args.params, { action: 'dismount' });
    assert.equal(husbandrySkills.dismount.verify(inv({}), inv({}), {}, res).ok, true);
});

// ---------- feed_animal ----------

test('feed_animal: pig rejects wheat but accepts carrot', async () => {
    assert.match(husbandrySkills.feed_animal.precheck(
        { animal: 'pig', item: 'wheat' }, inv({ wheat: 3 })), /不吃/);
    assert.equal(husbandrySkills.feed_animal.precheck(
        { animal: 'pig', item: 'carrot' }, inv({ carrot: 3 })), null);

    const before = inv({ carrot: 3 });
    const after = inv({ carrot: 2 });
    const { ctx, calls } = makeCtx([before], ['已与附近的 pig 交互（使用 carrot）。']);
    const res = await husbandrySkills.feed_animal.run(ctx, { animal: 'pig', item: 'carrot', count: 1 }, {});
    assert.equal(calls[0].args.item_name, 'carrot');
    assert.equal(husbandrySkills.feed_animal.verify(before, after,
        { animal: 'pig', item: 'carrot', count: 1 }, res).ok, true);
});

test('feed_animal: success text without food consumption -> verify false', () => {
    const same = inv({ carrot: 3 });
    const verdict = husbandrySkills.feed_animal.verify(same, same,
        { animal: 'pig', item: 'carrot', count: 1 },
        { text: '已与附近的 pig 交互（使用 carrot）。' });
    assert.equal(verdict.ok, false);
});

// ---------- name_animal ----------

test('name_animal: renames with station first, then uses the tag on the animal', async () => {
    const before = inv({ name_tag: 2 });
    const after = inv({ name_tag: 1 });
    const { ctx, calls } = makeCtx([before], [
        '已把 name_tag 改名为 小白（铁砧）。',
        '已与附近的 wolf 交互（使用 name_tag）。',
    ]);
    const res = await husbandrySkills.name_animal.run(ctx, { animal: 'wolf', name: '小白' }, {});
    assert.equal(calls.length, 2);
    assert.equal(calls[0].name, 'use_plugin');
    assert.equal(calls[0].args.plugin_name, 'station');
    assert.deepEqual(calls[0].args.params, { kind: 'anvil', action: 'rename', item: 'name_tag', name: '小白' });
    assert.equal(calls[1].name, 'interact_entity');
    assert.equal(calls[1].args.item_name, 'name_tag');
    assert.equal(husbandrySkills.name_animal.verify(before, after, { animal: 'wolf', name: '小白' }, res).ok, true);
});

test('name_animal: missing station plugin -> no interact call and verify false', async () => {
    const before = inv({ name_tag: 1 });
    const { ctx, calls } = makeCtx([before], ['未找到热加载插件 station（可用：vehicle）。']);
    const res = await husbandrySkills.name_animal.run(ctx, { animal: 'wolf', name: '小白' }, {});
    assert.equal(calls.length, 1);
    assert.equal(res.stationFailed, true);
    assert.equal(husbandrySkills.name_animal.verify(before, before,
        { animal: 'wolf', name: '小白' }, res).ok, false);
});

// ---------- shared rules ----------

test('tame/feed prechecks reject low health and nearby hostiles', () => {
    const lowTame = { ...inv({ bone: 2 }), health: 8 };
    assert.match(husbandrySkills.tame_animal.precheck({ animal: 'wolf' }, lowTame), /血量/);
    const hostileFeed = {
        ...inv({ carrot: 2 }),
        nearbyEntities: [{ name: 'creeper', type: 'hostile', dist: 4 }],
    };
    assert.match(husbandrySkills.feed_animal.precheck({ animal: 'pig' }, hostileFeed), /creeper/);
});
