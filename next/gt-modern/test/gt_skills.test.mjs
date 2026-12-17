import test from 'node:test';
import assert from 'node:assert/strict';

import {
    SCHEMA_VERSION, ACTION_KINDS, CHECK_SOURCES, validateAcceptance, validateAction,
    validateCheck, validateMachine,
} from '../contract/v1/types.mjs';
import {
    GT_SKILLS, GT_SKILL_NAMES, skillByName, validateArgs, machineShapeError,
    powerVerdict, waitSatisfied, recipeMaterialNeeds, machineProof, machineIdleError,
} from '../brain/gt_skills.mjs';

const P = { x: 10, y: 64, z: 5 };
const PLAYER_SLOTS = [36, 37, 38, 39, 40, 41, 42, 43, 44];
const clone = (value) => structuredClone(value);
const mkItem = (id, count) => ({ id, count, nbtHash: null });
const mkSlot = (index, stack) => (stack
    ? { slot: index, empty: false, item: mkItem(stack.id, stack.count) }
    : { slot: index, empty: true, item: null });

// --- fake body world -------------------------------------------------------

function makeMachine(over = {}) {
    return {
        schemaVersion: SCHEMA_VERSION,
        fingerprint: 'sha256:test',
        id: 'gtceu:lv_macerator',
        position: { ...P },
        dimension: 'minecraft:overworld',
        tier: 'LV',
        euStored: 1000,
        euCapacity: 10000,
        progress: 0,
        maxProgress: 200,
        recipeId: null,
        inputs: [mkSlot(0, null)],
        outputs: [mkSlot(1, null)],
        fluidInputs: [],
        fluidOutputs: [],
        source: 'gtceu:blockentity',
        ...over,
    };
}

function makeContainer({ machineSlots = [null, null], player = {}, session = 'menu-1' } = {}) {
    const slots = [];
    machineSlots.forEach((stack, index) => slots.push(mkSlot(index, stack)));
    PLAYER_SLOTS.forEach((slotIndex, i) => slots.push(mkSlot(slotIndex, player[i] || null)));
    return {
        id: `gtceu:lv_macerator@${P.x},${P.y},${P.z}`,
        session,
        type: 'gtceu:lv_macerator',
        title: 'Macerator',
        position: { ...P },
        slots,
        playerSlots: [...PLAYER_SLOTS],
    };
}

function makeRecipe(over = {}) {
    return {
        schemaVersion: SCHEMA_VERSION,
        id: 'minecraft:iron_sword',
        type: 'minecraft:crafting_shaped',
        machine: 'minecraft:crafting_table',
        tier: 'NONE',
        euPerTick: 0,
        durationTicks: 1,
        inputs: [
            { item: 'minecraft:iron_ingot', count: 2, chance: 1, catalyst: false },
            { item: 'minecraft:stick', count: 1, chance: 1, catalyst: false },
        ],
        outputs: [{ item: 'minecraft:iron_sword', count: 1, chance: 1 }],
        fluidInputs: [],
        fluidOutputs: [],
        source: 'minecraft:recipes',
        fingerprint: 'sha256:test',
        ...over,
    };
}

function makeQuest(over = {}) {
    return {
        schemaVersion: SCHEMA_VERSION,
        id: 'quest:first_machine',
        provider: 'ftbquests',
        title: '第一台机器',
        prerequisites: [],
        tasks: [{ kind: 'item', item: 'gtceu:lv_macerator', count: 1 }],
        rewards: [],
        status: 'available',
        ...over,
    };
}

function emptyInventory() {
    return Array.from({ length: 36 }, (_, i) => mkSlot(i, null));
}

function worldWithInventory(items = {}) {
    const slots = emptyInventory();
    for (const [index, stack] of Object.entries(items)) {
        slots[Number(index)] = mkSlot(Number(index), stack);
    }
    return slots;
}

function makeWorld(over = {}) {
    return {
        player: {
            username: 'DaFeiYu', connected: true, op: false, permissionLevel: 0,
            dimension: 'minecraft:overworld', position: { ...P },
            yaw: 0, pitch: 0, health: 20, food: 20, saturation: 5,
            oxygen: 300, gameMode: 'survival', onGround: true,
        },
        inventorySlots: emptyInventory(),
        container: null,
        pendingContainer: null,
        machines: [],
        quests: [],
        recipe: null,
        cursor: null,
        acts: [],
        sleeps: [],
        tick: 0,
        jobOverride: null,
        noop: false,
        reject: null,
        machineAdvances: false,
        ...over,
    };
}

/** Mirror the machine menu slots into the Pack machine snapshot after a click. */
function syncMachineFromContainer(world) {
    if (!world.container || !world.machines.length) return;
    const machine = world.machines[0];
    const slotOf = (index) => {
        const entry = world.container.slots.find((s) => s.slot === index);
        return entry ? clone(entry) : mkSlot(index, null);
    };
    machine.inputs = [slotOf(0)];
    machine.outputs = [slotOf(1)];
}

function addToInventory(world, id, count) {
    let left = count;
    for (const slot of world.inventorySlots) {
        if (left <= 0) break;
        if (!slot.empty && slot.item.id === id) {
            const space = 64 - slot.item.count;
            const put = Math.min(space, left);
            slot.item.count += put;
            left -= put;
        }
    }
    for (const slot of world.inventorySlots) {
        if (left <= 0) break;
        if (slot.empty) {
            const put = Math.min(64, left);
            slot.empty = false;
            slot.item = mkItem(id, put);
            left -= put;
        }
    }
    if (left > 0) throw Object.assign(new Error(`背包放不下 ${id}`), { code: 'missing_item' });
}

function consumeFromInventory(world, id, need) {
    let left = need;
    for (const slot of world.inventorySlots) {
        if (left <= 0) break;
        if (slot.empty || slot.item.id !== id) continue;
        const take = Math.min(slot.item.count, left);
        slot.item.count -= take;
        left -= take;
        if (slot.item.count <= 0) {
            slot.empty = true;
            slot.item = null;
        }
    }
    if (left > 0) throw Object.assign(new Error(`缺少 ${id}`), { code: 'missing_item' });
}

function applyCraft(world, args) {
    const recipe = world.recipe;
    if (!recipe) throw Object.assign(new Error('no recipe'), { code: 'missing_item' });
    for (const input of recipe.inputs) {
        if (input.catalyst) continue;
        consumeFromInventory(world, input.item, input.count * args.count);
    }
    for (const output of recipe.outputs) {
        if ((output.chance ?? 1) < 1) continue;
        addToInventory(world, output.item, output.count * args.count);
    }
}

function entryOf(world, slotIndex) {
    return world.container.slots.find((s) => s.slot === slotIndex);
}

function applyClick(world, args) {
    const container = world.container;
    if (!container) throw Object.assign(new Error('容器未打开'), { code: 'no_container' });
    if (args.session !== container.session) throw Object.assign(new Error('menu closed'), { code: 'stale_container' });
    if (args.clickType === 'quick_move') {
        const source = entryOf(world, args.slot);
        if (!source || source.empty) return;
        const destination = world.container.slots.find((s) => s.slot < 36 && s.empty);
        if (!destination) throw Object.assign(new Error('机器输入槽已满'), { code: 'invalid_args' });
        destination.empty = false;
        destination.item = clone(source.item);
        source.empty = true;
        source.item = null;
        syncMachineFromContainer(world);
        return;
    }
    if (args.clickType !== 'pickup') return;
    const entry = entryOf(world, args.slot);
    if (!entry) throw Object.assign(new Error('槽位不存在'), { code: 'invalid_args' });
    const right = args.button === 1;
    const times = args.times ?? 1;
    let cursor = world.cursor;
    if (!cursor) {
        if (entry.empty) return;
        const stack = entry.item;
        const take = right ? Math.min(times, stack.count) : stack.count;
        world.cursor = { id: stack.id, nbtHash: stack.nbtHash ?? null, count: take };
        const left = stack.count - take;
        if (left <= 0) {
            entry.empty = true;
            entry.item = null;
        } else {
            entry.item = { ...stack, count: left };
        }
        syncMachineFromContainer(world);
        return;
    }
    if (entry.empty) {
        const place = right ? Math.min(times, cursor.count) : cursor.count;
        entry.empty = false;
        entry.item = { id: cursor.id, count: place, nbtHash: cursor.nbtHash ?? null };
        cursor.count -= place;
    } else if (entry.item.id === cursor.id) {
        const space = 64 - entry.item.count;
        const place = Math.min(right ? times : cursor.count, cursor.count, Math.max(0, space));
        entry.item.count += place;
        cursor.count -= place;
    }
    world.cursor = cursor.count > 0 ? cursor : null;
    syncMachineFromContainer(world);
}

async function fakeAct(world, action) {
    world.acts.push(clone(action));
    if (world.reject) {
        const error = world.reject(action);
        if (error) return { ok: false, error };
    }
    try {
        if (!world.noop) {
            if (action.kind === 'container_click') applyClick(world, action.args);
            if (action.kind === 'craft') applyCraft(world, action.args);
        }
        if (action.kind === 'goto') world.player.position = { ...action.args.position };
        if (action.kind === 'use_block' && world.pendingContainer) {
            world.container = clone(world.pendingContainer);
            world.pendingContainer = null;
        }
    } catch (err) {
        return { ok: false, error: { code: err.code || 'failed', message: err.message } };
    }
    return { ok: true, job: { id: action.id, status: 'accepted' } };
}

function advanceWorld(world) {
    if (!world.machineAdvances) return;
    for (const machine of world.machines) {
        if (machine.maxProgress > 0 && machine.progress < machine.maxProgress) {
            machine.progress = Math.min(machine.maxProgress, machine.progress + 50);
        }
    }
}

function makeCtx(world) {
    return {
        state: async () => ({
            schemaVersion: SCHEMA_VERSION,
            fingerprint: 'sha256:test',
            body: clone(world.player),
            world: { timeOfDay: 6000, weather: 'clear' },
            inventory: { selectedSlot: 0, slots: clone(world.inventorySlots) },
            container: world.container ? clone(world.container) : null,
            nearby: { blocks: [], entities: [] },
            machines: clone(world.machines),
            events: [],
            quests: clone(world.quests),
        }),
        body: {
            act: async (action) => fakeAct(world, action),
            job: async (id) => (world.jobOverride
                ? { id, status: world.jobOverride, error: world.jobError || { code: 'failed', message: 'job failed' } }
                : { id, status: 'done' }),
        },
        pack: {
            machine: async (position) => {
                const found = world.machines.find((m) => m.position.x === position.x
                    && m.position.y === position.y && m.position.z === position.z);
                return found ? clone(found) : null;
            },
            recipe: async (id) => (world.recipe && world.recipe.id === id ? clone(world.recipe) : null),
            quest: async (id) => {
                const found = world.quests.find((q) => q.id === id);
                return found ? clone(found) : null;
            },
        },
        sleep: async (ms) => {
            world.sleeps.push(ms);
            world.tick += ms;
            advanceWorld(world);
        },
    };
}

function assertChecksShape(verifyResult) {
    assert.ok(Array.isArray(verifyResult.checks), 'verify must return checks');
    for (const check of verifyResult.checks) {
        assert.equal(typeof check.name, 'string');
        assert.ok(check.name.length > 0);
        assert.equal(typeof check.ok, 'boolean');
        assert.ok(CHECK_SOURCES.includes(check.source), `bad check source: ${check.source}`);
        assert.deepEqual(validateCheck(check), [], `check must satisfy gtm.v1: ${JSON.stringify(check)}`);
    }
}

function openMachineWorld({ machineSlots = [null, null], player = {}, machine = {} } = {}) {
    const container = makeContainer({ machineSlots, player });
    const world = makeWorld({
        container,
        machines: [makeMachine(machine)],
    });
    syncMachineFromContainer(world);
    return world;
}

// --- catalog ---------------------------------------------------------------

test('catalog exposes the seven typed M1 skills', () => {
    assert.deepEqual([...GT_SKILL_NAMES], [
        'gt_open_machine', 'gt_insert', 'gt_extract', 'gt_wait', 'gt_power', 'gt_craft', 'gt_quest',
    ]);
    assert.deepEqual(Object.keys(GT_SKILLS), [...GT_SKILL_NAMES]);
    for (const name of GT_SKILL_NAMES) {
        const skill = skillByName(name);
        assert.equal(skill.name, name);
        assert.ok(skill.description.length > 10);
        assert.ok(Array.isArray(skill.tags) && skill.tags.length > 0);
        assert.ok(['low', 'medium', 'high'].includes(skill.risk));
        assert.equal(skill.argsSchema.type, 'object');
        assert.ok(Array.isArray(skill.argsSchema.required));
        assert.equal(typeof skill.precheck, 'function');
        assert.equal(typeof skill.run, 'function');
        assert.equal(typeof skill.verify, 'function');
    }
    assert.equal(skillByName('gt_magic'), null);
});

test('fake machine snapshot satisfies the contract validator', () => {
    assert.deepEqual(validateMachine(makeMachine()), []);
    assert.equal(machineShapeError(makeMachine()), null);
    const broken = makeMachine({ euStored: -1 });
    assert.ok(machineShapeError(broken));
});

// --- insert ----------------------------------------------------------------

test('gt_insert moves an exact partial amount with session-bound clicks', async () => {
    const world = openMachineWorld({ player: [{ id: 'gtceu:raw_copper', count: 32 }, null] });
    const ctx = makeCtx(world);
    const args = { position: { ...P }, slot: 0, item: 'gtceu:raw_copper', count: 8 };
    const skill = skillByName('gt_insert');

    const before = await ctx.state();
    assert.equal(skill.precheck(before, args), null);
    const result = await skill.run(ctx, args, {});
    assert.equal(result.ok, true, result.reason);

    const after = await ctx.state();
    const verdict = skill.verify(before, after, args, result);
    assert.equal(verdict.ok, true, verdict.reason);
    assertChecksShape(verdict);
    assert.deepEqual(validateAcceptance({ kind: 'container_click', checks: verdict.checks }), []);
    assert.equal(entryOf(world, 0).item.count, 8);
    assert.equal(entryOf(world, 36).item.count, 24);

    assert.equal(world.acts.length, 3);
    for (const act of world.acts) {
        assert.ok(act.id, 'every action must carry a job id');
        assert.equal(act.kind, 'container_click');
        assert.ok(ACTION_KINDS.includes(act.kind));
        assert.equal(act.args.session, 'menu-1');
        assert.deepEqual(validateAction(act), []);
    }
    assert.equal(new Set(world.acts.map((a) => a.id)).size, world.acts.length);
});

test('gt_insert refuses when materials are insufficient', async () => {
    const world = openMachineWorld({ player: [{ id: 'gtceu:raw_copper', count: 3 }, null] });
    const ctx = makeCtx(world);
    const args = { position: { ...P }, slot: 0, item: 'gtceu:raw_copper', count: 8 };
    const skill = skillByName('gt_insert');
    const before = await ctx.state();
    const reason = skill.precheck(before, args);
    assert.ok(reason && reason.includes('不足'), reason);
    const result = await skill.run(ctx, args, {});
    assert.equal(result.ok, false);
    assert.ok(result.reason.includes('不足'));
    assert.equal(world.acts.length, 0, 'no click may be issued when precheck fails');
});

test('gt_insert refuses when the machine container is not open', async () => {
    const world = makeWorld({ machines: [makeMachine()] });
    const ctx = makeCtx(world);
    const args = { position: { ...P }, slot: 0, item: 'gtceu:raw_copper', count: 1 };
    const skill = skillByName('gt_insert');
    const before = await ctx.state();
    const reason = skill.precheck(before, args);
    assert.ok(reason && reason.includes('未打开'), reason);
    const result = await skill.run(ctx, args, {});
    assert.equal(result.ok, false);
    assert.equal(world.acts.length, 0);
});

test('gt_insert refuses a far machine before any click', async () => {
    const world = openMachineWorld({ player: [{ id: 'gtceu:raw_copper', count: 8 }, null] });
    world.player.position = { x: 100, y: 64, z: 5 };
    const ctx = makeCtx(world);
    const skill = skillByName('gt_insert');
    const before = await ctx.state();
    const reason = skill.precheck(before, { position: { ...P }, slot: 0, item: 'gtceu:raw_copper', count: 1 });
    assert.ok(reason && reason.includes('距离'), reason);
});

test('gt_insert does not replay a stale container session', async () => {
    const world = openMachineWorld({ player: [{ id: 'gtceu:raw_copper', count: 32 }, null] });
    world.reject = (action) => (action.kind === 'container_click'
        ? { code: 'stale_container', message: 'menu closed' }
        : null);
    const ctx = makeCtx(world);
    const result = await skillByName('gt_insert').run(ctx, {
        position: { ...P }, slot: 0, item: 'gtceu:raw_copper', count: 8,
    }, {});
    assert.equal(result.ok, false);
    assert.ok(result.reason.includes('stale_container'), result.reason);
    assert.equal(world.acts.length, 1, 'a stale session must not be retried');
});

test('gt_insert stops on an unknown job instead of replaying', async () => {
    const world = openMachineWorld({ player: [{ id: 'gtceu:raw_copper', count: 32 }, null] });
    world.jobOverride = 'unknown';
    const ctx = makeCtx(world);
    const result = await skillByName('gt_insert').run(ctx, {
        position: { ...P }, slot: 0, item: 'gtceu:raw_copper', count: 8,
    }, {});
    assert.equal(result.ok, false);
    assert.ok(result.reason.includes('未知'), result.reason);
    assert.equal(world.acts.length, 1);
});

test('gt_insert refuses a target slot that cannot hold the requested count', async () => {
    const world = openMachineWorld({
        machineSlots: [{ id: 'gtceu:raw_copper', count: 60 }, null],
        player: [{ id: 'gtceu:raw_copper', count: 32 }, null],
    });
    const ctx = makeCtx(world);
    const before = await ctx.state();
    const reason = skillByName('gt_insert').precheck(before, {
        position: { ...P }, slot: 0, item: 'gtceu:raw_copper', count: 8,
    });
    assert.ok(reason && reason.includes('单槽上限'), reason);
});

// --- extract ---------------------------------------------------------------

test('gt_extract takes the output into the player inventory', async () => {
    const world = openMachineWorld({
        machineSlots: [null, { id: 'gtceu:crushed_copper_ore', count: 2 }],
        player: [null],
    });
    const ctx = makeCtx(world);
    const args = { position: { ...P }, slot: 1, count: 2 };
    const skill = skillByName('gt_extract');

    const before = await ctx.state();
    assert.equal(skill.precheck(before, args), null);
    const result = await skill.run(ctx, args, {});
    assert.equal(result.ok, true, result.reason);

    const after = await ctx.state();
    const verdict = skill.verify(before, after, args, result);
    assert.equal(verdict.ok, true, verdict.reason);
    assertChecksShape(verdict);

    assert.equal(entryOf(world, 1).empty, true);
    assert.equal(entryOf(world, 36).item.id, 'gtceu:crushed_copper_ore');
    assert.equal(entryOf(world, 36).item.count, 2);
    for (const act of world.acts) {
        assert.ok(act.id);
        assert.equal(act.args.session, 'menu-1');
    }
});

test('gt_extract takes an exact partial amount and returns the remainder', async () => {
    const world = openMachineWorld({ machineSlots: [null, { id: 'gtceu:crushed_copper_ore', count: 4 }] });
    const ctx = makeCtx(world);
    const args = { position: { ...P }, slot: 1, count: 1 };
    const skill = skillByName('gt_extract');
    const before = await ctx.state();
    const result = await skill.run(ctx, args, {});
    assert.equal(result.ok, true, result.reason);
    const after = await ctx.state();
    const verdict = skill.verify(before, after, args, result);
    assert.equal(verdict.ok, true, verdict.reason);
    assert.equal(entryOf(world, 1).item.count, 3);
    assert.equal(entryOf(world, 36).item.count, 1);
    assert.equal(world.acts.length, 3);
});

test('gt_extract refuses an empty output slot', async () => {
    const world = openMachineWorld();
    const ctx = makeCtx(world);
    const before = await ctx.state();
    const reason = skillByName('gt_extract').precheck(before, { position: { ...P }, slot: 1, count: 1 });
    assert.ok(reason && reason.includes('没有可取出的物品'), reason);
});

// --- verify vs fake success ------------------------------------------------

test('verify rejects a fake success where the body reports done but nothing moved', async () => {
    const world = openMachineWorld({ player: [{ id: 'gtceu:raw_copper', count: 32 }, null] });
    world.noop = true; // body accepts every click but the world never changes
    const ctx = makeCtx(world);
    const args = { position: { ...P }, slot: 0, item: 'gtceu:raw_copper', count: 8 };
    const skill = skillByName('gt_insert');

    const before = await ctx.state();
    const result = await skill.run(ctx, args, {});
    assert.equal(result.ok, true, 'the body claims success');

    const after = await ctx.state();
    const verdict = skill.verify(before, after, args, result);
    assert.equal(verdict.ok, false, 'verify must not trust the body text');
    assert.ok(verdict.reason.includes('输入槽'), verdict.reason);
    assert.equal(world.acts.length, 3);
});

test('gt_craft refuses a machine recipe on the wrong machine', async () => {
    const recipe = makeRecipe({
        id: 'gtceu:macerator/raw_copper', type: 'gtceu:macerator', machine: 'gtceu:lv_macerator', tier: 'LV',
        euPerTick: 2, durationTicks: 200,
        inputs: [{ item: 'gtceu:raw_copper', count: 1 }],
        outputs: [{ item: 'gtceu:crushed_copper_ore', count: 2 }],
    });
    const world = openMachineWorld({ player: [{ id: 'gtceu:raw_copper', count: 1 }, null] });
    world.machines[0].id = 'gtceu:lv_compressor';
    world.inventorySlots[36] = mkSlot(36, { id: 'gtceu:raw_copper', count: 1 });
    world.recipe = recipe;
    const ctx = makeCtx(world);
    const result = await skillByName('gt_craft').run(ctx, { recipeId: recipe.id, count: 1, position: { ...P } }, {});
    assert.equal(result.ok, false);
    assert.match(result.reason, /机器身份不匹配/);
});

test('gt_craft refuses a machine with an empty energy buffer', async () => {
    const recipe = makeRecipe({
        id: 'gtceu:macerator/raw_copper', type: 'gtceu:macerator', machine: 'gtceu:lv_macerator', tier: 'LV',
        euPerTick: 2, durationTicks: 200,
        inputs: [{ item: 'gtceu:raw_copper', count: 1 }],
        outputs: [{ item: 'gtceu:crushed_copper_ore', count: 2 }],
    });
    const world = openMachineWorld({ player: [{ id: 'gtceu:raw_copper', count: 1 }, null] });
    world.machines[0].euStored = 0;
    world.inventorySlots[36] = mkSlot(36, { id: 'gtceu:raw_copper', count: 1 });
    world.recipe = recipe;
    const ctx = makeCtx(world);
    const result = await skillByName('gt_craft').run(ctx, { recipeId: recipe.id, count: 1, position: { ...P } }, {});
    assert.equal(result.ok, false);
    assert.match(result.reason, /供电|能量/);
});

test('gt_wait fails closed when only body state has a machine (no Pack)', async () => {
    const world = makeWorld({ machines: [makeMachine({ progress: 200, maxProgress: 200 })] });
    const ctx = makeCtx(world);
    ctx.pack = {}; // body state still contains a machine, but it is not authority
    const args = { position: { ...P }, timeoutMs: 1000, until: 'progress_complete' };
    const before = await ctx.state();
    const result = await skillByName('gt_wait').run(ctx, args, {});
    assert.equal(result.ok, false);
    const verdict = skillByName('gt_wait').verify(before, await ctx.state(), args, result);
    assert.equal(verdict.ok, false);
    assert.ok(verdict.checks.some((c) => c.source === 'pack' && !c.ok));
});

// --- wait ------------------------------------------------------------------

test('gt_wait polls the machine until progress completes', async () => {
    const world = makeWorld({ machines: [makeMachine()], machineAdvances: true });
    const ctx = makeCtx(world);
    const args = { position: { ...P }, timeoutMs: 5000, until: 'progress_complete' };
    const skill = skillByName('gt_wait');

    const before = await ctx.state();
    const result = await skill.run(ctx, args, {});
    assert.equal(result.ok, true, result.reason);
    assert.ok(result.polls > 1);
    assert.ok(world.sleeps.length >= 1, 'wait must poll with sleeps, not LLM calls');
    assert.equal(world.machines[0].progress, 200);

    const after = await ctx.state();
    const verdict = skill.verify(before, after, args, result);
    assert.equal(verdict.ok, true, verdict.reason);
    assertChecksShape(verdict);
});

test('gt_wait fails with an explicit timeout', async () => {
    const world = makeWorld({ machines: [makeMachine()] });
    const ctx = makeCtx(world);
    const args = { position: { ...P }, timeoutMs: 1000, until: 'progress_complete' };
    const result = await skillByName('gt_wait').run(ctx, args, {});
    assert.equal(result.ok, false);
    assert.ok(result.reason.includes('超时'), result.reason);
    assert.equal(result.timedOut, true);
    assert.ok(result.polls >= 2);
});

test('gt_wait refuses when status is missing for until=idle', async () => {
    const machine = makeMachine();
    delete machine.status;
    const world = makeWorld({ machines: [machine] });
    const ctx = makeCtx(world);
    const before = await ctx.state();
    const reason = skillByName('gt_wait').precheck(before, { position: { ...P }, timeoutMs: 1000, until: 'idle' });
    assert.ok(reason && reason.includes('status'), reason);
});

test('gt_wait refuses an out-of-range timeout', async () => {
    const world = makeWorld({ machines: [makeMachine()] });
    const ctx = makeCtx(world);
    const before = await ctx.state();
    const reason = skillByName('gt_wait').precheck(before, { position: { ...P }, timeoutMs: 10, until: 'progress_complete' });
    assert.ok(reason && reason.includes('timeoutMs'), reason);
});

// --- power -----------------------------------------------------------------

test('gt_power reports an explicit undervoltage reason', async () => {
    const world = makeWorld({
        machines: [makeMachine({ voltage: 8, tier: 'LV' })],
    });
    const ctx = makeCtx(world);
    const args = { position: { ...P } };
    const result = await skillByName('gt_power').run(ctx, args, {});
    assert.equal(result.ok, false);
    assert.ok(result.reason.includes('电压不足'), result.reason);

    const after = await ctx.state();
    const verdict = skillByName('gt_power').verify(await ctx.state(), after, args, result);
    assert.equal(verdict.ok, false);
    assertChecksShape(verdict);
});

test('gt_power rejects an empty energy buffer', async () => {
    const world = makeWorld({ machines: [makeMachine({ euStored: 0 })] });
    const ctx = makeCtx(world);
    const result = await skillByName('gt_power').run(ctx, { position: { ...P } }, {});
    assert.equal(result.ok, false);
    assert.ok(result.reason.includes('能量缓冲为空'), result.reason);
});

test('gt_power accepts a powered machine and verifies from the Pack snapshot', async () => {
    const world = makeWorld({ machines: [makeMachine({ voltage: 32, euStored: 1000 })] });
    const ctx = makeCtx(world);
    const args = { position: { ...P } };
    const before = await ctx.state();
    const result = await skillByName('gt_power').run(ctx, args, {});
    assert.equal(result.ok, true, result.reason);
    const verdict = skillByName('gt_power').verify(before, await ctx.state(), args, result);
    assert.equal(verdict.ok, true, verdict.reason);
    assertChecksShape(verdict);
});

test('gt_power compares recipe tier against machine tier', () => {
    const machine = makeMachine({ tier: 'LV', recipeId: 'gtceu:macerator/hv', voltage: 32 });
    const verdict = powerVerdict(machine, { tier: 'HV', euPerTick: 480, amperage: 1 });
    assert.equal(verdict.ok, false);
    assert.ok(verdict.reason.includes('电压不足'), verdict.reason);
});

test('gt_power refuses to guess when power fields are missing', () => {
    const verdict = powerVerdict(makeMachine({ euStored: 0, euCapacity: 0 }));
    assert.equal(verdict.ok, false);
    assert.ok(verdict.reason.includes('无法判断'), verdict.reason);
});

// --- open machine ----------------------------------------------------------

test('gt_open_machine walks to the machine and opens the GUI', async () => {
    const world = makeWorld({
        player: { ...makeWorld().player, position: { x: 20, y: 64, z: 5 } },
        machines: [makeMachine()],
        pendingContainer: makeContainer({ player: [null] }),
    });
    const ctx = makeCtx(world);
    const args = { position: { ...P } };
    const skill = skillByName('gt_open_machine');

    const before = await ctx.state();
    assert.equal(skill.precheck(before, args), null);
    const result = await skill.run(ctx, args, {});
    assert.equal(result.ok, true, result.reason);

    const after = await ctx.state();
    const verdict = skill.verify(before, after, args, result);
    assert.equal(verdict.ok, true, verdict.reason);
    assertChecksShape(verdict);

    const kinds = world.acts.map((a) => a.kind);
    assert.ok(kinds.includes('goto'));
    assert.ok(kinds.includes('use_block'));
    assert.ok(ACTION_KINDS.includes('goto'));
    assert.ok(ACTION_KINDS.includes('use_block'));
    assert.equal(after.container.session, 'menu-1');
    assert.ok(world.acts.every((a) => a.id));
    for (const act of world.acts) assert.deepEqual(validateAction(act), []);
});

test('gt_open_machine refuses a machine that is too far to walk to', async () => {
    const world = makeWorld({ machines: [makeMachine()] });
    world.player.position = { x: 100, y: 64, z: 5 };
    const ctx = makeCtx(world);
    const reason = skillByName('gt_open_machine').precheck(await ctx.state(), { position: { ...P } });
    assert.ok(reason && reason.includes('超过允许接近距离'), reason);
    assert.equal(world.acts.length, 0);
});

test('gt_open_machine refuses to run in creative mode', async () => {
    const world = makeWorld({ machines: [makeMachine()] });
    world.player.gameMode = 'creative';
    const ctx = makeCtx(world);
    const reason = skillByName('gt_open_machine').precheck(await ctx.state(), { position: { ...P } });
    assert.ok(reason && reason.includes('创造'), reason);
});

// --- craft -----------------------------------------------------------------

test('gt_craft refuses when recipe materials are insufficient', async () => {
    const world = makeWorld({
        inventorySlots: worldWithInventory({ 0: { id: 'minecraft:iron_ingot', count: 1 } }),
        recipe: makeRecipe(),
    });
    const ctx = makeCtx(world);
    const args = { recipeId: 'minecraft:iron_sword', count: 1 };
    assert.equal(skillByName('gt_craft').precheck(await ctx.state(), args), null);
    const result = await skillByName('gt_craft').run(ctx, args, {});
    assert.equal(result.ok, false);
    assert.ok(result.reason.includes('材料不足'), result.reason);
    assert.ok(result.reason.includes('minecraft:iron_ingot'), result.reason);
    assert.equal(world.acts.length, 0);
});

test('gt_craft uses catalyst-free material accounting', () => {
    const recipe = makeRecipe({
        inputs: [
            { item: 'minecraft:iron_ingot', count: 2, chance: 1, catalyst: false },
            { item: 'minecraft:stick', count: 1, chance: 1, catalyst: false },
            { item: 'gtceu:hammer', count: 1, chance: 1, catalyst: true },
        ],
    });
    assert.deepEqual(recipeMaterialNeeds(recipe, 2), [
        { item: 'minecraft:iron_ingot', need: 4 },
        { item: 'minecraft:stick', need: 2 },
    ]);
});

test('gt_craft delegates a crafting-table recipe and verifies real inventory deltas', async () => {
    const world = makeWorld({
        inventorySlots: worldWithInventory({
            0: { id: 'minecraft:iron_ingot', count: 3 },
            1: { id: 'minecraft:stick', count: 1 },
        }),
        recipe: makeRecipe(),
    });
    const ctx = makeCtx(world);
    const args = { recipeId: 'minecraft:iron_sword', count: 1 };
    const skill = skillByName('gt_craft');

    const before = await ctx.state();
    const result = await skill.run(ctx, args, {});
    assert.equal(result.ok, true, result.reason);
    assert.equal(world.acts.length, 1);
    assert.ok(world.acts[0].id, 'craft action must carry a job id');
    assert.deepEqual(validateAction(world.acts[0]), []);
    assert.equal(world.acts[0].kind, 'craft');

    const after = await ctx.state();
    const verdict = skill.verify(before, after, args, result);
    assert.equal(verdict.ok, true, verdict.reason);
    assertChecksShape(verdict);
    assert.ok(verdict.checks.some((c) => c.source === 'pack'), 'craft needs a pack check');
    assert.deepEqual(validateAcceptance({ kind: 'craft', checks: verdict.checks }), []);
});

test('gt_craft refuses a machine recipe without a machine position', async () => {
    const world = makeWorld({
        inventorySlots: worldWithInventory({ 0: { id: 'gtceu:raw_copper', count: 3 } }),
        recipe: makeRecipe({
            id: 'gtceu:macerator/copper_ore',
            type: 'gtceu:macerator',
            machine: 'gtceu:lv_macerator',
            tier: 'LV',
            euPerTick: 2,
            durationTicks: 200,
            inputs: [{ item: 'gtceu:raw_copper', count: 1, chance: 1, catalyst: false }],
            outputs: [{ item: 'gtceu:crushed_copper_ore', count: 2, chance: 1 }],
            source: 'gtceu:recipe_manager',
        }),
    });
    const ctx = makeCtx(world);
    const result = await skillByName('gt_craft').run(ctx, { recipeId: 'gtceu:macerator/copper_ore', count: 1 }, {});
    assert.equal(result.ok, false);
    assert.ok(result.reason.includes('args.position'), result.reason);
    assert.equal(world.acts.length, 0);
});

test('gt_craft refuses a vanilla furnace recipe before touching the body', async () => {
    const recipe = makeRecipe({
        id: 'minecraft:iron_ingot_from_smelting_raw_iron',
        type: 'minecraft:smelting',
        machine: 'minecraft:furnace',
        tier: 'NONE',
        euPerTick: 0,
        durationTicks: 200,
        inputs: [{ item: 'minecraft:raw_iron', count: 1, chance: 1, catalyst: false }],
        outputs: [{ item: 'minecraft:iron_ingot', count: 1, chance: 1 }],
    });
    const world = makeWorld({
        inventorySlots: worldWithInventory({ 0: { id: 'minecraft:raw_iron', count: 1 } }),
        recipe,
    });
    const ctx = makeCtx(world);
    const result = await skillByName('gt_craft').run(ctx, { recipeId: recipe.id, count: 1 }, {});
    assert.equal(result.ok, false);
    assert.match(result.reason, /不支持熔炉/);
    assert.equal(world.acts.length, 0, 'no body action may be issued for an unsupported furnace recipe');
});

test('gt_craft machine verify rejects a no-op insert with already-complete progress', () => {
    const recipe = makeRecipe({
        id: 'gtceu:macerator/raw_copper', type: 'gtceu:macerator', machine: 'gtceu:lv_macerator', tier: 'LV',
        euPerTick: 2, durationTicks: 200,
        inputs: [{ item: 'gtceu:raw_copper', count: 1, chance: 1, catalyst: false }],
        outputs: [{ item: 'gtceu:crushed_copper_ore', count: 2, chance: 1 }],
    });
    const idle = makeMachine({ progress: 200, maxProgress: 200, inputs: [mkSlot(0, null)], outputs: [mkSlot(1, null)] });
    const result = {
        path: 'machine',
        recipe,
        machineBefore: { source: 'pack', machine: idle },
        waitMachine: idle,
        waitMachineSource: 'pack',
        waitSawBelowMax: false,
        insertProofs: [{ item: 'gtceu:raw_copper', need: 1, before: { source: 'pack', machine: idle }, after: { source: 'pack', machine: idle } }],
        proofAfter: { source: 'pack', machine: idle },
        jobIds: ['job_1'],
    };
    const verdict = skillByName('gt_craft').verify({}, {}, { recipeId: recipe.id, count: 1 }, result);
    assert.equal(verdict.ok, false);
    assert.ok(verdict.checks.some((c) => c.name === 'machine_inserted:gtceu:raw_copper' && c.ok === false), JSON.stringify(verdict.checks));
    assert.ok(verdict.checks.some((c) => c.name === 'machine_progress_transition' && c.ok === false), JSON.stringify(verdict.checks));
});

test('machineIdleError blocks a busy, progressing or already-loaded machine', () => {
    assert.equal(machineIdleError(makeMachine()), null);
    assert.match(machineIdleError(makeMachine({ progress: 100, maxProgress: 200 })), /加工/);
    assert.match(machineIdleError(makeMachine({ status: 'working' })), /不是空闲/);
    assert.match(machineIdleError(makeMachine({ inputs: [mkSlot(0, { id: 'gtceu:raw_copper', count: 1 })] })), /已有/);
    assert.equal(machineIdleError(makeMachine({ progress: 200, maxProgress: 200 })), null, 'a finished, empty machine is idle');
});

test('gt_craft refuses to start on a machine that is already processing', async () => {
    const recipe = makeRecipe({
        id: 'gtceu:macerator/raw_copper', type: 'gtceu:macerator', machine: 'gtceu:lv_macerator', tier: 'LV',
        euPerTick: 2, durationTicks: 200,
        inputs: [{ item: 'gtceu:raw_copper', count: 1, chance: 1, catalyst: false }],
        outputs: [{ item: 'gtceu:crushed_copper_ore', count: 2, chance: 1 }],
    });
    const world = openMachineWorld({ player: [{ id: 'gtceu:raw_copper', count: 1 }, null] });
    world.inventorySlots[36] = mkSlot(36, { id: 'gtceu:raw_copper', count: 1 });
    world.machines[0].progress = 100;
    world.machines[0].maxProgress = 200;
    world.recipe = recipe;
    const ctx = makeCtx(world);
    const result = await skillByName('gt_craft').run(ctx, { recipeId: recipe.id, count: 1, position: { ...P } }, {});
    assert.equal(result.ok, false);
    assert.match(result.reason, /加工/);
    assert.equal(world.acts.length, 0, 'no click may be sent to a busy machine');
});

test('machineProof passes the body dimension and rejects a cross-dimension machine', async () => {
    let seen = null;
    const pack = {
        machine: async (query) => {
            seen = query;
            return makeMachine({ dimension: query.dimension });
        },
    };
    const proof = await machineProof({ pack }, { ...P }, 'minecraft:the_nether');
    assert.equal(seen.dimension, 'minecraft:the_nether');
    assert.equal(proof.machine?.dimension, 'minecraft:the_nether');
    assert.equal(proof.source, 'pack');

    const bad = await machineProof({
        pack: { machine: async () => makeMachine({ dimension: 'minecraft:overworld' }) },
    }, { ...P }, 'minecraft:the_nether');
    assert.equal(bad.machine, null);
    assert.match(bad.error, /dimension_mismatch/);
});

test('gt_craft refuses a machine recipe with fluid inputs or outputs', async () => {
    const recipe = makeRecipe({
        id: 'gtceu:chemical_reactor/fluid', type: 'gtceu:chemical_reactor', machine: 'gtceu:lv_chemical_reactor', tier: 'LV',
        euPerTick: 4, durationTicks: 100,
        inputs: [{ item: 'gtceu:raw_copper', count: 1, chance: 1, catalyst: false }],
        outputs: [{ item: 'gtceu:copper_dust', count: 1, chance: 1 }],
        fluidOutputs: [{ fluid: 'gtceu:steam', count: 100 }],
    });
    const world = openMachineWorld({ player: [{ id: 'gtceu:raw_copper', count: 1 }, null] });
    world.inventorySlots[36] = mkSlot(36, { id: 'gtceu:raw_copper', count: 1 });
    world.recipe = recipe;
    const ctx = makeCtx(world);
    const result = await skillByName('gt_craft').run(ctx, { recipeId: recipe.id, count: 1, position: { ...P } }, {});
    assert.equal(result.ok, false);
    assert.match(result.reason, /流体/);
    assert.equal(world.acts.length, 0);
});

// --- quest -----------------------------------------------------------------

test('gt_quest reads an available quest without changing it', async () => {
    const quest = makeQuest();
    const world = makeWorld({ quests: [quest] });
    const ctx = makeCtx(world);
    const args = { questId: quest.id };
    const skill = skillByName('gt_quest');

    const before = await ctx.state();
    const result = await skill.run(ctx, args, {});
    assert.equal(result.ok, true, result.reason);
    assert.equal(result.status, 'available');
    assert.equal(result.actionable, true);
    assert.equal(world.acts.length, 0, 'gt_quest must not write anything in M1');

    const after = await ctx.state();
    const verdict = skill.verify(before, after, args, result);
    assert.equal(verdict.ok, true, verdict.reason);
    assertChecksShape(verdict);
    assert.equal(after.quests[0].status, 'available');
});

test('gt_quest explains locked prerequisites and never fabricates completion', async () => {
    const locked = makeQuest({ status: 'locked', prerequisites: ['quest:basic_tools'] });
    const world = makeWorld({ quests: [locked] });
    const ctx = makeCtx(world);
    const args = { questId: locked.id };
    const skill = skillByName('gt_quest');
    const before = await ctx.state();
    const result = await skill.run(ctx, args, {});
    assert.equal(result.ok, true);
    assert.equal(result.actionable, false);
    assert.ok(result.reason.includes('前置'), result.reason);

    const after = await ctx.state();
    const verdict = skill.verify(before, after, args, result);
    assert.equal(verdict.ok, true, verdict.reason);
    assert.equal(after.quests[0].status, 'locked');
});

test('gt_quest fails clearly when the pack has no quest provider', async () => {
    const world = makeWorld();
    const ctx = makeCtx(world);
    const result = await skillByName('gt_quest').run(ctx, { questId: 'quest:missing' }, {});
    assert.equal(result.ok, false);
    assert.ok(result.reason.includes('没有任务'), result.reason);
});

test('gt_quest does not relabel body quest state as Pack authority', async () => {
    const quest = makeQuest();
    const world = makeWorld({ quests: [quest] });
    const ctx = makeCtx(world);
    ctx.pack = {}; // body state still has the quest, but no Pack provider exists
    const result = await skillByName('gt_quest').run(ctx, { questId: quest.id }, {});
    assert.equal(result.ok, false);
    assert.ok(result.reason.includes('没有任务'), result.reason);
});

// --- helpers ---------------------------------------------------------------

test('waitSatisfied is decidable only with progress fields', () => {
    assert.equal(waitSatisfied(makeMachine({ progress: 200 }), 'progress_complete').ok, true);
    assert.equal(waitSatisfied(makeMachine({ maxProgress: 0 }), 'progress_complete').decidable, false);
    assert.equal(waitSatisfied(makeMachine({ outputs: [mkSlot(1, { id: 'gtceu:crushed_copper_ore', count: 2 })] }), 'output_ready').ok, true);
    assert.equal(waitSatisfied(makeMachine({ status: 'idle' }), 'idle').ok, true);
});

test('args schemas reject malformed input', () => {
    const insert = skillByName('gt_insert').argsSchema;
    assert.ok(validateArgs(insert, { position: { ...P }, slot: 0, item: 'x', count: 0 }).length > 0);
    assert.deepEqual(validateArgs(insert, { position: { ...P }, slot: 0, item: 'x', count: 1 }), []);
});