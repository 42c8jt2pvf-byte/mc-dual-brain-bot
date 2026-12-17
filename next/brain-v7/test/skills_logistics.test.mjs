// 容器物流/维度探索技能测试。body 用假的：
// getState 按顺序回放快照，bus.run 记录调用并返回脚本化文本。
// 重点验证「文本说成功但世界没变」必须判 false。

import test from 'node:test';
import assert from 'node:assert/strict';

import { logisticsSkills } from '../skills/logistics.mjs';

const inv = (obj, extra = {}) => ({ inventory: { ...obj }, ...extra });

function makeCtx(states = [inv({})], replies = []) {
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

test('logistics exposes all 15 typed, verifiable skills', () => {
    const ids = Object.keys(logisticsSkills);
    assert.equal(ids.length, 15);
    for (const [id, skill] of Object.entries(logisticsSkills)) {
        assert.equal(skill.id, id, `${id} id mismatch`);
        assert.equal(skill.schema.type, 'object', `${id} needs object schema`);
        assert.equal(typeof skill.verify, 'function', `${id} needs verify`);
    }
});

// ---------- shulker box / ender chest ----------

test('shulker deposit: text says stored but backpack unchanged -> verify false', () => {
    const before = inv({ cobblestone: 64 });
    const verdict = logisticsSkills.shulker_box.verify(before, before,
        { action: 'deposit', item: 'cobblestone', count: 16 },
        { text: '已存入 16 个 cobblestone 到容器 (1,64,2)。' });
    assert.equal(verdict.ok, false);
});

test('shulker withdraw needs a real backpack gain; list needs non-empty text', () => {
    assert.equal(logisticsSkills.shulker_box.verify(
        inv({ iron_ingot: 2 }), inv({ iron_ingot: 7 }),
        { action: 'withdraw', item: 'iron_ingot', count: 5 },
        { text: '已从容器 (1,64,2) 取出 5 个 iron_ingot。' },
    ).ok, true);
    assert.equal(logisticsSkills.shulker_box.verify(
        inv({ iron_ingot: 2 }), inv({ iron_ingot: 2 }),
        { action: 'withdraw', item: 'iron_ingot', count: 5 },
        { text: '已从容器 (1,64,2) 取出 5 个 iron_ingot。' },
    ).ok, false);
    assert.equal(logisticsSkills.shulker_box.verify(inv({}), inv({}),
        { action: 'list' }, { text: '容器 (1,64,2) [shulker_box] 内容：iron_ingotx12。' }).ok, true);
    assert.equal(logisticsSkills.shulker_box.verify(inv({}), inv({}),
        { action: 'list' }, { text: '' }).ok, false);
});

test('shulker_box run dispatches use_plugin container with kind/action/coords', async () => {
    const { ctx, calls } = makeCtx([inv({})], ['已存入 8 个 cobblestone 到容器 (1,64,2)。']);
    const res = await logisticsSkills.shulker_box.run(ctx,
        { action: 'deposit', item: 'cobblestone', count: 8, x: 1, y: 64, z: 2 }, {});
    assert.equal(calls.length, 1);
    assert.equal(calls[0].name, 'use_plugin');
    assert.equal(calls[0].args.plugin_name, 'container');
    assert.deepEqual(calls[0].args.params, {
        kind: 'shulker_box', action: 'deposit', count: 8, x: 1, y: 64, z: 2, item: 'cobblestone',
    });
    assert.match(res.text, /已存入 8 个 cobblestone/);
    assert.match(logisticsSkills.shulker_box.precheck({ action: 'withdraw' }), /item/);
});

test('ender chest deposit/withdraw verify follows the backpack delta', () => {
    assert.equal(logisticsSkills.ender_chest.verify(
        inv({ diamond: 5 }), inv({ diamond: 2 }),
        { action: 'deposit', item: 'diamond', count: 3 },
        { text: '已存入 3 个 diamond 到容器 (0,64,0)。' },
    ).ok, true);
    assert.equal(logisticsSkills.ender_chest.verify(
        inv({ diamond: 5 }), inv({ diamond: 5 }),
        { action: 'deposit', item: 'diamond', count: 3 },
        { text: '已存入 3 个 diamond 到容器 (0,64,0)。' },
    ).ok, false);
});

// ---------- hopper / dropper / dispenser ----------

test('hopper transfer: in means backpack -N, out means backpack +N', () => {
    assert.equal(logisticsSkills.hopper_transfer.verify(
        inv({ iron_ingot: 10 }), inv({ iron_ingot: 4 }),
        { item: 'iron_ingot', count: 6, direction: 'in' },
        { text: '已把 6 个 iron_ingot 存入漏斗 (1,64,2)。' },
    ).ok, true);
    assert.equal(logisticsSkills.hopper_transfer.verify(
        inv({ iron_ingot: 1 }), inv({ iron_ingot: 4 }),
        { item: 'iron_ingot', count: 3, direction: 'out' },
        { text: '已从漏斗 (1,64,2) 取出 3 个 iron_ingot。' },
    ).ok, true);
    assert.equal(logisticsSkills.hopper_transfer.verify(
        inv({ iron_ingot: 4 }), inv({ iron_ingot: 4 }),
        { item: 'iron_ingot', count: 3, direction: 'out' },
        { text: '已从漏斗 (1,64,2) 取出 3 个 iron_ingot。' },
    ).ok, false);
});

test('dropper transfer dispatches kind dropper and verify rejects fake success', async () => {
    const { ctx, calls } = makeCtx([inv({})], ['已把 2 个 cobblestone 存入投掷器 (3,64,4)。']);
    await logisticsSkills.dropper_transfer.run(ctx,
        { x: 3, y: 64, z: 4, item: 'cobblestone', count: 2, direction: 'in' }, {});
    assert.equal(calls[0].args.params.kind, 'dropper');
    assert.equal(calls[0].args.params.action, 'transfer');
    assert.equal(calls[0].args.params.direction, 'in');
    assert.equal(logisticsSkills.dropper_transfer.verify(
        inv({ cobblestone: 8 }), inv({ cobblestone: 8 }),
        { item: 'cobblestone', count: 2, direction: 'in' },
        { text: '已把 2 个 cobblestone 存入投掷器 (3,64,4)。' },
    ).ok, false);
});

test('dispenser_use verify requires the item to actually leave the backpack', async () => {
    const { ctx, calls } = makeCtx([inv({})], ['已启动发射器 (5,64,5)，放入并发射 1 个 arrow。']);
    await logisticsSkills.dispenser_use.run(ctx, { x: 5, y: 64, z: 5, item: 'arrow', count: 1 }, {});
    assert.equal(calls[0].args.params.kind, 'dispenser');
    assert.equal(calls[0].args.params.action, 'dispense');
    assert.equal(logisticsSkills.dispenser_use.verify(
        inv({ arrow: 16 }), inv({ arrow: 15 }),
        { item: 'arrow', count: 1 }, { text: '已启动发射器 (5,64,5)。' },
    ).ok, true);
    assert.equal(logisticsSkills.dispenser_use.verify(
        inv({ arrow: 16 }), inv({ arrow: 16 }),
        { item: 'arrow', count: 1 }, { text: '已启动发射器 (5,64,5)。' },
    ).ok, false);
});

// ---------- item sort ----------

test('item_sort falls back to chest_organizer when the container plugin is missing', async () => {
    const { ctx, calls } = makeCtx([inv({ dirt: 5 })], [
        '未找到热加载插件 container（可用：chest_organizer）。',
        '已整理附近箱子，杂物已归档。',
    ]);
    const res = await logisticsSkills.item_sort.run(ctx, { radius: 10 }, {});
    assert.equal(calls.length, 2);
    assert.equal(calls[0].args.plugin_name, 'container');
    assert.deepEqual(calls[0].args.params, { kind: 'sort', action: 'sort', radius: 10 });
    assert.equal(calls[1].args.plugin_name, 'chest_organizer');
    assert.deepEqual(calls[1].args.params, { radius: 10 });
    assert.equal(res.fellBack, true);
    assert.match(res.text, /回退 chest_organizer/);
});

test('item_sort verify needs free slots up or items gone', () => {
    const before = { ...inv({ cobblestone: 64, dirt: 5 }), freeSlots: 10 };
    assert.equal(logisticsSkills.item_sort.verify(before, before,
        { radius: 8 }, { text: '已整理容器 (1,64,2)：存入 2 组共 69 件杂物。' }).ok, false);
    const cleaned = inv({ cobblestone: 3 }), after = { ...cleaned, freeSlots: 14 };
    assert.equal(logisticsSkills.item_sort.verify(before, after, { radius: 8 },
        { text: '已整理容器 (1,64,2)：存入 2 组共 66 件杂物。' }).ok, true);
});

// ---------- boat / minecart ----------

test('boat_travel dispatches travel params and verify rejects a tiny displacement', async () => {
    const { ctx, calls } = makeCtx([inv({})], ['驾驶船超时（20 秒），距目标 40.0 格。']);
    await logisticsSkills.boat_travel.run(ctx, { x: 100, y: 64, z: 0, place: true }, {});
    assert.deepEqual(calls[0].args.params, {
        kind: 'boat', action: 'travel', place: true, x: 100, y: 64, z: 0,
    });
    const before = { ...inv({}), position: { x: 0, y: 64, z: 0 } };
    const after = { ...inv({}), position: { x: 10, y: 64, z: 0 } };
    assert.equal(logisticsSkills.boat_travel.verify(before, after, { x: 100, y: 64, z: 0 },
        { text: '驾驶船超时（20 秒），距目标 40.0 格。' }).ok, false);
    const far = { ...inv({}), position: { x: 30, y: 64, z: 0 } };
    assert.equal(logisticsSkills.boat_travel.verify(before, far, { x: 100, y: 64, z: 0 },
        { text: '驾驶船超时（20 秒），距目标 40.0 格。' }).ok, true);
    assert.equal(logisticsSkills.boat_travel.verify(before, before, { x: 100, y: 64, z: 0 },
        { text: '已到达 (100,64,0) 附近。' }).ok, true);
});

test('minecart_travel verify uses a lower real-displacement threshold', () => {
    const before = { ...inv({}), position: { x: 0, y: 64, z: 0 } };
    const after = { ...inv({}), position: { x: 10, y: 64, z: 0 } };
    assert.equal(logisticsSkills.minecart_travel.verify(before, after, { x: 30, y: 64, z: 0 },
        { text: '驾驶矿车超时。' }).ok, true);
    const barely = { ...inv({}), position: { x: 2, y: 64, z: 0 } };
    assert.equal(logisticsSkills.minecart_travel.verify(before, barely, { x: 30, y: 64, z: 0 },
        { text: '驾驶矿车超时。' }).ok, false);
});

// ---------- portals ----------

test('nether_portal lights the frame first, then calls the portal plugin', async () => {
    const { ctx, calls } = makeCtx([inv({ flint_and_steel: 1 })], [
        '已对 (0,64,0) 的 obsidian 执行右键交互（手持 flint_and_steel）。',
        '已走到下界传送门 (0,64,0)，但 15 秒内维度没有变化（仍是 minecraft:overworld）',
    ]);
    const res = await logisticsSkills.nether_portal.run(ctx, { x: 0, y: 64, z: 0, light: true }, {});
    assert.equal(calls.length, 2);
    assert.equal(calls[0].name, 'use_on_block');
    assert.equal(calls[0].args.item_name, 'flint_and_steel');
    assert.equal(calls[1].name, 'use_plugin');
    assert.equal(calls[1].args.plugin_name, 'portal');
    assert.equal(calls[1].args.params.kind, 'nether');
    assert.match(res.ignite, /flint_and_steel/);
    const before = { ...inv({}), env: { dimension: 'minecraft:overworld' } };
    assert.equal(logisticsSkills.nether_portal.verify(before, before,
        { x: 0, y: 64, z: 0 }, { text: res.text }).ok, false);
});

test('nether_portal precheck rejects light=true without flint_and_steel', () => {
    const reason = logisticsSkills.nether_portal.precheck({ light: true }, inv({ bread: 1 }));
    assert.match(reason, /flint_and_steel/);
    assert.match(reason, /打火石/);
    assert.equal(logisticsSkills.nether_portal.precheck({ light: true }, inv({ flint_and_steel: 1 })), null);
});

test('portal verify accepts a real dimension change even with failure-looking text', () => {
    const before = { ...inv({}), env: { dimension: 'minecraft:overworld' } };
    const after = { ...inv({}), env: { dimension: 'minecraft:the_nether' } };
    assert.equal(logisticsSkills.nether_portal.verify(before, after, {},
        { text: '维度没有变化（过渡中）' }).ok, true);
    assert.equal(logisticsSkills.nether_portal.verify(before, before, {},
        { text: '没有进入下界' }).ok, false);
    assert.equal(logisticsSkills.end_portal.verify(before, { ...inv({}), env: { dimension: 'minecraft:the_end' } }, {},
        { text: '已进入末地（维度 minecraft:the_end）。' }).ok, true);
    assert.equal(logisticsSkills.end_portal.verify(before, before, {},
        { text: '15 秒内维度没有变化。' }).ok, false);
});

// ---------- respawn anchor ----------

test('respawn_anchor charges once per glowstone and verify needs a real decrease', async () => {
    const before = inv({ glowstone: 2 });
    const { ctx, calls } = makeCtx([before], ['已充能 1 格。', '已充能 2 格。']);
    await logisticsSkills.respawn_anchor.run(ctx, { x: 2, y: 64, z: 2, charge: 2 }, {});
    assert.equal(calls.length, 2);
    assert.equal(calls[0].name, 'use_on_block');
    assert.equal(calls[0].args.item_name, 'glowstone');
    assert.equal(logisticsSkills.respawn_anchor.verify(before, inv({ glowstone: 0 }),
        { x: 2, y: 64, z: 2, charge: 2 }, { text: '已充能 2 格。' }).ok, true);
    assert.equal(logisticsSkills.respawn_anchor.verify(before, before,
        { x: 2, y: 64, z: 2, charge: 2 }, { text: '已充能 2 格。' }).ok, false);
    assert.match(logisticsSkills.respawn_anchor.precheck({ x: 0, y: 64, z: 0 }, inv({})), /glowstone/);
});

// ---------- villager ----------

test('villager_trade lists, picks the matching trade, then trades; verify needs backpack change', async () => {
    const before = inv({ emerald: 10, bread: 0 });
    const after = inv({ emerald: 6, bread: 12 });
    const { ctx, calls } = makeCtx([before, after], [
        '村民交易列表：\n[0] emeraldx2 -> breadx6\n[1] wheatx20 -> emeraldx1',
        '已完成村民第 0 项交易 2 次。',
    ]);
    const res = await logisticsSkills.villager_trade.run(ctx, { item: 'bread', count: 2 }, {});
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0].args, { action: 'list' });
    assert.deepEqual(calls[1].args, { action: 'trade', trade_index: 0, count: 2 });
    assert.match(res.text, /已完成村民第 0 项交易/);
    assert.equal(logisticsSkills.villager_trade.verify(before, after, { item: 'bread', count: 2 }, res).ok, true);
    assert.equal(logisticsSkills.villager_trade.verify(before, before, { item: 'bread', count: 2 }, res).ok, false);
});

test('villager_trade refuses an item the villager does not trade', async () => {
    const { ctx, calls } = makeCtx([inv({})], [
        '村民交易列表：\n[0] emeraldx2 -> breadx6',
    ]);
    const res = await logisticsSkills.villager_trade.run(ctx, { item: 'diamond', count: 1 }, {});
    assert.equal(calls.length, 1, 'no trade call when the item is absent');
    assert.match(res.text, /没有/);
    assert.match(res.text, /diamond/);
});

// ---------- lead / map / book ----------

test('lead_pet precheck and verify follow lead count or explicit 拴住 text', async () => {
    assert.match(logisticsSkills.lead_pet.precheck({ animal: 'cow' }, inv({})), /lead/);
    assert.equal(logisticsSkills.lead_pet.precheck({ animal: 'cow' }, inv({ lead: 1 })), null);
    const { ctx, calls } = makeCtx([inv({ lead: 1 })], ['已与附近的 cow 交互（使用 lead）。']);
    await logisticsSkills.lead_pet.run(ctx, { animal: 'cow' }, {});
    assert.deepEqual(calls[0].args, { entity_type: 'cow', item_name: 'lead' });
    assert.equal(logisticsSkills.lead_pet.verify(inv({ lead: 1 }), inv({ lead: 0 }),
        { animal: 'cow' }, { text: '已与附近的 cow 交互（使用 lead）。' }).ok, true);
    assert.equal(logisticsSkills.lead_pet.verify(inv({ lead: 1 }), inv({ lead: 1 }),
        { animal: 'cow' }, { text: '已与附近的 cow 交互（使用 lead）。' }).ok, false);
});

test('map_create calls station cartography and verify needs a map gain', async () => {
    const { ctx, calls } = makeCtx([inv({ paper: 3 })], ['已在制图台创建空地图。']);
    await logisticsSkills.map_create.run(ctx, { x: 1, y: 64, z: 1 }, {});
    assert.equal(calls[0].args.plugin_name, 'station');
    assert.deepEqual(calls[0].args.params, { kind: 'cartography', action: 'create', x: 1, y: 64, z: 1 });
    assert.equal(logisticsSkills.map_create.verify(inv({ map: 0 }), inv({ map: 1 }),
        {}, { text: '已在制图台创建空地图。' }).ok, true);
    assert.equal(logisticsSkills.map_create.verify(inv({ map: 1 }), inv({ map: 1 }),
        {}, { text: '已在制图台创建空地图。' }).ok, false);
    assert.equal(logisticsSkills.map_create.verify(inv({ filled_map: 1 }), inv({ filled_map: 2 }),
        {}, { text: '已补全地图。' }).ok, true);
});

test('book_write is unsupported: no body call, run says unsupported, verify false', async () => {
    const { ctx, calls } = makeCtx([inv({ book: 1, feather: 1 })]);
    const res = await logisticsSkills.book_write.run(ctx, { title: '基地日记', author: 'DaFeiYu' }, {});
    assert.equal(calls.length, 0, 'book_write must not call any body tool');
    assert.equal(res.unsupported, true);
    assert.match(res.text, /成书/);
    assert.match(res.text, /告示牌|聊天/);
    const verdict = logisticsSkills.book_write.verify(inv({ book: 1 }), inv({ book: 1 }), { title: '基地日记' }, res);
    assert.equal(verdict.ok, false);
    assert.match(verdict.reason, /告示牌|聊天/);
});
