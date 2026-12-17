// Building-part-2 skill tests. The body is faked: getState replays snapshots
// and bus.run records calls with scripted texts. Each verify case checks that
// a text-only "success" is refused when the backpack did not move.

import test from 'node:test';
import assert from 'node:assert/strict';

import { building2Skills } from '../skills/building2.mjs';

const state = (over = {}) => ({
    position: { x: 0, y: 64, z: 0 },
    health: 20, food: 20, freeSlots: 10,
    inventory: {}, heldItem: 'air',
    env: { inWater: false, inLava: false, oxygen: 20 },
    nearbyEntities: [],
    ...over,
});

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

const placedText = (x, y, z, name) => `已在 (${x}, ${y}, ${z}) 手动放置 1 个 ${name}（消耗背包物品）。`;

test('building2 exports typed, verifiable skills with stable ids', () => {
    const ids = Object.keys(building2Skills);
    assert.equal(ids.length, 14, `expected 14 skills, got ${ids.length}`);
    for (const [id, skill] of Object.entries(building2Skills)) {
        assert.equal(skill.id, id, `${id} id mismatch`);
        assert.equal(skill.schema.type, 'object', `${id} needs object schema`);
        assert.equal(typeof skill.verify, 'function', `${id} needs verify`);
        assert.ok(skill.description.length > 10, `${id} needs a Chinese description`);
        assert.ok(['low', 'medium', 'high'].includes(skill.risk), `${id} risk invalid`);
    }
});

// ---------- door ----------

test('door places at the lower cell and verify accepts a two-cell snapshot', async () => {
    const { ctx, calls } = makeCtx([state()], [placedText(1, 64, 1, 'oak_door')]);
    const res = await building2Skills.door.run(ctx, { x: 1, y: 64, z: 1 }, {});
    assert.equal(calls.length, 1);
    assert.equal(calls[0].name, 'place_block');
    assert.equal(calls[0].args.block_name, 'oak_door');
    assert.equal(calls[0].args.y, 64);
    assert.match(res.text, /占两格/);

    const before = state({ inventory: { oak_door: 2 } });
    const after = state({
        inventory: { oak_door: 1 },
        blocks: { '1,64,1': 'oak_door', '1,65,1': 'oak_door' },
    });
    const verdict = building2Skills.door.verify(before, after, { x: 1, y: 64, z: 1 }, res);
    assert.equal(verdict.ok, true, verdict.reason);
    assert.match(verdict.reason, /1,65,1/);
});

test('door precheck refuses an occupied lower cell and tells the caller to dig', () => {
    const reason = building2Skills.door.precheck(
        { x: 1, y: 64, z: 1 },
        state({ inventory: { oak_door: 1 }, blocks: { '1,64,1': 'stone' } }),
    );
    assert.match(String(reason), /已有 stone/);
    assert.match(String(reason), /dig_block/);
});

test('door precheck refuses when the upper cell is occupied (needs two high)', () => {
    const reason = building2Skills.door.precheck(
        { x: 1, y: 64, z: 1 },
        state({ inventory: { oak_door: 1 }, blocks: { '1,65,1': 'dirt' } }),
    );
    assert.match(String(reason), /两格高/);
    assert.match(String(reason), /dig_block/);
});

test('door verify rejects a text-only success with no inventory or existing door', () => {
    const same = state({ inventory: { oak_door: 1 } });
    const verdict = building2Skills.door.verify(same, same, { x: 1, y: 64, z: 1 },
        { text: '已在 (1,64,1) 放门 oak_door' });
    assert.equal(verdict.ok, false, verdict.reason);
});

// ---------- trapdoor / gate ----------

test('trapdoor open=true toggles with use_on_block and verify needs the toggle evidence', async () => {
    const { ctx, calls } = makeCtx([state()], [
        placedText(2, 64, 2, 'oak_trapdoor'),
        '已对 (2, 64, 2) 的 oak_trapdoor 执行右键交互。',
    ]);
    const res = await building2Skills.trapdoor.run(ctx, { x: 2, y: 64, z: 2, open: true }, {});
    assert.equal(calls.length, 2);
    assert.equal(calls[1].name, 'use_on_block');
    assert.equal(res.toggled, true);

    const before = state({ inventory: { oak_trapdoor: 1 } });
    const after = state({ inventory: {} });
    const verdict = building2Skills.trapdoor.verify(before, after, { x: 2, y: 64, z: 2, open: true }, res);
    assert.equal(verdict.ok, true, verdict.reason);
});

test('gate open=true toggles the fence gate and verify passes on the inventory delta', async () => {
    const { ctx, calls } = makeCtx([state()], [
        placedText(3, 64, 3, 'oak_fence_gate'),
        '已对 (3, 64, 3) 的 oak_fence_gate 执行右键交互。',
    ]);
    const res = await building2Skills.gate.run(ctx, { x: 3, y: 64, z: 3, open: true }, {});
    assert.equal(calls[1].name, 'use_on_block');
    const before = state({ inventory: { oak_fence_gate: 2 } });
    const after = state({ inventory: { oak_fence_gate: 1 } });
    assert.equal(building2Skills.gate.verify(before, after, { x: 3, y: 64, z: 3, open: true }, res).ok, true);
});

// ---------- ladder / scaffolding ----------

test('ladder precheck refuses when there are no ladders', () => {
    const reason = building2Skills.ladder.precheck({ x: 0, y: 64, z: 0 }, state());
    assert.match(String(reason), /没有 ladder/);
});

test('ladder places count ladders upward and verify needs the inventory drop', async () => {
    const { ctx, calls } = makeCtx([state()], [
        placedText(0, 64, 0, 'ladder'),
        placedText(0, 65, 0, 'ladder'),
        placedText(0, 66, 0, 'ladder'),
    ]);
    const res = await building2Skills.ladder.run(ctx, { x: 0, y: 64, z: 0, count: 3 }, {});
    assert.equal(calls.length, 3);
    assert.deepEqual(calls.map(c => c.args.y), [64, 65, 66]);
    assert.equal(res.placedCount, 3);

    const verdict = building2Skills.ladder.verify(
        state({ inventory: { ladder: 5 } }),
        state({ inventory: { ladder: 2 } }),
        { x: 0, y: 64, z: 0, count: 3 },
        res,
    );
    assert.equal(verdict.ok, true, verdict.reason);
});

test('ladder without a wall fails at the body and points at the missing wall', async () => {
    const { ctx, calls } = makeCtx([state()], ['周围没有可依附的实体方块，无法放置。']);
    const res = await building2Skills.ladder.run(ctx, { x: 0, y: 64, z: 0, count: 2 }, {});
    assert.equal(calls.length, 1, 'first failure must stop the column');
    assert.equal(res.placedCount, 0);
    assert.match(res.text, /墙面/);
    const same = state({ inventory: { ladder: 3 } });
    assert.equal(building2Skills.ladder.verify(same, same, {}, res).ok, false);
});

test('scaffolding fails honestly when the body says there is no support', async () => {
    const { ctx } = makeCtx([state()], ['周围没有可依附的实体方块，无法放置。']);
    const res = await building2Skills.scaffolding.run(ctx, { x: 0, y: 64, z: 0, count: 3 }, {});
    assert.equal(res.placedCount, 0);
    assert.match(res.text, /支撑/);
});

// ---------- stairs / slab / fence ----------

test('stairs walks along the z axis and consumes one block per cell', async () => {
    const { ctx, calls } = makeCtx([state()], [
        placedText(1, 64, 1, 'oak_stairs'),
        placedText(1, 64, 2, 'oak_stairs'),
        placedText(1, 64, 3, 'oak_stairs'),
    ]);
    const res = await building2Skills.stairs.run(
        ctx, { x: 1, y: 64, z: 1, block_name: 'oak_stairs', count: 3, axis: 'z' }, {});
    assert.deepEqual(calls.map(c => c.args.z), [1, 2, 3]);
    assert.equal(res.placedCount, 3);
    assert.equal(building2Skills.stairs.verify(
        state({ inventory: { oak_stairs: 3 } }), state({ inventory: {} }),
        { block_name: 'oak_stairs', count: 3 }, res).ok, true);
});

test('slab rejects a non-slab block and verifies a two-cell row', async () => {
    assert.match(String(building2Skills.slab.precheck({ x: 0, y: 64, z: 0, block_name: 'oak_planks' }, state())), /台阶/);
    const { ctx } = makeCtx([state()], [
        placedText(0, 64, 0, 'stone_slab'),
        placedText(1, 64, 0, 'stone_slab'),
    ]);
    const res = await building2Skills.slab.run(
        ctx, { x: 0, y: 64, z: 0, block_name: 'stone_slab', count: 2, axis: 'x' }, {});
    assert.equal(res.placedCount, 2);
    assert.equal(building2Skills.slab.verify(
        state({ inventory: { stone_slab: 2 } }), state({ inventory: {} }),
        { block_name: 'stone_slab', count: 2 }, res).ok, true);
});

test('fence places four cells and verify rejects when the backpack stayed full', async () => {
    const { ctx, calls } = makeCtx([state()], [
        placedText(0, 64, 0, 'oak_fence'),
        placedText(1, 64, 0, 'oak_fence'),
        placedText(2, 64, 0, 'oak_fence'),
        placedText(3, 64, 0, 'oak_fence'),
    ]);
    const res = await building2Skills.fence.run(ctx, { x: 0, y: 64, z: 0, count: 4 }, {});
    assert.equal(calls.length, 4);
    const full = state({ inventory: { oak_fence: 4 } });
    assert.equal(building2Skills.fence.verify(full, full, { count: 4 }, res).ok, false);
    assert.equal(building2Skills.fence.verify(full, state({ inventory: {} }), { count: 4 }, res).ok, true);
});

// ---------- bridge ----------

test('bridge lays three cells in a row and verify needs an equal inventory drop', async () => {
    const { ctx, calls } = makeCtx([state({ position: { x: 0, y: 64, z: 0 } })], [
        placedText(1, 64, 1, 'cobblestone'),
        placedText(2, 64, 1, 'cobblestone'),
        placedText(3, 64, 1, 'cobblestone'),
    ]);
    const res = await building2Skills.bridge.run(
        ctx, { x: 1, y: 64, z: 1, block_name: 'cobblestone', count: 3, axis: 'x' }, {});
    assert.equal(calls.length, 3, 'near start must not trigger a walk call');
    assert.deepEqual(calls.map(c => c.args.x), [1, 2, 3]);
    assert.equal(res.placedCount, 3);

    const before = state({ inventory: { cobblestone: 5 } });
    const after = state({ inventory: { cobblestone: 2 } });
    const verdict = building2Skills.bridge.verify(
        before, after, { x: 1, y: 64, z: 1, block_name: 'cobblestone', count: 3 }, res);
    assert.equal(verdict.ok, true, verdict.reason);
    assert.match(verdict.reason, /成功 3\/3/);
});

test('bridge precheck refuses to build while standing in water', () => {
    const reason = building2Skills.bridge.precheck(
        { x: 1, y: 64, z: 1, block_name: 'cobblestone', count: 3 },
        state({ inventory: { cobblestone: 5 }, env: { inWater: true } }),
    );
    assert.match(String(reason), /水/);
});

test('bridge stops at the first failed cell and does not claim the rest', async () => {
    const { ctx, calls } = makeCtx([state()], [
        placedText(1, 64, 1, 'cobblestone'),
        '周围没有可依附的实体方块，无法放置。',
    ]);
    const res = await building2Skills.bridge.run(
        ctx, { x: 1, y: 64, z: 1, block_name: 'cobblestone', count: 4 }, {});
    assert.equal(calls.length, 2);
    assert.equal(res.placedCount, 1);
    assert.match(res.text, /停下/);
    const same = state({ inventory: { cobblestone: 4 } });
    assert.equal(building2Skills.bridge.verify(same, same,
        { block_name: 'cobblestone', count: 4 }, res).ok, false);
});

// ---------- pillar_up ----------

test('pillar_up stacks blocks upward one cell at a time from the current Y', async () => {
    const { ctx, calls } = makeCtx([state({ position: { x: 3, y: 64, z: 4 } })], [
        placedText(3, 64, 4, 'cobblestone'),
        placedText(3, 65, 4, 'cobblestone'),
        placedText(3, 66, 4, 'cobblestone'),
    ]);
    const res = await building2Skills.pillar_up.run(ctx, { block_name: 'cobblestone', count: 3 }, {});
    assert.equal(calls.length, 3);
    assert.deepEqual(calls.map(c => c.args.y), [64, 65, 66]);
    assert.ok(calls.every(c => c.args.x === 3 && c.args.z === 4));
    assert.match(res.text, /跳跃/);

    const verdict = building2Skills.pillar_up.verify(
        state({ inventory: { cobblestone: 3 } }), state({ inventory: {} }),
        { block_name: 'cobblestone', count: 3 }, res);
    assert.equal(verdict.ok, true, verdict.reason);
});

test('pillar_up precheck refuses when there are not enough blocks', () => {
    const reason = building2Skills.pillar_up.precheck(
        { block_name: 'cobblestone', count: 5 },
        state({ inventory: { cobblestone: 2 } }),
    );
    assert.match(String(reason), /不够/);
});

// ---------- descend_safe ----------

test('descend_safe digs the block below and walks down each step', async () => {
    const start = state({ position: { x: 1, y: 64, z: 1 }, health: 20 });
    const end = state({ position: { x: 1, y: 62, z: 1 }, health: 19 });
    const { ctx, calls } = makeCtx([start, end], [
        '已挖掉 (1,63,1) 的 stone。',
        '已到达 (1,63,1) 附近。',
        '已挖掉 (1,62,1) 的 dirt。',
        '已到达 (1,62,1) 附近。',
    ]);
    const res = await building2Skills.descend_safe.run(ctx, { depth: 2 }, {});
    assert.deepEqual(calls.map(c => c.name), ['dig_block', 'go_to_position', 'dig_block', 'go_to_position']);
    assert.equal(calls[0].args.y, 63);
    assert.equal(calls[2].args.y, 62);
    assert.match(res.text, /Y 64->62/);

    const verdict = building2Skills.descend_safe.verify(start, end, { depth: 2 }, res);
    assert.equal(verdict.ok, true, verdict.reason);
});

test('descend_safe verify fails when the fall cost 5 HP', () => {
    const before = state({ position: { x: 1, y: 64, z: 1 }, health: 20 });
    const after = state({ position: { x: 1, y: 62, z: 1 }, health: 15 });
    const verdict = building2Skills.descend_safe.verify(before, after, { depth: 2 }, { text: '下降 Y 64->62' });
    assert.equal(verdict.ok, false, verdict.reason);
    assert.match(verdict.reason, /掉血 5/);
    assert.match(verdict.reason, /摔伤/);
});

// ---------- sign_place ----------

test('sign_place places the sign, admits the GUI limit, and verify still passes on the item', async () => {
    const { ctx, calls } = makeCtx([state()], [
        placedText(1, 64, 1, 'oak_sign'),
        '已对 (1, 64, 1) 的 oak_sign 执行右键交互。',
    ]);
    const res = await building2Skills.sign_place.run(ctx, { x: 1, y: 64, z: 1, text: '仓库' }, {});
    assert.equal(calls[0].name, 'place_block');
    assert.equal(calls[1].name, 'use_on_block');
    assert.match(res.text, /GUI/);

    const verdict = building2Skills.sign_place.verify(
        state({ inventory: { oak_sign: 1 } }), state({ inventory: {} }),
        { x: 1, y: 64, z: 1, text: '仓库' }, res);
    assert.equal(verdict.ok, true, verdict.reason);
    assert.match(verdict.reason, /GUI/);
});

test('sign_place verify refuses when the sign item never left the backpack', () => {
    const same = state({ inventory: { oak_sign: 2 } });
    const verdict = building2Skills.sign_place.verify(same, same, { x: 1, y: 64, z: 1, text: '仓库' },
        { text: '放告示牌失败：周围没有可依附的实体方块，无法放置。' });
    assert.equal(verdict.ok, false, verdict.reason);
});

// ---------- chest_place ----------

test('chest_place fails when the target cell already holds another block', async () => {
    const { ctx } = makeCtx([state()], ['目标位置 (1,64,1) 已有方块 stone，跳过放置。']);
    const res = await building2Skills.chest_place.run(ctx, { x: 1, y: 64, z: 1 }, {});
    assert.match(res.text, /先 dig_block/);
    const same = state({ inventory: { chest: 1 } });
    const verdict = building2Skills.chest_place.verify(same, same, { x: 1, y: 64, z: 1 }, res);
    assert.equal(verdict.ok, false, verdict.reason);
    assert.match(verdict.reason, /已有 stone/);
});

test('chest_place precheck refuses an occupied cell on the snapshot grid', () => {
    const reason = building2Skills.chest_place.precheck(
        { x: 1, y: 64, z: 1 },
        state({ inventory: { chest: 1 }, blocks: { '1,64,1': 'stone' } }),
    );
    assert.match(String(reason), /已有 stone/);
    assert.match(String(reason), /dig_block/);
});

// ---------- bed_place ----------

test('bed_place occupies two cells (head south) and verifies the bed item', async () => {
    const { ctx } = makeCtx([state()], [placedText(1, 64, 1, 'red_bed')]);
    const res = await building2Skills.bed_place.run(ctx, { x: 1, y: 64, z: 1 }, {});
    assert.match(res.text, /两格/);

    const before = state({ inventory: { red_bed: 1 } });
    const after = state({
        inventory: {},
        blocks: { '1,64,1': 'red_bed', '1,64,2': 'red_bed' },
    });
    const verdict = building2Skills.bed_place.verify(before, after, { x: 1, y: 64, z: 1 }, res);
    assert.equal(verdict.ok, true, verdict.reason);
    assert.match(verdict.reason, /z\+1|1,64,2/);
});

test('bed_place precheck refuses when the head cell is occupied', () => {
    const reason = building2Skills.bed_place.precheck(
        { x: 1, y: 64, z: 1 },
        state({ inventory: { red_bed: 1 }, blocks: { '1,64,2': 'stone' } }),
    );
    assert.match(String(reason), /两格/);
    assert.match(String(reason), /dig_block/);
});

// ---------- item_frame / armor_stand are covered by redstone2 (entity placement) ----------
