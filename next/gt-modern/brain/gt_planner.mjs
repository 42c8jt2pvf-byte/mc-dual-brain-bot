// gt_planner.mjs — deterministic GT Modern recipe DAG planner. No LLM, no I/O.
//
// Contract: planCraft({ goal, count, recipes, inventory, machines, options })
//   -> { ok, steps, missing, cycles, cost, reason }
//
// Rules (see contract/CONTRACT.md section 4):
//   1. Depth-first expansion; inputs are resolved before the crafting step is
//      appended, so `steps` is already in execution order (post-order).
//   2. Alternative recipes for one item: machine must be available (hard
//      filter), then preferTier match, then EU, then ticks, then recipe id.
//   3. `catalyst: true` inputs are reported in `step.catalysts`, never priced
//      and never expanded.
//   4. Outputs with chance < 1 are not deterministic: the recipe is rejected
//      unless `allowChanceOutputs`, which switches to expected counts and is
//      noted in `reason`.
//   5. fluidInputs/fluidOutputs ({fluid,count,chance?}) are surfaced on the step
//      and noted in `reason` as `fluid_not_expanded`; M1 does not expand fluids.
//   6. Cycles, maxDepth and maxNodes stop expansion with an explicit code.
//   7. Same input -> same output: no Math.random, no Date, all sorts total.
//   8. Steam-only recipes (euPerTick 0 + steamPerTick > 0) are accepted, per the
//      contract. EU cost stays 0 and steam burn is a constraint, not a price.
//   9. tierValue/amperage/parallel/circuit/overclock/chanceBoost/
//      maxChancedOutputs are carried as `step.constraints` hints with
//      conservative defaults when absent. They are never expanded: no
//      overclock EU math, no chanceBoost added to output chance, no parallel
//      yield multiplication. A recipe with euPerTick 0 and no steam is skipped.

import { isFurnaceRecipe } from './recipe_kinds.mjs';

const DEFAULTS = Object.freeze({
    maxDepth: 8,
    maxNodes: 2000,
    preferTier: null,
    allowChanceOutputs: false,
});

const EPS = 1e-9;

const cmpStr = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const round3 = (n) => Math.round(n * 1000) / 1000;

function emptyResult(reason) {
    return { ok: false, steps: [], missing: [], cycles: [], cost: { eu: 0, ticks: 0 }, reason };
}

function normalizeGoal(goal, count) {
    let item = null;
    let rawCount = count;
    if (typeof goal === 'string' && goal.length > 0) {
        item = goal;
    } else if (goal && typeof goal === 'object' && typeof goal.item === 'string' && goal.item.length > 0) {
        item = goal.item;
        if (goal.count !== undefined) rawCount = goal.count;
    }
    if (item === null) return { item: null, count: 0 };
    if (rawCount === undefined || rawCount === null) rawCount = 1;
    const n = Number(rawCount);
    const c = Number.isFinite(n) ? Math.floor(n) : 0;
    return { item, count: c };
}

function normalizeInventory(inventory) {
    const map = new Map();
    if (!inventory) return map;
    const entries = Array.isArray(inventory)
        ? inventory.filter((x) => x && typeof x.id === 'string').map((x) => [x.id, x.count])
        : Object.entries(inventory);
    for (const [id, raw] of entries) {
        if (typeof id !== 'string' || id.length === 0) continue;
        const n = Number(raw);
        if (!Number.isFinite(n) || n <= 0) continue;
        map.set(id, (map.get(id) || 0) + Math.floor(n));
    }
    return map;
}

function normalizeMachines(machines) {
    if (machines === undefined || machines === null) return null;
    const set = new Set();
    for (const entry of machines) {
        if (typeof entry === 'string') set.add(entry);
        else if (entry && typeof entry.id === 'string') set.add(entry.id);
    }
    return set;
}

function normalizeStacks(list) {
    if (!Array.isArray(list)) return [];
    const out = [];
    const index = new Map();
    for (const raw of list) {
        if (!raw || typeof raw.item !== 'string' || raw.item.length === 0) continue;
        const amount = Number(raw.count);
        if (!Number.isFinite(amount) || amount <= 0) continue;
        let chance = raw.chance === undefined || raw.chance === null ? 1 : Number(raw.chance);
        if (!Number.isFinite(chance)) chance = 1;
        chance = Math.min(1, Math.max(0, chance));
        const catalyst = raw.catalyst === true;
        const key = `${raw.item}|${chance}|${catalyst ? 'c' : 'm'}`;
        const at = index.get(key);
        if (at !== undefined) {
            out[at].count += Math.floor(amount);
            continue;
        }
        index.set(key, out.length);
        out.push({ item: raw.item, count: Math.floor(amount), chance, catalyst });
    }
    return out;
}

// Contract shape: {fluid, count, chance?}. M1 does not expand fluids; entries
// are surfaced as constraints only and scaled by the craft count.
function normalizeFluids(list) {
    if (!Array.isArray(list)) return [];
    const out = [];
    for (const raw of list) {
        if (!raw || typeof raw !== 'object') continue;
        if (typeof raw.fluid !== 'string' || raw.fluid.length === 0) continue;
        const amount = Math.floor(Number(raw.count));
        if (!Number.isFinite(amount) || amount < 0) continue;
        const entry = { fluid: raw.fluid, count: amount };
        if (raw.chance !== undefined && Number.isFinite(raw.chance)) {
            entry.chance = Math.min(1, Math.max(0, Number(raw.chance)));
        }
        out.push(entry);
    }
    return out;
}

// Selection hints added by the 2026-12-17 contract revision. They are reported
// as-is (with conservative defaults) and never converted into EU, yield or
// chance math. Returns null when the recipe carries none of them.
function normalizeConstraints(raw) {
    const hasHints = ['tierValue', 'steamPerTick', 'amperage', 'parallel', 'circuit', 'overclock', 'chanceBoost', 'maxChancedOutputs']
        .some((key) => raw[key] !== undefined);
    if (!hasHints) return null;
    const constraints = {
        steamPerTick: Number.isFinite(raw.steamPerTick) && raw.steamPerTick >= 0 ? raw.steamPerTick : 0,
        amperage: Number.isInteger(raw.amperage) && raw.amperage >= 1 ? raw.amperage : 1,
        parallel: Number.isInteger(raw.parallel) && raw.parallel >= 1 ? raw.parallel : 1,
        circuit: Number.isInteger(raw.circuit) && raw.circuit >= 0 ? raw.circuit : 0,
        overclock: raw.overclock === true,
        chanceBoost: Number.isFinite(raw.chanceBoost) && raw.chanceBoost >= 0 ? raw.chanceBoost : 0,
        maxChancedOutputs: Number.isInteger(raw.maxChancedOutputs) && raw.maxChancedOutputs >= 0 ? raw.maxChancedOutputs : 0,
    };
    if (Number.isInteger(raw.tierValue) && raw.tierValue >= 0) constraints.tierValue = raw.tierValue;
    return constraints;
}

function normalizeRecipe(raw) {
    if (!raw || typeof raw !== 'object') return null;
    if (typeof raw.id !== 'string' || raw.id.length === 0) return null;
    if (typeof raw.machine !== 'string' || raw.machine.length === 0) return null;
    const euPerTick = Number.isFinite(raw.euPerTick) && raw.euPerTick >= 0 ? raw.euPerTick : 0;
    const steamPerTick = Number.isFinite(raw.steamPerTick) && raw.steamPerTick >= 0 ? raw.steamPerTick : 0;
    // GT recipes need EU or steam; vanilla crafting/smelting legitimately has neither.
    const vanilla = String(raw.machine || '').startsWith('minecraft:') || String(raw.type || '').startsWith('minecraft:');
    if (euPerTick === 0 && steamPerTick === 0 && !vanilla) return null;
    const outputs = normalizeStacks(raw.outputs);
    if (outputs.length === 0) return null;
    const inputs = normalizeStacks(raw.inputs);
    inputs.sort((a, b) => cmpStr(a.item, b.item) || (a.catalyst === b.catalyst ? 0 : a.catalyst ? 1 : -1));
    outputs.sort((a, b) => cmpStr(a.item, b.item) || b.chance - a.chance || b.count - a.count);
    return {
        id: raw.id,
        machine: raw.machine,
        tier: typeof raw.tier === 'string' ? raw.tier : '',
        euPerTick,
        durationTicks: Number.isInteger(raw.durationTicks) && raw.durationTicks > 0 ? raw.durationTicks : 1,
        steamPerTick,
        inputs,
        outputs,
        fluidInputs: normalizeFluids(raw.fluidInputs),
        fluidOutputs: normalizeFluids(raw.fluidOutputs),
        constraints: normalizeConstraints(raw),
        // The body's `craft` action only drives a crafting table/recipe book.
        // Furnace-style blocks need a Pack-authoritative BlockEntity readback
        // that M1 does not have, so they must not be planned as executable.
        unsupported: isFurnaceRecipe(raw) ? 'unsupported_furnace' : null,
    };
}

function targetYield(recipe, item, allowChance) {
    let best = null;
    for (const out of recipe.outputs) {
        if (out.item !== item) continue;
        if (out.chance >= 1) return { yield: out.count, expected: false };
        if (allowChance && out.chance > 0) {
            const expected = out.count * out.chance;
            if (best === null || expected > best.yield) best = { yield: expected, expected: true };
        }
    }
    return best;
}

function mergeGathers(steps) {
    const merged = [];
    const index = new Map();
    for (const step of steps) {
        if (step.kind !== 'gather') {
            merged.push(step);
            continue;
        }
        const key = `${step.item}|${step.reason}`;
        const at = index.get(key);
        if (at === undefined) {
            index.set(key, merged.length);
            merged.push({ ...step });
        } else {
            merged[at].count += step.count;
        }
    }
    return merged;
}

function aggregateMissing(entries) {
    const map = new Map();
    for (const entry of entries) map.set(entry.item, (map.get(entry.item) || 0) + entry.count);
    return [...map.entries()]
        .sort((a, b) => cmpStr(a[0], b[0]))
        .map(([item, count]) => ({ item, count }));
}

export function planCraft(input = {}) {
    const options = input.options && typeof input.options === 'object' ? input.options : {};
    const maxDepth = Number.isInteger(options.maxDepth) && options.maxDepth >= 0 ? options.maxDepth : DEFAULTS.maxDepth;
    const maxNodes = Number.isInteger(options.maxNodes) && options.maxNodes >= 1 ? options.maxNodes : DEFAULTS.maxNodes;
    const preferTier = typeof options.preferTier === 'string' && options.preferTier.length > 0
        ? options.preferTier.toUpperCase()
        : null;
    const allowChanceOutputs = options.allowChanceOutputs === true;

    const goal = normalizeGoal(input.goal, input.count);
    if (goal.item === null) return emptyResult('failed: invalid_goal');
    if (goal.count <= 0) return emptyResult('failed: invalid_count');

    const recipes = [];
    const seenIds = new Set();
    for (const raw of Array.isArray(input.recipes) ? input.recipes : []) {
        const recipe = normalizeRecipe(raw);
        if (recipe === null || seenIds.has(recipe.id)) continue;
        seenIds.add(recipe.id);
        recipes.push(recipe);
    }

    const byOutput = new Map();
    for (const recipe of recipes) {
        for (const out of recipe.outputs) {
            if (out.chance <= 0) continue;
            if (!byOutput.has(out.item)) byOutput.set(out.item, []);
            const list = byOutput.get(out.item);
            if (!list.includes(recipe)) list.push(recipe);
        }
    }
    for (const list of byOutput.values()) list.sort((a, b) => cmpStr(a.id, b.id));

    const inv = normalizeInventory(input.inventory);
    const machineSet = normalizeMachines(input.machines);

    const steps = [];
    const missing = [];
    const cycles = [];
    const cycleKeys = new Set();
    const reasonCodes = new Set();
    const notes = new Set();
    if (machineSet === null) notes.add('machines_unconstrained');

    let eu = 0;
    let ticks = 0;
    let nodes = 0;
    let aborted = false;

    function capture() {
        return {
            inv: new Map(inv),
            steps: steps.slice(),
            missing: missing.slice(),
            cycles: cycles.slice(),
            cycleKeys: new Set(cycleKeys),
            reasonCodes: new Set(reasonCodes),
            notes: new Set(notes),
            eu,
            ticks,
            aborted,
        };
    }

    function apply(snapshot) {
        inv.clear();
        for (const [key, value] of snapshot.inv) inv.set(key, value);
        steps.length = 0;
        for (const step of snapshot.steps) steps.push(step);
        missing.length = 0;
        for (const entry of snapshot.missing) missing.push(entry);
        cycles.length = 0;
        for (const cycle of snapshot.cycles) cycles.push(cycle);
        cycleKeys.clear();
        for (const key of snapshot.cycleKeys) cycleKeys.add(key);
        reasonCodes.clear();
        for (const code of snapshot.reasonCodes) reasonCodes.add(code);
        notes.clear();
        for (const note of snapshot.notes) notes.add(note);
        eu = snapshot.eu;
        ticks = snapshot.ticks;
        aborted = snapshot.aborted;
    }

    function recordCycle(raw) {
        const body = raw.slice(0, -1).filter((x) => typeof x === 'string');
        if (body.length === 0) return;
        let start = 0;
        for (let i = 1; i < body.length; i += 1) {
            if (cmpStr(body[i], body[start]) < 0) start = i;
        }
        const rotated = body.slice(start).concat(body.slice(0, start));
        const key = rotated.join('>');
        if (cycleKeys.has(key)) return;
        cycleKeys.add(key);
        cycles.push(rotated.concat(rotated[0]));
        reasonCodes.add('cycle');
    }

    function failNode(item, need, code) {
        reasonCodes.add(code);
        missing.push({ item, count: need });
        steps.push({ kind: 'gather', item, count: need, reason: code });
    }

    function candidatesFor(item, need) {
        const all = byOutput.get(item);
        if (!all || all.length === 0) return { list: [], code: 'no_recipe' };
        const supported = all.filter((r) => !r.unsupported);
        const byMachine = machineSet === null ? supported : supported.filter((r) => machineSet.has(r.machine));
        const list = [];
        for (const recipe of byMachine) {
            const target = targetYield(recipe, item, allowChanceOutputs);
            if (target === null) continue;
            const crafts = Math.max(1, Math.ceil(need / target.yield - EPS));
            const tierRank = preferTier === null ? 0 : (String(recipe.tier).toUpperCase() === preferTier ? 0 : 1);
            list.push({
                recipe,
                target,
                crafts,
                tierRank,
                eu: recipe.euPerTick * recipe.durationTicks * crafts,
                ticks: recipe.durationTicks * crafts,
            });
        }
        if (list.length === 0) {
            const code = byMachine.length === 0
                ? (supported.length === 0 ? 'unsupported_furnace' : 'machine_missing')
                : 'chance_output_not_allowed';
            return { list: [], code };
        }
        list.sort((a, b) => a.tierRank - b.tierRank || a.eu - b.eu || a.ticks - b.ticks || cmpStr(a.recipe.id, b.recipe.id));
        return { list, code: null };
    }

    function tryCraft(candidate, item, need, depth, path) {
        const { recipe, target, crafts } = candidate;
        if (target.expected) notes.add('chance_outputs_expected');
        const childPath = path.concat(item);
        const materials = [];
        const catalysts = [];
        for (const raw of recipe.inputs) {
            const amount = raw.count * crafts;
            if (raw.catalyst) catalysts.push({ item: raw.item, count: amount });
            else materials.push({ item: raw.item, count: amount });
        }
        const scaleFluid = (f) => {
            const entry = { fluid: f.fluid, count: f.count * crafts };
            if (f.chance !== undefined) entry.chance = f.chance;
            return entry;
        };
        const fluidInputs = recipe.fluidInputs.map(scaleFluid);
        const fluidOutputs = recipe.fluidOutputs.map(scaleFluid);
        if (fluidInputs.length > 0 || fluidOutputs.length > 0) notes.add('fluid_not_expanded');
        if (catalysts.length > 0) notes.add('catalysts_not_priced');
        if (recipe.steamPerTick > 0) notes.add('steam_not_priced');
        const hints = recipe.constraints;
        if (hints !== null && (
            hints.circuit !== 0
            || hints.overclock === true
            || hints.chanceBoost > 0
            || hints.maxChancedOutputs > 0
            || hints.parallel > 1
            || hints.amperage > 1
        )) {
            notes.add('recipe_hints_not_expanded');
        }

        for (const material of materials) {
            if (!needItem(material.item, material.count, depth + 1, childPath)) return false;
        }

        const outputs = [];
        for (const out of recipe.outputs) {
            if (out.chance >= 1) outputs.push({ item: out.item, count: out.count * crafts });
            else if (allowChanceOutputs && out.chance > 0) {
                outputs.push({ item: out.item, count: round3(out.count * out.chance * crafts) });
            }
        }

        const guaranteed = recipe.outputs
            .filter((out) => out.item === item && out.chance >= 1)
            .reduce((sum, out) => sum + out.count * crafts, 0);
        const spare = guaranteed - need;
        if (spare > 0) inv.set(item, (inv.get(item) || 0) + spare);

        eu += recipe.euPerTick * recipe.durationTicks * crafts;
        ticks += recipe.durationTicks * crafts;

        const step = {
            kind: 'craft',
            recipeId: recipe.id,
            machine: recipe.machine,
            tier: recipe.tier,
            count: crafts,
            inputs: materials,
            outputs,
            euPerTick: recipe.euPerTick,
            durationTicks: recipe.durationTicks,
            depth,
        };
        if (catalysts.length > 0) step.catalysts = catalysts;
        if (fluidInputs.length > 0) step.fluidInputs = fluidInputs;
        if (fluidOutputs.length > 0) step.fluidOutputs = fluidOutputs;
        if (hints !== null) step.constraints = hints;
        steps.push(step);
        return true;
    }

    function needItem(item, need, depth, path) {
        if (need <= 0) return true;

        const have = inv.get(item) || 0;
        if (have > 0) {
            const use = Math.min(have, need);
            const left = have - use;
            if (left > 0) inv.set(item, left);
            else inv.delete(item);
            need -= use;
            if (need === 0) return true;
        }

        if (aborted) return false;

        const at = path.indexOf(item);
        if (at !== -1) {
            recordCycle(path.slice(at).concat(item));
            return false;
        }

        if (depth > maxDepth) {
            failNode(item, need, 'max_depth_exceeded');
            return false;
        }

        nodes += 1;
        if (nodes > maxNodes) {
            aborted = true;
            failNode(item, need, 'max_nodes_exceeded');
            return false;
        }

        const { list, code } = candidatesFor(item, need);
        if (list.length === 0) {
            failNode(item, need, code);
            return false;
        }

        let firstFailure = null;
        for (const candidate of list) {
            const pre = capture();
            if (tryCraft(candidate, item, need, depth, path)) return true;
            const hitLimit = aborted;
            if (firstFailure === null) firstFailure = capture();
            apply(pre);
            if (hitLimit) {
                aborted = true;
                break;
            }
        }
        if (firstFailure === null) {
            failNode(item, need, 'no_recipe');
            return false;
        }
        apply(firstFailure);
        return false;
    }

    const goalOk = needItem(goal.item, goal.count, 0, []);
    const ok = goalOk && !aborted && missing.length === 0 && cycles.length === 0;

    const codes = [...reasonCodes].sort(cmpStr);
    let reason;
    if (ok) {
        const noteList = [...notes].sort(cmpStr);
        reason = noteList.length > 0 ? `ok; ${noteList.join(', ')}` : 'ok';
    } else {
        reason = codes.length > 0 ? `failed: ${codes.join(', ')}` : 'failed';
    }

    cycles.sort((a, b) => cmpStr(a.join('>'), b.join('>')));

    return {
        ok,
        steps: mergeGathers(steps),
        missing: aggregateMissing(missing),
        cycles,
        cost: { eu: round3(eu), ticks: round3(ticks) },
        reason,
    };
}
