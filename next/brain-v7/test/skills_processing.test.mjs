// processing 技能契约测试：合成链缺料、station 插件缺失、附魔假成功、
// 铁砧改名没有经验回读、喝药水没有减少等假成功路径必须被 verify 拒绝。

import test from 'node:test';
import assert from 'node:assert/strict';

import { processingSkills } from '../skills/processing.mjs';

function state(over = {}) {
    return {
        position: { x: 0, y: 64, z: 0 },
        health: 20,
        food: 20,
        freeSlots: 10,
        inventory: {},
        heldItem: 'air',
        env: { inWater: false, oxygen: 20, isRaining: false },
        nearbyEntities: [],
        ...over,
    };
}

function fakeCtx(handlers = {}, states = []) {
    const calls = [];
    let stateIndex = 0;
    return {
        calls,
        body: {
            async getState() {
                if (!states.length) return state();
                const value = states[Math.min(stateIndex, states.length - 1)];
                stateIndex += 1;
                return value;
            },
        },
        bus: {
            async run(name, args, opts) {
                calls.push({ name, args, opts });
                const handler = handlers[name];
                if (typeof handler === 'function') return handler(args, calls.length);
                if (Array.isArray(handler)) return handler.shift() || { text: '' };
                return { text: '' };
            },
        },
        log() {},
    };
}

test('craft_chain 从原木依次做木板、木棍再合成木镐', async () => {
    const before = state({ inventory: { oak_log: 4 } });
    const ctx = fakeCtx({
        craft_item: () => ({ text: '已成功合成。' }),
    }, [before]);
    const args = { item: 'wooden_pickaxe', count: 1 };

    assert.equal(processingSkills.craft_chain.precheck(args, before), null);
    const result = await processingSkills.craft_chain.run(ctx, args, {});
    assert.match(result.text, /合成链完成/);
    assert.deepEqual(
        ctx.calls.map(call => [call.args.item_name, call.args.count]),
        [['oak_planks', 2], ['stick', 1], ['wooden_pickaxe', 1]],
    );

    const after = state({ inventory: { oak_log: 4, wooden_pickaxe: 1 } });
    const verdict = processingSkills.craft_chain.verify(before, after, args, result);
    assert.equal(verdict.ok, true, verdict.reason);
    assert.match(verdict.reason, /wooden_pickaxe/);
});

test('craft_chain 缺料时拒绝，并说明还缺多少木板/原木', () => {
    const reason = processingSkills.craft_chain.precheck(
        { item: 'wooden_pickaxe', count: 1 },
        state({ inventory: { oak_log: 1 } }),
    );
    assert.match(String(reason), /材料不足/);
    assert.match(String(reason), /还缺/);
});

test('craft_chain 未知配方不编造拒绝，交给 body 判断', () => {
    assert.equal(processingSkills.craft_chain.precheck(
        { item: 'not_a_real_item', count: 1 },
        state({ inventory: { oak_log: 4 } }),
    ), null);
});

test('blast_furnace precheck 接受原料、拒绝成品', () => {
    assert.equal(processingSkills.blast_furnace.precheck(
        { item: 'raw_iron', count: 1 },
        state({ inventory: { raw_iron: 3 } }),
    ), null);
    assert.match(String(processingSkills.blast_furnace.precheck(
        { item: 'iron_ingot', count: 1 },
        state({ inventory: { iron_ingot: 3 } }),
    )), /已经是.*成品/);
});

test('blast_furnace 遇到 station 插件不存在时明确失败，verify 不通过', async () => {
    const ctx = fakeCtx({
        use_plugin: () => ({ text: '没有这个插件：station。可用：chest_organizer' }),
    });
    const args = { item: 'raw_iron', count: 1 };
    const result = await processingSkills.blast_furnace.run(ctx, args, {});
    assert.match(result.text, /station 不存在|没有这个插件/);
    assert.deepEqual(ctx.calls[0].args, {
        plugin_name: 'station',
        params: { kind: 'blast_furnace', action: 'smelt', item: 'raw_iron', count: 1 },
    });

    const before = state({ inventory: { raw_iron: 1 } });
    const verdict = processingSkills.blast_furnace.verify(before, before, args, result);
    assert.equal(verdict.ok, false);
    assert.match(verdict.reason, /iron_ingot/);
});

test('blast_furnace 只在铁锭真实增加时通过', async () => {
    const ctx = fakeCtx({
        use_plugin: () => ({ text: '高炉：raw_iron x1 → iron_ingot x1' }),
    });
    const args = { item: 'raw_iron', count: 1 };
    const result = await processingSkills.blast_furnace.run(ctx, args, {});
    const before = state({ inventory: { raw_iron: 2, iron_ingot: 0 } });
    const after = state({ inventory: { raw_iron: 1, iron_ingot: 1 } });
    const verdict = processingSkills.blast_furnace.verify(before, after, args, result);
    assert.equal(verdict.ok, true, verdict.reason);
});

test('smoker 用 cooked_* 增量验收', () => {
    assert.equal(processingSkills.smoker.precheck(
        { item: 'beef', count: 1 },
        state({ inventory: { beef: 2 } }),
    ), null);
    assert.match(String(processingSkills.smoker.precheck(
        { item: 'cooked_beef', count: 1 },
        state({ inventory: { cooked_beef: 2 } }),
    )), /已经是.*成品/);
    const before = state({ inventory: { beef: 1 } });
    const after = state({ inventory: { beef: 1, cooked_beef: 1 } });
    const verdict = processingSkills.smoker.verify(before, after, { item: 'beef' }, { text: '烟熏炉完成' });
    assert.equal(verdict.ok, true, verdict.reason);
    const fake = processingSkills.smoker.verify(before, before, { item: 'beef' }, { text: '烟熏炉完成' });
    assert.equal(fake.ok, false);
});

test('enchant 假成功：文本说附魔成功但青金石没少 → false', () => {
    const before = state({ inventory: { diamond_sword: 1, lapis_lazuli: 3 } });
    const after = state({ inventory: { diamond_sword: 1, lapis_lazuli: 3 } });
    const verdict = processingSkills.enchant.verify(before, after, { item: 'diamond_sword' }, {
        text: '附魔台：diamond_sword 获得 efficiency III；青金石 3→3；经验等级 30→27',
    });
    assert.equal(verdict.ok, false);
    assert.match(verdict.reason, /青金石没有减少/);
});

test('enchant 青金石减少且文本含附魔名时通过', () => {
    const before = state({ inventory: { diamond_sword: 1, lapis_lazuli: 3 } });
    const after = state({ inventory: { diamond_sword: 1, lapis_lazuli: 0 } });
    const verdict = processingSkills.enchant.verify(before, after, { item: 'diamond_sword' }, {
        text: '附魔台：diamond_sword 获得 效率 IV；青金石 3→0；经验等级 30→27',
    });
    assert.equal(verdict.ok, true, verdict.reason);
});

test('anvil_rename 经验/材料都没变化时 reason 注明未回读', () => {
    const before = state({ inventory: { diamond_sword: 1 } });
    const after = state({ inventory: { diamond_sword: 1 } });
    const verdict = processingSkills.anvil_rename.verify(before, after, {
        item: 'diamond_sword', name: '神剑',
    }, {
        text: '铁砧改名：diamond_sword → 神剑；名字未回读；经验等级 30→30',
    });
    assert.equal(verdict.ok, false);
    assert.match(verdict.reason, /未回读/);
});

test('anvil_rename 文本含新名字且经验下降时通过', () => {
    const before = state({ inventory: { diamond_sword: 1 }, experience: { level: 30 } });
    const after = state({ inventory: { diamond_sword: 1 }, experience: { level: 28 } });
    const verdict = processingSkills.anvil_rename.verify(before, after, {
        item: 'diamond_sword', name: '神剑',
    }, {
        text: '铁砧改名：diamond_sword → 神剑；回读名字「神剑」；经验等级 30→28',
    });
    assert.equal(verdict.ok, true, verdict.reason);
});

test('anvil_repair 只信「修好」文本时拒绝，材料减少才通过', () => {
    const before = state({ inventory: { diamond_pickaxe: 1, iron_ingot: 3 } });
    const after = state({ inventory: { diamond_pickaxe: 1, iron_ingot: 3 } });
    const fake = processingSkills.anvil_repair.verify(before, after, {
        item: 'diamond_pickaxe', material: 'iron_ingot',
    }, { text: '铁砧修复：已修好' });
    assert.equal(fake.ok, false);
    assert.match(fake.reason, /没有耐久回读或材料/);

    const repaired = state({ inventory: { diamond_pickaxe: 1, iron_ingot: 2 } });
    const real = processingSkills.anvil_repair.verify(before, repaired, {
        item: 'diamond_pickaxe', material: 'iron_ingot',
    }, { text: '铁砧修复：已修好' });
    assert.equal(real.ok, true, real.reason);
});

test('grindstone 需要「移除附魔」文本；经验不可回读时物品仍在即可', () => {
    const before = state({ inventory: { diamond_sword: 1 } });
    const after = state({ inventory: { diamond_sword: 1 } });
    const ok = processingSkills.grindstone.verify(before, after, { item: 'diamond_sword' }, {
        text: '移除附魔：diamond_sword；经验等级 30→37',
    });
    assert.equal(ok.ok, true, ok.reason);
    const fake = processingSkills.grindstone.verify(before, before, { item: 'diamond_sword' }, {
        text: '砂轮操作完成',
    });
    assert.equal(fake.ok, false);
});

test('drink_potion 药水没少 → false；减少且有 effects → true', () => {
    const before = state({ inventory: { potion: 1 }, effects: [] });
    const same = state({ inventory: { potion: 1 }, effects: [] });
    const fake = processingSkills.drink_potion.verify(before, same, { potion: 'potion' }, {
        text: '饮下药水：potion（剩余 1）',
    });
    assert.equal(fake.ok, false);
    assert.match(fake.reason, /药水没有减少/);

    const after = state({ inventory: { potion: 0 }, effects: ['speed'] });
    const real = processingSkills.drink_potion.verify(before, after, { potion: 'potion' }, {
        text: '饮下药水：potion（剩余 0，本次 -1）',
    });
    assert.equal(real.ok, true, real.reason);
});

test('brew 需要原料减少且文本含效果', () => {
    const before = state({ inventory: { potion: 3, nether_wart: 2 } });
    const after = state({ inventory: { potion: 3, nether_wart: 1 } });
    const ok = processingSkills.brew.verify(before, after, { potion: 'potion', ingredient: 'nether_wart' }, {
        text: '酿造台：药水效果 strength minecraft:strength',
    });
    assert.equal(ok.ok, true, ok.reason);
    const fake = processingSkills.brew.verify(before, before, { potion: 'potion', ingredient: 'nether_wart' }, {
        text: '酿造完成',
    });
    assert.equal(fake.ok, false);
});

test('cauldron fill 验水桶变空桶', () => {
    const before = state({ inventory: { water_bucket: 1 } });
    const after = state({ inventory: { bucket: 1 } });
    const verdict = processingSkills.cauldron.verify(before, after, {
        action: 'fill', x: 0, y: 64, z: 0,
    }, { text: '炼药锅 fill（手持 water_bucket）：已右键' });
    assert.equal(verdict.ok, true, verdict.reason);
});
