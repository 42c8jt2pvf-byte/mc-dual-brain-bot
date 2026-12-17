// Farming / storage / crafting skill tests. The body is faked: getState returns
// scripted snapshots and bus.run records tool calls with scripted texts. Every
// verify case here is about refusing a text-only "success".

import test from 'node:test';
import assert from 'node:assert/strict';

import { farmingSkills } from '../skills/farming.mjs';
import { storageSkills } from '../skills/storage.mjs';
import { craftingSkills } from '../skills/crafting.mjs';

const inv = (obj) => ({ inventory: { ...obj } });

/** Fake body: getState replays snapshots, bus.run records calls + scripted replies. */
function makeCtx(states, replies = []) {
    let i = 0;
    const calls = [];
    const queue = [...replies];
    const ctx = {
        body: {
            getState: async () => states[Math.min(i++, states.length - 1)],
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

test('all skill groups expose typed, verifiable skills', () => {
    for (const group of [farmingSkills, storageSkills, craftingSkills]) {
        for (const [id, skill] of Object.entries(group)) {
            assert.equal(skill.id, id, `${id} id mismatch`);
            assert.equal(skill.schema.type, 'object', `${id} needs object schema`);
            assert.equal(typeof skill.verify, 'function', `${id} needs verify`);
        }
    }
});

// ---------- storage: chest ----------

test('chest deposit: text says stored but inventory did not change -> verify false', () => {
    const before = inv({ cobblestone: 64 });
    const after = inv({ cobblestone: 64 });
    const verdict = storageSkills.chest.verify(before, after,
        { action: 'deposit', item_name: 'cobblestone', count: 16 },
        { text: '已存入 16 个 cobblestone 到箱子（账本已更新）。' });
    assert.equal(verdict.ok, false);
});

test('chest withdraw: backpack +5 -> verify true', () => {
    const verdict = storageSkills.chest.verify(
        inv({ iron_ingot: 2 }),
        inv({ iron_ingot: 7 }),
        { action: 'withdraw', item_name: 'iron_ingot', count: 5 },
        { text: '已从箱子取出 5 个 iron_ingot（账本已更新）。' },
    );
    assert.equal(verdict.ok, true);
});

test('chest withdraw/deposit require item_name', () => {
    assert.match(storageSkills.chest.precheck({ action: 'withdraw' }), /item_name/);
    assert.equal(storageSkills.chest.precheck({ action: 'list' }), null);
});

// ---------- storage: store ----------

test('store: full chest falls through to the next known chest', async () => {
    const state = {
        ...inv({ cobblestone: 64, dirt: 4 }),
        knownChestsSummary: ['chest(1,64,2)', 'chest(5,64,2)'],
    };
    const { ctx, calls } = makeCtx([state], [
        'destination full，箱子已满',
        '已存入 64 个 cobblestone 到箱子（账本已更新）。',
    ]);
    const res = await storageSkills.store.run(ctx, { items: { cobblestone: 64 } }, {});
    assert.match(String(res.text), /destination full/);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].args.x, 1);
    assert.equal(calls[0].args.z, 2);
    assert.equal(calls[1].args.x, 5);
    assert.equal(calls[1].args.y, 64);
    // Bank only counts if something actually left the backpack.
    const verdict = storageSkills.store.verify(inv({ cobblestone: 64 }), inv({}), { items: { cobblestone: 64 } });
    assert.equal(verdict.ok, true);
    const fake = storageSkills.store.verify(inv({ cobblestone: 64 }), inv({ cobblestone: 64 }), { items: { cobblestone: 64 } });
    assert.equal(fake.ok, false);
});

test('store: all does not allow dumping seeds or tools', () => {
    assert.match(storageSkills.store.precheck({ items: { wheat_seeds: 'all' } }, inv({ wheat_seeds: 8 })), /all/);
    assert.match(storageSkills.store.precheck({ items: { diamond_pickaxe: 'all' } }, inv({ diamond_pickaxe: 1 })), /all/);
    assert.equal(storageSkills.store.precheck({ items: { cobblestone: 'all' } }, inv({ cobblestone: 8 })), null);
});

test('store rejects when the backpack has none of the listed items', () => {
    assert.match(storageSkills.store.precheck({ items: { cobblestone: 8 } }, inv({ dirt: 3 })), /没有/);
});

// ---------- storage: withdraw & organize ----------

test('withdraw lists first then withdraws, verify needs a real backpack gain', async () => {
    const before = inv({ iron_ingot: 0 });
    const after = inv({ iron_ingot: 5 });
    const { ctx, calls } = makeCtx([before, after], [
        '箱子 (1,64,2) 内容：iron_ingotx12（已记入基地仓库账本）。',
        '已从箱子取出 5 个 iron_ingot（账本已更新）。',
    ]);
    const res = await storageSkills.withdraw.run(ctx, { item_name: 'iron_ingot', count: 5 }, {});
    assert.equal(calls[0].name, 'chest_action');
    assert.equal(calls[0].args.action, 'list');
    assert.equal(calls[1].args.action, 'withdraw');
    assert.equal(res.text, '已从箱子取出 5 个 iron_ingot（账本已更新）。');
    assert.equal(storageSkills.withdraw.verify(before, after, { item_name: 'iron_ingot', count: 5 }, res).ok, true);
    assert.equal(storageSkills.withdraw.verify(before, before, { item_name: 'iron_ingot', count: 5 }, res).ok, false);
});

test('organize: plugin reports success but nothing left the backpack -> verify false', () => {
    const before = { ...inv({ cobblestone: 64, dirt: 5 }), freeSlots: 10 };
    const after = { ...inv({ cobblestone: 64, dirt: 5 }), freeSlots: 10 };
    const verdict = storageSkills.organize.verify(before, after, {}, { text: '已整理附近箱子，杂物已归档。' });
    assert.equal(verdict.ok, false);

    const packed = { ...inv({ cobblestone: 64, dirt: 5 }), freeSlots: 10 };
    const cleaned = { ...inv({ cobblestone: 3 }), freeSlots: 14 };
    assert.equal(storageSkills.organize.verify(packed, cleaned, {}, { text: '已整理附近箱子，杂物已归档。' }).ok, true);
});

test('organize calls the chest_organizer plugin with a radius', async () => {
    const { ctx, calls } = makeCtx([inv({ dirt: 5 })], ['已整理附近箱子，杂物已归档。']);
    await storageSkills.organize.run(ctx, { radius: 8 }, {});
    assert.equal(calls[0].name, 'use_plugin');
    assert.equal(calls[0].args.plugin_name, 'chest_organizer');
    assert.deepEqual(calls[0].args.params, { radius: 8 });
});

// ---------- farming: till_sow ----------

test('till_sow precheck rejects when there are no seeds', () => {
    const reason = farmingSkills.till_sow.precheck(
        { x: 1, y: 64, z: 1 },
        { ...inv({ iron_hoe: 1, dirt: 4 }), nearbyEntities: [] },
    );
    assert.match(reason, /种子/);
});

test('till_sow precheck rejects without a hoe and with a hostile nearby', () => {
    assert.match(farmingSkills.till_sow.precheck({ x: 1, y: 64, z: 1 }, inv({ wheat_seeds: 4 })), /锄头/);
    const hostile = {
        ...inv({ iron_hoe: 1, wheat_seeds: 4 }),
        nearbyEntities: [{ name: 'zombie', type: 'hostile', dist: 4 }],
    };
    assert.match(farmingSkills.till_sow.precheck({ x: 1, y: 64, z: 1 }, hostile), /zombie/);
    assert.equal(farmingSkills.till_sow.precheck({ x: 1, y: 64, z: 1 },
        { ...inv({ iron_hoe: 1, wheat_seeds: 4 }), nearbyEntities: [] }), null);
});

test('till_sow verify requires farmland/plant text that is not a failure', () => {
    const args = { x: 1, y: 64, z: 1 };
    assert.equal(farmingSkills.till_sow.verify(inv({}), inv({}), args,
        { text: '已在 (1,64,1) 耕地并种下 wheat_seeds。' }).ok, true);
    assert.equal(farmingSkills.till_sow.verify(inv({}), inv({}), args,
        { text: '背包里没有锄头（*_hoe），请先合成一把锄头再耕地。' }).ok, false);
});

// ---------- farming: harvest ----------

test('harvest falls back to collect_blocks when the plugin is missing', async () => {
    const before = inv({ wheat: 2, wheat_seeds: 10 });
    const after = inv({ wheat: 10, wheat_seeds: 8 });
    const { ctx, calls } = makeCtx([before, after], [
        '未找到热加载插件 wheat_bread_auto（可用：lure_and_breed, chest_organizer）。',
        '已采集 8 个 wheat',
        '已前往捡取 3 处附近掉落物。',
    ]);
    const res = await farmingSkills.harvest.run(ctx, { radius: 12 }, {});
    assert.equal(calls[0].args.plugin_name, 'wheat_bread_auto');
    assert.deepEqual(calls[0].args.params, { radius: 12 });
    assert.equal(calls[1].name, 'collect_blocks');
    assert.equal(calls[1].args.block_name, 'wheat');
    assert.equal(calls[2].name, 'pickup_nearby_items');
    assert.equal(res.fellBack, true);
    assert.equal(farmingSkills.harvest.verify(before, after, { radius: 12 }, res).ok, true);
});

test('harvest verify rejects when neither wheat nor seeds moved', () => {
    const same = inv({ wheat: 3, wheat_seeds: 5 });
    assert.equal(farmingSkills.harvest.verify(same, same, {}, { text: '插件 wheat_bread_auto 执行完成。' }).ok, false);
});

// ---------- farming: breed ----------

test('breed precheck needs the right food per animal', () => {
    assert.match(farmingSkills.breed.precheck({ animal: 'cow' }, inv({ carrot: 5 })), /小麦|wheat/);
    assert.equal(farmingSkills.breed.precheck({ animal: 'pig' }, inv({ carrot: 2 })), null);
    assert.equal(farmingSkills.breed.precheck({ animal: 'chicken' }, inv({ wheat_seeds: 3 })), null);
});

test('breed verify wants breeding text and calls lure_and_breed', async () => {
    const { ctx, calls } = makeCtx([inv({ wheat: 4 })], ['已配对 1 对牛并繁殖出 baby。']);
    const res = await farmingSkills.breed.run(ctx, { animal: 'cow' }, {});
    assert.equal(calls[0].args.plugin_name, 'lure_and_breed');
    assert.deepEqual(calls[0].args.params, { animal: 'cow' });
    assert.equal(farmingSkills.breed.verify(inv({}), inv({}), { animal: 'cow' }, res).ok, true);
});

// ---------- crafting: craft ----------

test('craft precheck rejects stick when there are no planks', () => {
    const reason = craftingSkills.craft.precheck({ item_name: 'stick', count: 4 }, inv({ oak_log: 3 }));
    assert.match(reason, /木板/);
});

test('craft precheck accepts enough planks and rejects missing torch coal', () => {
    assert.equal(craftingSkills.craft.precheck({ item_name: 'stick', count: 4 }, inv({ oak_planks: 2 })), null);
    const torch = craftingSkills.craft.precheck({ item_name: 'torch', count: 4 }, inv({ oak_planks: 4, stick: 1 }));
    assert.match(torch, /煤炭|coal/);
    assert.equal(craftingSkills.craft.precheck({ item_name: 'crafting_table', count: 1 }, inv({ oak_planks: 4 })), null);
});

test('craft verify accepts real inventory gain and rejects a negative delta', () => {
    const out = craftingSkills.craft.verify(inv({ oak_planks: 4 }), inv({ oak_planks: 2, stick: 4 }),
        { item_name: 'stick', count: 4 }, { text: '已成功合成 4 个 stick。' });
    assert.equal(out.ok, true);
    const negative = craftingSkills.craft.verify(inv({ stick: 4 }), inv({ stick: 2 }),
        { item_name: 'stick', count: 4 }, { text: '已成功合成 4 个 stick。' });
    assert.equal(negative.ok, false);
});

// ---------- crafting: smelt / clear_furnace / fuel_plan ----------

test('smelt precheck rejects an output item as input', () => {
    const reason = craftingSkills.smelt.precheck({ item_name: 'iron_ingot', count: 4 },
        inv({ iron_ingot: 8, coal: 4 }));
    assert.match(reason, /原料/);
    assert.match(reason, /iron_ingot/);
});

test('smelt precheck rejects a missing raw input and missing fuel', () => {
    assert.match(craftingSkills.smelt.precheck({ item_name: 'raw_iron' }, inv({ coal: 4 })), /没有原料/);
    const noFuel = { ...inv({ raw_iron: 4 }), furnace: { fuel: null } };
    assert.match(craftingSkills.smelt.precheck({ item_name: 'raw_iron' }, noFuel), /燃料/);
    assert.equal(craftingSkills.smelt.precheck({ item_name: 'raw_iron' },
        inv({ raw_iron: 4, coal: 1 })), null);
});

test('clear_furnace verify rejects "no output" text', () => {
    const verdict = craftingSkills.clear_furnace.verify(inv({}), inv({}), {},
        { text: '熔炉(1,64,2)：成品 空，输入 iron_ingotx3，燃料 空。暂时没有可取的成品。' });
    assert.equal(verdict.ok, false);
    assert.equal(craftingSkills.clear_furnace.verify(inv({}), inv({}), {},
        { text: '熔炉(1,64,2)：成品 iron_ingotx3，输入 空，燃料 coalx1。已取出成品：iron_ingotx3；剩余成品 空，输入 空。' }).ok, true);
});

test('fuel_plan: 8 raw_iron needs one coal', async () => {
    const { ctx } = makeCtx([inv({ coal: 3, oak_planks: 10 })]);
    const res = await craftingSkills.fuel_plan.run(ctx, { item_name: 'raw_iron', count: 8 });
    assert.match(res.text, /coal 1 个/);
    assert.match(res.text, /够/);
    assert.equal(craftingSkills.fuel_plan.verify(inv({}), inv({}), { item_name: 'raw_iron', count: 8 }, res).ok, true);
});
