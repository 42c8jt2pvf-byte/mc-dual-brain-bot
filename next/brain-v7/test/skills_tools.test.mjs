import test from 'node:test';
import assert from 'node:assert/strict';
import { toolSkills } from '../skills/tools.mjs';

/** fake body/bus：getState 返回当前快照，bus.run 记录并回一段中文文本 */
function makeCtx(state, { reply } = {}) {
    const calls = [];
    const ctx = {
        body: {
            async getState() {
                return state;
            },
        },
        bus: {
            async run(name, args) {
                calls.push({ name, ...args });
                const text = reply ? reply(name, args) : `已装备 ${args.item_name}。`;
                return { text };
            },
        },
        log() {},
    };
    return { ctx, calls };
}

function baseState(patch = {}) {
    return {
        position: { x: 0, y: 64, z: 0 },
        health: 20,
        food: 20,
        freeSlots: 20,
        inventory: {},
        heldItem: 'empty',
        toolDurability: [],
        armor: [],
        nearbyEntities: [],
        env: { inWater: false, oxygen: 20 },
        ...patch,
    };
}

test('auto_tool mine iron_ore 选最高等级的镐并真的调用 equip_item', async () => {
    const before = baseState({
        inventory: { stone_pickaxe: 1, iron_pickaxe: 1 },
        heldItem: 'stone_pickaxe',
        toolDurability: ['stone_pickaxe:80%', 'iron_pickaxe:90%'],
    });
    const after = { ...before, heldItem: 'iron_pickaxe' };
    const { ctx, calls } = makeCtx(before);
    const skill = toolSkills.auto_tool;
    const args = { purpose: 'mine', block_name: 'iron_ore' };

    assert.equal(skill.precheck(args, before), null);
    const out = await skill.run(ctx, args, {});
    assert.equal(calls.length, 1);
    assert.equal(calls[0].name, 'equip_item');
    assert.equal(calls[0].item_name, 'iron_pickaxe');
    assert.equal(calls[0].destination, 'hand');
    assert.match(out.text, /iron_pickaxe/);
    assert.match(out.text, /tier 3/);

    const verdict = skill.verify(before, after, args, out);
    assert.equal(verdict.ok, true, verdict.reason);
});

test('auto_tool mine diamond_ore 只有石镐：拒绝并建议铁镐，不碰装备', async () => {
    const before = baseState({
        inventory: { stone_pickaxe: 1 },
        heldItem: 'stone_pickaxe',
        toolDurability: ['stone_pickaxe:80%'],
    });
    const { ctx, calls } = makeCtx(before);
    const skill = toolSkills.auto_tool;
    const args = { purpose: 'mine', block_name: 'diamond_ore' };

    const pre = skill.precheck(args, before);
    assert.equal(typeof pre, 'string');
    assert.match(pre, /铁镐/);

    const out = await skill.run(ctx, args, {});
    assert.equal(calls.length, 0, '等级不够时不能调用 equip_item');
    assert.match(out.text, /铁镐/);
    assert.match(out.text, /diamond_ore/);
    assert.equal(skill.verify(before, before, args, out).ok, false);
});

test('auto_tool combat 有铁剑和钻石斧时选铁剑（剑优先于斧）', async () => {
    const before = baseState({
        inventory: { iron_sword: 1, diamond_axe: 1 },
        heldItem: 'diamond_axe',
        toolDurability: ['iron_sword:95%', 'diamond_axe:95%'],
    });
    const after = { ...before, heldItem: 'iron_sword' };
    const { ctx, calls } = makeCtx(before);
    const skill = toolSkills.auto_tool;
    const args = { purpose: 'combat', entity_type: 'zombie' };

    assert.equal(skill.precheck(args, before), null);
    const out = await skill.run(ctx, args, {});
    assert.equal(calls.length, 1);
    assert.equal(calls[0].item_name, 'iron_sword');
    assert.equal(calls[0].destination, 'hand');
    assert.equal(skill.verify(before, after, args, out).ok, true);
});

test('auto_tool combat 遇 creeper：不换武器，建议 flee', async () => {
    const before = baseState({
        inventory: { iron_sword: 1 },
        heldItem: 'iron_sword',
        nearbyEntities: [{ name: 'creeper', type: 'hostile', dist: 4 }],
    });
    const { ctx, calls } = makeCtx(before);
    const skill = toolSkills.auto_tool;
    const args = { purpose: 'combat', entity_type: 'creeper' };

    const pre = skill.precheck(args, before);
    assert.equal(typeof pre, 'string');
    assert.match(pre, /flee|拉开/);

    const out = await skill.run(ctx, args, {});
    assert.equal(calls.length, 0);
    assert.match(out.text, /creeper/);
    assert.equal(skill.verify(before, before, args, out).ok, false);
});

test('equip verify 不吃「已装备」文本：heldItem 没变就是失败', () => {
    const before = baseState({ inventory: { iron_pickaxe: 1 }, heldItem: 'stone_pickaxe' });
    const after = { ...before }; // 文本说成功，但手上没换
    const skill = toolSkills.equip;
    const args = { item_name: 'iron_pickaxe', destination: 'hand' };
    const verdict = skill.verify(before, after, args, { text: '已装备 iron_pickaxe。' });
    assert.equal(verdict.ok, false);
    assert.match(verdict.reason, /stone_pickaxe/);
});

test('equip 拿起物品后 heldItem 变了才算成功；前置条件缺物品会拒绝', async () => {
    const before = baseState({ inventory: { iron_pickaxe: 1 }, heldItem: 'stone_pickaxe' });
    const after = { ...before, heldItem: 'iron_pickaxe' };
    const { ctx, calls } = makeCtx(before);
    const skill = toolSkills.equip;
    const args = { item_name: 'iron_pickaxe' };

    assert.equal(skill.precheck(args, before), null);
    assert.match(String(skill.precheck({ item_name: 'diamond_pickaxe' }, before)), /没有/);

    const out = await skill.run(ctx, args, {});
    assert.equal(calls[0].item_name, 'iron_pickaxe');
    assert.equal(calls[0].destination, 'hand');
    assert.equal(skill.verify(before, after, args, out).ok, true);
});

test('armor 四槽各穿最好的，已有钻石的部位不降级成铁', async () => {
    const before = baseState({
        inventory: {
            diamond_helmet: 1, iron_helmet: 1,
            diamond_chestplate: 1, iron_chestplate: 1,
            iron_leggings: 1, chainmail_leggings: 1,
            iron_boots: 1, leather_boots: 1,
        },
        armor: ['diamond_helmet'],
    });
    const after = {
        ...before,
        armor: ['diamond_helmet', 'diamond_chestplate', 'iron_leggings', 'iron_boots'],
    };
    const { ctx, calls } = makeCtx(before);
    const skill = toolSkills.armor;

    const out = await skill.run(ctx, {}, {});
    const slots = calls.map(c => c.destination).sort();
    assert.deepEqual(slots, ['feet', 'legs', 'torso'], '头已经是钻石，不能再装一次/换成铁');
    assert.ok(calls.every(c => c.name === 'equip_item'));
    assert.equal(calls.find(c => c.destination === 'torso').item_name, 'diamond_chestplate');
    assert.equal(calls.find(c => c.destination === 'legs').item_name, 'iron_leggings');
    assert.equal(calls.find(c => c.destination === 'feet').item_name, 'iron_boots');

    const verdict = skill.verify(before, after, {}, out);
    assert.equal(verdict.ok, true, verdict.reason);
});

test('armor 没有 body 护甲回读时：文本成功且背包数量不变才算过，并注明未回读', async () => {
    const before = baseState({ inventory: { iron_chestplate: 1 }, armor: undefined });
    const after = baseState({ inventory: { iron_chestplate: 1 }, armor: undefined });
    const { ctx, calls } = makeCtx(before);
    const skill = toolSkills.armor;

    const out = await skill.run(ctx, {}, {});
    assert.equal(calls.length, 1);
    const verdict = skill.verify(before, after, {}, out);
    assert.equal(verdict.ok, true, verdict.reason);
    assert.match(verdict.reason, /未回读护甲槽/);
});

test('auto_tool 跳过快坏了的工具，用低一级但还能用的', async () => {
    const before = baseState({
        inventory: { iron_pickaxe: 1, stone_pickaxe: 1 },
        heldItem: 'empty',
        toolDurability: ['iron_pickaxe:3%', 'stone_pickaxe:70%'],
    });
    const { ctx, calls } = makeCtx(before);
    const out = await toolSkills.auto_tool.run(ctx, { purpose: 'mine', block_name: 'stone' }, {});
    assert.equal(calls[0].item_name, 'stone_pickaxe');
    assert.match(out.text, /耐久/);
});

test('auto_tool eat 把食物拿到手上', async () => {
    const before = baseState({ inventory: { cooked_beef: 2, apple: 3 }, food: 10 });
    const { ctx, calls } = makeCtx(before);
    const out = await toolSkills.auto_tool.run(ctx, { purpose: 'eat' }, {});
    assert.equal(calls.length, 1);
    assert.equal(calls[0].item_name, 'cooked_beef');
    assert.equal(calls[0].destination, 'hand');
    assert.match(out.text, /cooked_beef/);
});

test('tool_report 只读并输出 tier 信息', async () => {
    const state = baseState({
        inventory: { iron_pickaxe: 1, stone_axe: 1, diamond_sword: 1, iron_chestplate: 1 },
        heldItem: 'iron_pickaxe',
        toolDurability: ['iron_pickaxe:64%'],
        armor: ['diamond_helmet'],
    });
    const { ctx, calls } = makeCtx(state);
    const skill = toolSkills.tool_report;

    const out = await skill.run(ctx, {}, {});
    assert.equal(calls.length, 0, 'tool_report 不能调用写工具');
    assert.match(out.text, /tier/);
    assert.match(out.text, /iron_pickaxe/);
    assert.match(out.text, /64%/);
    assert.match(out.text, /diamond_helmet/);
    assert.equal(skill.verify(state, state, {}, out).ok, true);
    assert.equal(skill.verify(state, state, {}, { text: '' }).ok, false);
});
