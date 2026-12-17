import test from 'node:test';
import assert from 'node:assert/strict';
import { planCraft } from '../brain/gt_planner.mjs';

const RAW_COPPER = 'gtceu:raw_copper';
const CRUSHED_COPPER = 'gtceu:crushed_copper_ore';
const COPPER_DUST = 'gtceu:copper_dust';
const COPPER_INGOT = 'gtceu:copper_ingot';
const COPPER_PLATE = 'gtceu:copper_plate';

const MACERATOR = 'gtceu:lv_macerator';
const FURNACE = 'gtceu:lv_furnace';
const BENDER = 'gtceu:lv_bender';
const COMPRESSOR = 'gtceu:lv_compressor';
const CHEM_REACTOR = 'gtceu:lv_chemical_reactor';
const ALL_MACHINES = [MACERATOR, FURNACE, BENDER, COMPRESSOR, CHEM_REACTOR];

function recipe(over = {}) {
    return {
        schemaVersion: 'gtm.v1',
        id: 'gtceu:test/recipe',
        type: 'gtceu:test',
        machine: MACERATOR,
        tier: 'LV',
        euPerTick: 2,
        durationTicks: 200,
        inputs: [{ item: RAW_COPPER, count: 1, chance: 1, catalyst: false }],
        outputs: [{ item: CRUSHED_COPPER, count: 2, chance: 1 }],
        fluidInputs: [],
        fluidOutputs: [],
        fingerprint: 'sha256:test',
        ...over,
    };
}

function macerate(over = {}) {
    return recipe({ id: 'gtceu:macerator/raw_copper', ...over });
}

function smelt(over = {}) {
    return recipe({
        id: 'gtceu:electric_furnace/copper',
        machine: FURNACE,
        euPerTick: 4,
        durationTicks: 100,
        inputs: [{ item: CRUSHED_COPPER, count: 1, chance: 1, catalyst: false }],
        outputs: [{ item: COPPER_INGOT, count: 1, chance: 1 }],
        ...over,
    });
}

function plateRecipe(over = {}) {
    return recipe({
        id: 'gtceu:test/plate',
        machine: BENDER,
        euPerTick: 6,
        durationTicks: 100,
        inputs: [{ item: COPPER_INGOT, count: 1, chance: 1, catalyst: false }],
        outputs: [{ item: COPPER_PLATE, count: 1, chance: 1 }],
        ...over,
    });
}

function chain(from, to, machine = MACERATOR) {
    return recipe({
        id: `test:${from}>${to}`,
        machine,
        inputs: [{ item: to, count: 1, chance: 1, catalyst: false }],
        outputs: [{ item: from, count: 1, chance: 1 }],
    });
}

test('single craft step consumes inventory and reports EU/ticks', () => {
    const plan = planCraft({
        goal: CRUSHED_COPPER,
        count: 2,
        recipes: [macerate()],
        inventory: { [RAW_COPPER]: 1 },
        machines: [MACERATOR],
    });
    assert.equal(plan.ok, true);
    assert.deepEqual(plan.steps, [{
        kind: 'craft',
        recipeId: 'gtceu:macerator/raw_copper',
        machine: MACERATOR,
        tier: 'LV',
        count: 1,
        inputs: [{ item: RAW_COPPER, count: 1 }],
        outputs: [{ item: CRUSHED_COPPER, count: 2 }],
        euPerTick: 2,
        durationTicks: 200,
        depth: 0,
    }]);
    assert.deepEqual(plan.missing, []);
    assert.deepEqual(plan.cycles, []);
    assert.deepEqual(plan.cost, { eu: 400, ticks: 200 });
    assert.equal(plan.reason, 'ok');
});

test('planner writes the actual crafts count into the step', () => {
    const plan = planCraft({
        goal: CRUSHED_COPPER,
        count: 8,
        recipes: [macerate()],
        inventory: { [RAW_COPPER]: 4 },
        machines: [MACERATOR],
    });
    assert.equal(plan.ok, true, plan.reason);
    assert.equal(plan.steps.length, 1);
    assert.equal(plan.steps[0].count, 4, '8 output at 2 per craft means 4 crafts');
    assert.deepEqual(plan.steps[0].outputs, [{ item: CRUSHED_COPPER, count: 8 }]);
    assert.deepEqual(plan.steps[0].inputs, [{ item: RAW_COPPER, count: 4 }]);
});

test('two-level chain expands inputs before the parent craft', () => {
    const plan = planCraft({
        goal: COPPER_INGOT,
        count: 1,
        recipes: [macerate(), smelt()],
        inventory: { [RAW_COPPER]: 1 },
        machines: ALL_MACHINES,
    });
    assert.equal(plan.ok, true);
    assert.deepEqual(plan.steps.map((s) => s.recipeId), ['gtceu:macerator/raw_copper', 'gtceu:electric_furnace/copper']);
    assert.deepEqual(plan.steps.map((s) => s.depth), [1, 0]);
    assert.deepEqual(plan.steps[1].inputs, [{ item: CRUSHED_COPPER, count: 1 }]);
    assert.deepEqual(plan.cost, { eu: 800, ticks: 300 });
    assert.equal(plan.reason, 'ok');
});

test('alternative recipes: machine availability first, then lowest EU', () => {
    const cheap = plateRecipe({ id: 'gtceu:compressor/copper_plate', machine: COMPRESSOR, euPerTick: 2 });
    const costly = plateRecipe({ id: 'gtceu:bender/copper_plate', machine: BENDER, euPerTick: 6 });

    const onlyBender = planCraft({
        goal: COPPER_PLATE,
        count: 1,
        recipes: [cheap, costly],
        inventory: { [COPPER_INGOT]: 1 },
        machines: [BENDER],
    });
    assert.equal(onlyBender.ok, true);
    assert.equal(onlyBender.steps[0].recipeId, 'gtceu:bender/copper_plate');

    const both = planCraft({
        goal: COPPER_PLATE,
        count: 1,
        recipes: [costly, cheap],
        inventory: { [COPPER_INGOT]: 1 },
        machines: [BENDER, COMPRESSOR],
    });
    assert.equal(both.ok, true);
    assert.equal(both.steps[0].recipeId, 'gtceu:compressor/copper_plate');
    assert.deepEqual(both.cost, { eu: 200, ticks: 100 });
});

test('preferTier wins over a cheaper recipe when the tier is available', () => {
    const lv = plateRecipe({ id: 'test:plate_lv', machine: BENDER, euPerTick: 6, tier: 'LV' });
    const hv = plateRecipe({ id: 'test:plate_hv', machine: COMPRESSOR, euPerTick: 1, tier: 'HV' });

    const plain = planCraft({
        goal: COPPER_PLATE, count: 1, recipes: [lv, hv],
        inventory: { [COPPER_INGOT]: 1 }, machines: [BENDER, COMPRESSOR],
    });
    assert.equal(plain.steps[0].recipeId, 'test:plate_hv');

    const preferred = planCraft({
        goal: COPPER_PLATE, count: 1, recipes: [lv, hv],
        inventory: { [COPPER_INGOT]: 1 }, machines: [BENDER, COMPRESSOR],
        options: { preferTier: 'LV' },
    });
    assert.equal(preferred.steps[0].recipeId, 'test:plate_lv');
});

test('cycle is detected and returned without infinite recursion', () => {
    const aFromB = chain('test:a', 'test:b');
    const bFromA = chain('test:b', 'test:a');
    const plan = planCraft({
        goal: 'test:a',
        count: 1,
        recipes: [aFromB, bFromA],
        inventory: {},
        machines: [MACERATOR],
    });
    assert.equal(plan.ok, false);
    assert.deepEqual(plan.cycles, [['test:a', 'test:b', 'test:a']]);
    assert.deepEqual(plan.steps, []);
    assert.match(plan.reason, /cycle/);
});

test('a cyclic candidate is abandoned when another candidate can satisfy the goal', () => {
    const aFromB = chain('test:a', 'test:b');
    const bFromA = chain('test:b', 'test:a');
    const aFromC = chain('test:a', 'test:c');
    const plan = planCraft({
        goal: 'test:a',
        count: 1,
        recipes: [aFromB, bFromA, aFromC],
        inventory: { 'test:c': 1 },
        machines: [MACERATOR],
    });
    assert.equal(plan.ok, true);
    assert.deepEqual(plan.cycles, []);
    assert.deepEqual(plan.steps.map((s) => s.recipeId), ['test:test:a>test:c']);
});

test('missing raw material produces a gather leaf and missing entry', () => {
    const plan = planCraft({
        goal: CRUSHED_COPPER,
        count: 2,
        recipes: [macerate()],
        inventory: {},
        machines: [MACERATOR],
    });
    assert.equal(plan.ok, false);
    assert.deepEqual(plan.steps, [{ kind: 'gather', item: RAW_COPPER, count: 1, reason: 'no_recipe' }]);
    assert.deepEqual(plan.missing, [{ item: RAW_COPPER, count: 1 }]);
    assert.match(plan.reason, /no_recipe/);
});

test('partial inventory is deducted and only the remainder is missing', () => {
    const dustFromRaw = macerate({
        id: 'gtceu:macerator/copper_dust',
        inputs: [{ item: RAW_COPPER, count: 2, chance: 1, catalyst: false }],
        outputs: [{ item: COPPER_DUST, count: 2, chance: 1 }],
    });
    const plan = planCraft({
        goal: COPPER_DUST,
        count: 4,
        recipes: [dustFromRaw],
        inventory: { [RAW_COPPER]: 1 },
        machines: [MACERATOR],
    });
    assert.equal(plan.ok, false);
    assert.deepEqual(plan.missing, [{ item: RAW_COPPER, count: 3 }]);
    assert.deepEqual(plan.steps, [{ kind: 'gather', item: RAW_COPPER, count: 3, reason: 'no_recipe' }]);
});

test('recipe with no available machine fails with machine_missing', () => {
    const plan = planCraft({
        goal: CRUSHED_COPPER,
        count: 2,
        recipes: [macerate()],
        inventory: {},
        machines: ['gtceu:mv_macerator'],
    });
    assert.equal(plan.ok, false);
    assert.deepEqual(plan.missing, [{ item: CRUSHED_COPPER, count: 2 }]);
    assert.deepEqual(plan.steps, [{ kind: 'gather', item: CRUSHED_COPPER, count: 2, reason: 'machine_missing' }]);
    assert.match(plan.reason, /machine_missing/);
    assert.deepEqual(plan.cost, { eu: 0, ticks: 0 });
});

test('catalyst inputs are hinted but neither priced nor expanded', () => {
    const catalysed = recipe({
        id: 'gtceu:chemical_reactor/crushed_copper',
        machine: CHEM_REACTOR,
        inputs: [
            { item: RAW_COPPER, count: 1, chance: 1, catalyst: false },
            { item: 'gtceu:oxygen', count: 1, chance: 1, catalyst: true },
        ],
        outputs: [{ item: CRUSHED_COPPER, count: 2, chance: 1 }],
    });
    const plan = planCraft({
        goal: CRUSHED_COPPER,
        count: 2,
        recipes: [catalysed],
        inventory: { [RAW_COPPER]: 1 },
        machines: [CHEM_REACTOR],
    });
    assert.equal(plan.ok, true);
    assert.deepEqual(plan.steps[0].inputs, [{ item: RAW_COPPER, count: 1 }]);
    assert.deepEqual(plan.steps[0].catalysts, [{ item: 'gtceu:oxygen', count: 1 }]);
    assert.deepEqual(plan.missing, []);
    assert.deepEqual(plan.cost, { eu: 400, ticks: 200 });
    assert.match(plan.reason, /catalysts_not_priced/);
});

test('chance outputs are rejected by default and used as expected values when allowed', () => {
    const sifted = macerate({
        id: 'gtceu:macerator/sifted_copper',
        outputs: [{ item: CRUSHED_COPPER, count: 1, chance: 0.5 }],
    });
    const base = {
        goal: CRUSHED_COPPER,
        count: 2,
        recipes: [sifted],
        inventory: { [RAW_COPPER]: 10 },
        machines: [MACERATOR],
    };

    const strict = planCraft(base);
    assert.equal(strict.ok, false);
    assert.deepEqual(strict.steps, [{ kind: 'gather', item: CRUSHED_COPPER, count: 2, reason: 'chance_output_not_allowed' }]);
    assert.match(strict.reason, /chance_output_not_allowed/);

    const permissive = planCraft({ ...base, options: { allowChanceOutputs: true } });
    assert.equal(permissive.ok, true);
    assert.deepEqual(permissive.steps[0].outputs, [{ item: CRUSHED_COPPER, count: 2 }]);
    assert.deepEqual(permissive.steps[0].inputs, [{ item: RAW_COPPER, count: 4 }]);
    assert.deepEqual(permissive.cost, { eu: 1600, ticks: 800 });
    assert.match(permissive.reason, /chance_outputs_expected/);
});

test('maxDepth stops expansion with an explicit reason', () => {
    const recipes = [
        chain('test:a', 'test:b'),
        chain('test:b', 'test:c'),
        chain('test:c', 'test:d'),
        chain('test:d', 'test:e'),
    ];
    const plan = planCraft({
        goal: 'test:a',
        count: 1,
        recipes,
        inventory: { 'test:e': 1 },
        machines: [MACERATOR],
        options: { maxDepth: 2 },
    });
    assert.equal(plan.ok, false);
    assert.deepEqual(plan.missing, [{ item: 'test:d', count: 1 }]);
    assert.match(plan.reason, /max_depth_exceeded/);

    const deepEnough = planCraft({
        goal: 'test:a',
        count: 1,
        recipes,
        inventory: { 'test:e': 1 },
        machines: [MACERATOR],
        options: { maxDepth: 4 },
    });
    assert.equal(deepEnough.ok, true);
    assert.equal(deepEnough.steps.length, 4);
    assert.deepEqual(deepEnough.steps.map((s) => s.depth), [3, 2, 1, 0]);
});

test('maxNodes aborts deterministically', () => {
    const recipes = [
        chain('test:a', 'test:b'),
        chain('test:b', 'test:c'),
        chain('test:c', 'test:d'),
        chain('test:d', 'test:e'),
    ];
    const plan = planCraft({
        goal: 'test:a',
        count: 1,
        recipes,
        inventory: { 'test:e': 1 },
        machines: [MACERATOR],
        options: { maxNodes: 2 },
    });
    assert.equal(plan.ok, false);
    assert.match(plan.reason, /max_nodes_exceeded/);
    assert.deepEqual(plan.missing, [{ item: 'test:c', count: 1 }]);
});

test('fluid inputs are surfaced as an unexpanded constraint, not fabricated', () => {
    const wet = recipe({
        id: 'gtceu:chemical_reactor/wet',
        machine: CHEM_REACTOR,
        inputs: [{ item: RAW_COPPER, count: 1, chance: 1, catalyst: false }],
        outputs: [{ item: CRUSHED_COPPER, count: 2, chance: 1 }],
        fluidInputs: [{ fluid: 'gtceu:steam', count: 100 }],
        fluidOutputs: [{ fluid: 'gtceu:copper_sulfate_solution', count: 50, chance: 1 }],
    });
    const plan = planCraft({
        goal: CRUSHED_COPPER,
        count: 2,
        recipes: [wet],
        inventory: { [RAW_COPPER]: 1 },
        machines: [CHEM_REACTOR],
    });
    assert.equal(plan.ok, true);
    assert.deepEqual(plan.steps[0].fluidInputs, [{ fluid: 'gtceu:steam', count: 100 }]);
    assert.deepEqual(plan.steps[0].fluidOutputs, [{ fluid: 'gtceu:copper_sulfate_solution', count: 50, chance: 1 }]);
    assert.match(plan.reason, /fluid_not_expanded/);
});

test('identical input yields identical output regardless of input ordering', () => {
    const request = () => ({
        goal: COPPER_INGOT,
        count: 3,
        inventory: { [RAW_COPPER]: 3 },
        machines: [FURNACE, MACERATOR],
    });
    const first = planCraft({ ...request(), recipes: [smelt(), macerate()] });
    const second = planCraft({ ...request(), recipes: [macerate(), smelt()] });
    const third = planCraft({ ...request(), recipes: [smelt(), macerate()] });

    assert.equal(first.ok, true);
    assert.deepEqual(first, second);
    assert.deepEqual(first, third);
    assert.deepEqual(first.steps.map((s) => s.recipeId), ['gtceu:macerator/raw_copper', 'gtceu:electric_furnace/copper']);
    assert.deepEqual(first.cost, { eu: 2000, ticks: 700 });
});

test('a goal already covered by inventory is a no-op plan', () => {
    const plan = planCraft({
        goal: COPPER_PLATE,
        count: 2,
        recipes: [plateRecipe()],
        inventory: { [COPPER_PLATE]: 5 },
        machines: [BENDER],
    });
    assert.equal(plan.ok, true);
    assert.deepEqual(plan.steps, []);
    assert.deepEqual(plan.cost, { eu: 0, ticks: 0 });
    assert.equal(plan.reason, 'ok');
});

test('steam-only recipes are accepted with euPerTick 0 and steam surfaced as a hint', () => {
    const steamMacerator = 'gtceu:steam_macerator';
    const steamed = recipe({
        id: 'gtceu:steam_macerator/raw_copper',
        machine: steamMacerator,
        tier: 'STEAM',
        euPerTick: 0,
        durationTicks: 200,
        steamPerTick: 20,
    });
    const plan = planCraft({
        goal: CRUSHED_COPPER,
        count: 2,
        recipes: [steamed],
        inventory: { [RAW_COPPER]: 1 },
        machines: [steamMacerator],
    });
    assert.equal(plan.ok, true);
    assert.equal(plan.steps[0].euPerTick, 0);
    assert.deepEqual(plan.steps[0].constraints, {
        steamPerTick: 20,
        amperage: 1,
        parallel: 1,
        circuit: 0,
        overclock: false,
        chanceBoost: 0,
        maxChancedOutputs: 0,
    });
    assert.deepEqual(plan.cost, { eu: 0, ticks: 200 });
    assert.match(plan.reason, /steam_not_priced/);
});

test('circuit/overclock hints are reported but never expanded into EU or chance', () => {
    const hinted = recipe({
        id: 'gtceu:chemical_reactor/hinted',
        machine: CHEM_REACTOR,
        tier: 'LV',
        tierValue: 1,
        euPerTick: 2,
        durationTicks: 100,
        amperage: 2,
        parallel: 4,
        circuit: 3,
        overclock: true,
        chanceBoost: 0.25,
        maxChancedOutputs: 1,
        inputs: [{ item: RAW_COPPER, count: 1, chance: 1, catalyst: false }],
        outputs: [{ item: CRUSHED_COPPER, count: 1, chance: 0.5 }],
    });
    const plan = planCraft({
        goal: CRUSHED_COPPER,
        count: 2,
        recipes: [hinted],
        inventory: { [RAW_COPPER]: 10 },
        machines: [CHEM_REACTOR],
        options: { allowChanceOutputs: true },
    });
    assert.equal(plan.ok, true);
    assert.deepEqual(plan.steps[0].constraints, {
        steamPerTick: 0,
        amperage: 2,
        parallel: 4,
        circuit: 3,
        overclock: true,
        chanceBoost: 0.25,
        maxChancedOutputs: 1,
        tierValue: 1,
    });
    // chanceBoost is not applied: 2 / 0.5 = 4 crafts, not 2 / 0.75.
    assert.deepEqual(plan.steps[0].inputs, [{ item: RAW_COPPER, count: 4 }]);
    assert.deepEqual(plan.steps[0].outputs, [{ item: CRUSHED_COPPER, count: 2 }]);
    // overclock/parallel do not alter EU or duration.
    assert.deepEqual(plan.cost, { eu: 800, ticks: 400 });
    assert.match(plan.reason, /recipe_hints_not_expanded/);
});

test('a vanilla crafting recipe with zero EU is planned, not mistaken for a dead GT recipe', () => {
    const vanilla = recipe({
        id: 'minecraft:crafting_table',
        type: 'minecraft:crafting',
        machine: 'minecraft:crafting_table',
        euPerTick: 0,
        steamPerTick: 0,
        inputs: [{ item: 'minecraft:oak_planks', count: 1, chance: 1, catalyst: false }],
        outputs: [{ item: 'minecraft:crafting_table', count: 1, chance: 1 }],
    });
    const plan = planCraft({
        goal: 'minecraft:crafting_table',
        count: 1,
        recipes: [vanilla],
        inventory: { 'minecraft:oak_planks': 1 },
        machines: ['minecraft:crafting_table'],
    });
    assert.equal(plan.ok, true, plan.reason);
    assert.equal(plan.steps.length, 1);
    assert.equal(plan.steps[0].kind, 'craft');
    assert.equal(plan.steps[0].recipeId, 'minecraft:crafting_table');
});

test('a GT recipe with neither EU nor steam is skipped instead of priced at zero', () => {
    const dead = recipe({ id: 'gtceu:dead/recipe', euPerTick: 0 });
    const plan = planCraft({
        goal: CRUSHED_COPPER,
        count: 2,
        recipes: [dead],
        inventory: { [RAW_COPPER]: 1 },
        machines: [MACERATOR],
    });
    assert.equal(plan.ok, false);
    assert.deepEqual(plan.steps, [{ kind: 'gather', item: CRUSHED_COPPER, count: 2, reason: 'no_recipe' }]);
    assert.match(plan.reason, /no_recipe/);
});

test('a vanilla furnace recipe is refused with an explicit unsupported code', () => {
    const smelting = recipe({
        id: 'minecraft:iron_ingot_from_smelting_raw_iron',
        type: 'minecraft:smelting',
        machine: 'minecraft:furnace',
        tier: 'NONE',
        euPerTick: 0,
        steamPerTick: 0,
        durationTicks: 200,
        inputs: [{ item: 'minecraft:raw_iron', count: 1, chance: 1, catalyst: false }],
        outputs: [{ item: 'minecraft:iron_ingot', count: 1, chance: 1 }],
    });
    const plan = planCraft({
        goal: 'minecraft:iron_ingot',
        count: 1,
        recipes: [smelting],
        inventory: { 'minecraft:raw_iron': 1 },
        machines: ['minecraft:furnace'],
    });
    assert.equal(plan.ok, false, 'the body craft action cannot drive a furnace in M1');
    assert.match(plan.reason, /unsupported_furnace/);
});
