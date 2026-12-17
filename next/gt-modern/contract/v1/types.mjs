// GTM v1 contract validators. No dependencies; used by brain, body bridge and tests.
// The contract is intentionally permissive on optional fields but strict on:
// schema version, action whitelist, machine state, job evidence source, and pack fingerprint.

export const SCHEMA_VERSION = 'gtm.v1';

export const ACTION_KINDS = Object.freeze([
    'chat', 'goto', 'goto_player', 'mine', 'place', 'use_block', 'use_item', 'attack',
    'equip', 'drop', 'pickup', 'sleep', 'craft', 'container_click', 'container_close',
    'gui_click', 'gui_key', 'gui_type', 'baritone', 'wait', 'screenshot',
]);

export const JOB_STATUSES = Object.freeze(['accepted', 'running', 'done', 'failed', 'cancelled', 'unknown']);
export const CLICK_TYPES = Object.freeze(['pickup', 'quick_move', 'swap', 'throw', 'quick_craft', 'pickup_all']);
export const BARITONE_COMMANDS = Object.freeze(['goto', 'mine', 'build', 'stop', 'cancel']);
export const PACK_PROVIDERS = Object.freeze(['items', 'fluids', 'tags', 'recipes', 'machines', 'quests']);
export const CHECK_SOURCES = Object.freeze(['body', 'pack', 'server']);

// Physical actions that must be confirmed by the authoritative side, not only by the body.
export const WORLD_ACTION_KINDS = Object.freeze([
    'mine', 'place', 'use_block', 'use_item', 'attack', 'equip', 'drop', 'pickup',
    'sleep', 'craft', 'container_click', 'container_close', 'baritone',
]);
export const BODY_ONLY_KINDS = Object.freeze(['chat', 'goto', 'goto_player', 'wait', 'screenshot', 'gui_click', 'gui_key', 'gui_type']);

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isStr = (v, min = 1, max = 256) => typeof v === 'string' && v.length >= min && v.length <= max;
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const isInt = (v) => Number.isInteger(v);
const isPos = (v) => isObj(v) && isNum(v.x) && isNum(v.y) && isNum(v.z);
const isItem = (v) => isObj(v) && isStr(v.id) && isInt(v.count) && v.count >= 0 && v.count <= 64 &&
    (v.nbtHash === null || v.nbtHash === undefined || isStr(v.nbtHash, 1, 128));
const isSlot = (v) => isObj(v) && isInt(v.slot) && v.slot >= 0 && v.slot < 400 &&
    (v.empty === true || (v.item === null || isItem(v.item)));
const isFluid = (v) => isObj(v) && isStr(v.fluid) && isInt(v.count) && v.count >= 0 &&
    (v.chance === undefined || (isNum(v.chance) && v.chance >= 0 && v.chance <= 1));

function push(errors, condition, message) {
    if (!condition) errors.push(message);
}

function checkVersion(errors, value) {
    push(errors, value?.schemaVersion === SCHEMA_VERSION, `schemaVersion must be ${SCHEMA_VERSION}`);
}

function validateSlots(errors, slots, path) {
    push(errors, Array.isArray(slots), `${path} must be array`);
    for (const [i, slot] of (slots || []).entries()) {
        push(errors, isSlot(slot), `${path}[${i}] invalid slot`);
    }
}

export function validateItemStack(value, path = 'item') {
    const errors = [];
    push(errors, isItem(value), `${path} must be {id,count,nbtHash?}`);
    if (isItem(value) && value.count === 0) errors.push(`${path}.count must be > 0`);
    return errors;
}

export function validateCheck(value, path = 'check') {
    const errors = [];
    push(errors, isObj(value), `${path} must be object`);
    if (isObj(value)) {
        push(errors, isStr(value.name, 1, 80), `${path}.name is required`);
        push(errors, typeof value.ok === 'boolean', `${path}.ok must be boolean`);
        push(errors, CHECK_SOURCES.includes(value.source), `${path}.source must be one of ${CHECK_SOURCES.join(',')}`);
        if (value.expected !== undefined) push(errors, isObj(value.expected) || isNum(value.expected) || isStr(value.expected), `${path}.expected must be scalar or object`);
        if (value.actual !== undefined) push(errors, isObj(value.actual) || isNum(value.actual) || isStr(value.actual), `${path}.actual must be scalar or object`);
    }
    return errors;
}

export function validateState(value) {
    const errors = [];
    if (!isObj(value)) return ['state must be an object'];
    checkVersion(errors, value);
    push(errors, isStr(value.fingerprint, 1, 128), 'state.fingerprint is required');
    const b = value.body;
    push(errors, isObj(b), 'state.body is required');
    if (isObj(b)) {
        push(errors, isStr(b.username, 1, 32), 'state.body.username is required');
        push(errors, typeof b.connected === 'boolean', 'state.body.connected must be boolean');
        push(errors, typeof b.op === 'boolean', 'state.body.op must be boolean');
        if (b.permissionLevel !== undefined) push(errors, isInt(b.permissionLevel) && b.permissionLevel >= 0 && b.permissionLevel <= 4, 'state.body.permissionLevel invalid');
        push(errors, isStr(b.dimension, 1, 128), 'state.body.dimension is required');
        push(errors, isPos(b.position), 'state.body.position must be {x,y,z}');
        push(errors, isNum(b.health) && b.health >= 0 && b.health <= 20, 'state.body.health must be 0..20');
        push(errors, isNum(b.food) && b.food >= 0 && b.food <= 20, 'state.body.food must be 0..20');
        push(errors, b.gameMode === 'survival', 'state.body.gameMode must be survival');
    }
    push(errors, isObj(value.inventory), 'state.inventory is required');
    if (isObj(value.inventory)) {
        push(errors, isInt(value.inventory.selectedSlot), 'state.inventory.selectedSlot must be integer');
        validateSlots(errors, value.inventory.slots, 'state.inventory.slots');
    }
    if (value.container !== null && value.container !== undefined) {
        push(errors, isObj(value.container), 'state.container must be null or object');
        if (isObj(value.container)) {
            push(errors, isStr(value.container.id, 1, 128), 'state.container.id is required');
            push(errors, isStr(value.container.session, 1, 64), 'state.container.session is required (menu session id)');
            validateSlots(errors, value.container.slots, 'state.container.slots');
        }
    }
    if (value.world !== undefined) {
        push(errors, isObj(value.world), 'state.world must be an object');
        if (isObj(value.world)) {
            push(errors, value.world.timeOfDay === undefined || isInt(value.world.timeOfDay), 'state.world.timeOfDay must be integer');
            push(errors, value.world.weather === undefined || ['clear', 'rain', 'thunder'].includes(value.world.weather), 'state.world.weather invalid');
        }
    }
    push(errors, Array.isArray(value.machines), 'state.machines must be array');
    for (const [i, m] of (value.machines || []).entries()) {
        errors.push(...validateMachine(m).map(e => `state.machines[${i}]: ${e}`));
    }
    push(errors, Array.isArray(value.events), 'state.events must be array');
    return errors;
}

export function validateAction(value) {
    const errors = [];
    if (!isObj(value)) return ['action must be an object'];
    checkVersion(errors, value);
    push(errors, isStr(value.id, 1, 80), 'action.id is required');
    push(errors, ACTION_KINDS.includes(value.kind), `action.kind must be one of ${ACTION_KINDS.join(',')}`);
    push(errors, isObj(value.args), 'action.args must be an object');
    if (value.timeoutMs !== undefined) push(errors, isInt(value.timeoutMs) && value.timeoutMs > 0 && value.timeoutMs <= 600000, 'action.timeoutMs must be 1..600000');
    const a = isObj(value.args) ? value.args : {};
    switch (value.kind) {
        case 'chat':
            push(errors, isStr(a.text, 1, 256) && !a.text.startsWith('/'), 'chat.text must be non-empty and must not start with /');
            break;
        case 'goto':
            push(errors, isPos(a.position), 'goto.args.position is required');
            push(errors, a.range === undefined || (isNum(a.range) && a.range >= 1 && a.range <= 64), 'goto.args.range must be 1..64');
            break;
        case 'goto_player':
            push(errors, isStr(a.player_name, 1, 32), 'goto_player.args.player_name is required');
            break;
        case 'mine':
        case 'place':
        case 'use_block':
            push(errors, isPos(a.position), `${value.kind}.args.position is required`);
            if (value.kind === 'place') push(errors, isStr(a.item, 1, 128), 'place.args.item is required');
            if (value.kind === 'use_block' && a.item !== undefined) push(errors, isStr(a.item, 1, 128), 'use_block.args.item invalid');
            break;
        case 'use_item':
            push(errors, a.item === undefined || isStr(a.item, 1, 128), 'use_item.args.item invalid');
            push(errors, a.hand === undefined || ['main', 'off'].includes(a.hand), 'use_item.args.hand invalid');
            break;
        case 'attack':
            push(errors, isStr(a.entity, 1, 64) || isStr(a.entity_name, 1, 64) || isInt(a.entity_id), 'attack.args needs entity/entity_name/entity_id');
            push(errors, a.times === undefined || (isInt(a.times) && a.times >= 1 && a.times <= 100), 'attack.args.times must be 1..100');
            break;
        case 'container_click':
            push(errors, isInt(a.slot) && a.slot >= 0 && a.slot < 400, 'container_click.args.slot must be 0..399');
            push(errors, isStr(a.session, 1, 64), 'container_click.args.session is required (current menu session)');
            push(errors, a.clickType === undefined || CLICK_TYPES.includes(a.clickType), `container_click.args.clickType must be one of ${CLICK_TYPES.join(',')}`);
            push(errors, a.button === undefined || (isInt(a.button) && a.button >= 0 && a.button <= 2), 'container_click.args.button must be 0..2');
            push(errors, a.hotbarIndex === undefined || (isInt(a.hotbarIndex) && a.hotbarIndex >= 0 && a.hotbarIndex <= 8), 'container_click.args.hotbarIndex must be 0..8');
            push(errors, a.times === undefined || (isInt(a.times) && a.times >= 1 && a.times <= 64), 'container_click.args.times must be 1..64');
            break;
        case 'container_close':
            push(errors, a.session === undefined || isStr(a.session, 1, 64), 'container_close.args.session invalid');
            break;
        case 'gui_click':
            push(errors, isStr(a.widgetId, 1, 128) || isStr(a.label, 1, 64), 'gui_click.args.widgetId or label is required');
            break;
        case 'gui_key':
            push(errors, isStr(a.key, 1, 64), 'gui_key.args.key is required');
            break;
        case 'gui_type':
            push(errors, isStr(a.text, 1, 256), 'gui_type.args.text is required');
            break;
        case 'baritone':
            push(errors, BARITONE_COMMANDS.includes(a.command), `baritone.args.command must be one of ${BARITONE_COMMANDS.join(',')}`);
            if (a.command === 'goto') push(errors, isPos(a.position), 'baritone goto needs position');
            if (a.command === 'mine') push(errors, isPos(a.position) || isStr(a.block, 1, 128), 'baritone mine needs position or block');
            if (a.command === 'build') push(errors, isStr(a.blueprint, 1, 80), 'baritone build needs blueprint');
            if (a.command === 'stop' || a.command === 'cancel') push(errors, a.position === undefined && a.block === undefined && a.blueprint === undefined, 'baritone stop/cancel takes no target');
            break;
        case 'wait':
            push(errors, isInt(a.ms) && a.ms >= 0 && a.ms <= 60000, 'wait.args.ms must be 0..60000');
            break;
        case 'drop':
            push(errors, isStr(a.item, 1, 128), 'drop.args.item is required');
            push(errors, a.count === undefined || (isInt(a.count) && a.count >= 1 && a.count <= 64), 'drop.args.count must be 1..64');
            break;
        case 'equip':
            push(errors, isStr(a.item, 1, 128), 'equip.args.item is required');
            break;
        case 'pickup':
            push(errors, a.radius === undefined || (isNum(a.radius) && a.radius >= 0 && a.radius <= 32), 'pickup.args.radius must be 0..32');
            break;
        case 'sleep':
            push(errors, a.position === undefined || isPos(a.position), 'sleep.args.position invalid');
            break;
        case 'craft':
            push(errors, isStr(a.recipeId, 1, 160), 'craft.args.recipeId is required');
            push(errors, isInt(a.count) && a.count >= 1 && a.count <= 64, 'craft.args.count must be 1..64');
            break;
        case 'screenshot':
            push(errors, a.label === undefined || isStr(a.label, 1, 80), 'screenshot.args.label invalid');
            break;
        default:
            break;
    }
    return errors;
}

export function validateJob(value) {
    const errors = [];
    if (!isObj(value)) return ['job must be an object'];
    checkVersion(errors, value);
    push(errors, isStr(value.id, 1, 80), 'job.id is required');
    push(errors, isStr(value.kind, 1, 40), 'job.kind is required');
    push(errors, JOB_STATUSES.includes(value.status), `job.status must be one of ${JOB_STATUSES.join(',')}`);
    if (value.status === 'done') {
        push(errors, isObj(value.evidence), 'done job must carry evidence');
        if (isObj(value.evidence)) {
            const checks = value.evidence.checks;
            push(errors, Array.isArray(checks) && checks.length > 0, 'done job evidence.checks must be non-empty');
            for (const [i, c] of (checks || []).entries()) errors.push(...validateCheck(c, `job.evidence.checks[${i}]`));
        }
    }
    if (value.status === 'failed') push(errors, isObj(value.error) && isStr(value.error.code, 1, 64), 'failed job must carry error.code');
    return errors;
}

// Brain-level acceptance: a body job's `done` is not enough for a world action.
// The orchestrator must add at least one authoritative (pack/server) check before
// it advances the mission step. This is deliberately separate from validateJob:
// the body cannot see Pack, and must not fabricate a pack check.
export function validateAcceptance(value) {
    const errors = [];
    if (!isObj(value)) return ['acceptance must be an object'];
    push(errors, isStr(value.kind, 1, 40), 'acceptance.kind is required');
    push(errors, Array.isArray(value.checks) && value.checks.length > 0, 'acceptance.checks must be non-empty');
    for (const [i, c] of (value.checks || []).entries()) errors.push(...validateCheck(c, `acceptance.checks[${i}]`));
    push(errors, (value.checks || []).every(c => c?.ok === true), 'acceptance cannot contain a failed check');
    if (WORLD_ACTION_KINDS.includes(value.kind)) {
        push(errors, (value.checks || []).some(c => (c?.source === 'pack' || c?.source === 'server') && c?.ok === true),
            `acceptance for ${value.kind} needs at least one passing pack/server check`);
    }
    return errors;
}

export function validateMachine(value) {
    const errors = [];
    if (!isObj(value)) return ['machine must be an object'];
    checkVersion(errors, value);
    push(errors, isStr(value.fingerprint, 1, 128), 'machine.fingerprint is required');
    push(errors, isStr(value.id, 1, 128), 'machine.id is required');
    push(errors, isPos(value.position), 'machine.position is required');
    push(errors, isStr(value.dimension, 1, 128), 'machine.dimension is required');
    push(errors, isStr(value.tier, 1, 16), 'machine.tier is required');
    push(errors, isNum(value.euStored) && value.euStored >= 0, 'machine.euStored must be >= 0');
    push(errors, isNum(value.euCapacity) && value.euCapacity >= 0, 'machine.euCapacity must be >= 0');
    push(errors, isInt(value.progress) && value.progress >= 0, 'machine.progress must be integer >= 0');
    push(errors, isInt(value.maxProgress) && value.maxProgress >= 0, 'machine.maxProgress must be integer >= 0');
    push(errors, value.recipeId === null || value.recipeId === undefined || isStr(value.recipeId, 1, 160), 'machine.recipeId invalid');
    validateSlots(errors, value.inputs, 'machine.inputs');
    validateSlots(errors, value.outputs, 'machine.outputs');
    for (const [i, slot] of [...(value.inputs || []), ...(value.outputs || [])].entries()) {
        if (slot && slot.handlerSlot !== undefined) push(errors, isInt(slot.handlerSlot) && slot.handlerSlot >= 0, `machine slot[${i}].handlerSlot invalid`);
    }
    push(errors, Array.isArray(value.fluidInputs), 'machine.fluidInputs must be array');
    push(errors, Array.isArray(value.fluidOutputs), 'machine.fluidOutputs must be array');
    if (value.maintenance !== undefined) push(errors, isObj(value.maintenance), 'machine.maintenance must be object');
    if (value.structure !== undefined) push(errors, isObj(value.structure), 'machine.structure must be object');
    push(errors, isStr(value.source, 1, 40), 'machine.source is required');
    return errors;
}

export function validateServer(value) {
    const errors = [];
    if (!isObj(value)) return ['server must be an object'];
    checkVersion(errors, value);
    push(errors, isStr(value.fingerprint, 1, 128), 'server.fingerprint is required');
    push(errors, Array.isArray(value.tps) && value.tps.every(isNum), 'server.tps must be number[]');
    push(errors, Array.isArray(value.mspt) && value.mspt.every(isNum), 'server.mspt must be number[]');
    push(errors, isInt(value.onlinePlayers) && value.onlinePlayers >= 0, 'server.onlinePlayers invalid');
    push(errors, isInt(value.maxPlayers) && value.maxPlayers >= 0, 'server.maxPlayers invalid');
    push(errors, value.source === 'server', 'server.source must be server');
    return errors;
}

export function validateBlock(value) {
    const errors = [];
    if (!isObj(value)) return ['block must be an object'];
    checkVersion(errors, value);
    push(errors, isStr(value.fingerprint, 1, 128), 'block.fingerprint is required');
    push(errors, isStr(value.dimension, 1, 128), 'block.dimension is required');
    push(errors, isPos(value.position), 'block.position is required');
    push(errors, isStr(value.id, 1, 128), 'block.id is required');
    push(errors, isObj(value.state), 'block.state must be an object');
    push(errors, value.source === 'server', 'block.source must be server');
    return errors;
}

export function validateWorld(value) {
    const errors = [];
    if (!isObj(value)) return ['world must be an object'];
    checkVersion(errors, value);
    push(errors, isStr(value.fingerprint, 1, 128), 'world.fingerprint is required');
    push(errors, isStr(value.dimension, 1, 128), 'world.dimension is required');
    push(errors, isInt(value.timeOfDay), 'world.timeOfDay must be integer');
    push(errors, ['clear', 'rain', 'thunder'].includes(value.weather), 'world.weather invalid');
    push(errors, value.source === 'server', 'world.source must be server');
    return errors;
}

export function validatePlayerAuthority(value) {
    const errors = [];
    if (!isObj(value)) return ['playerAuthority must be an object'];
    checkVersion(errors, value);
    push(errors, isStr(value.fingerprint, 1, 128), 'playerAuthority.fingerprint is required');
    push(errors, isStr(value.name, 1, 32), 'playerAuthority.name is required');
    push(errors, typeof value.op === 'boolean', 'playerAuthority.op must be boolean');
    push(errors, isInt(value.permissionLevel) && value.permissionLevel >= 0 && value.permissionLevel <= 4, 'playerAuthority.permissionLevel invalid');
    push(errors, value.gameMode === 'survival', 'playerAuthority.gameMode must be survival');
    push(errors, isPos(value.position), 'playerAuthority.position is required');
    push(errors, value.op === false && value.permissionLevel < 2, 'playerAuthority must be non-OP (op=false, permissionLevel<2)');
    if (value.inventory !== undefined) {
        push(errors, isObj(value.inventory), 'playerAuthority.inventory must be object');
        if (isObj(value.inventory)) {
            push(errors, isInt(value.inventory.selectedSlot), 'playerAuthority.inventory.selectedSlot must be integer');
            validateSlots(errors, value.inventory.slots, 'playerAuthority.inventory.slots');
        }
    }
    return errors;
}

export function validateEvent(value) {
    const errors = [];
    if (!isObj(value)) return ['event must be an object'];
    checkVersion(errors, value);
    push(errors, isStr(value.id, 1, 80), 'event.id is required');
    push(errors, isStr(value.type, 1, 40), 'event.type is required');
    push(errors, isNum(value.seq) && value.seq >= 1, 'event.seq must be >= 1');
    return errors;
}

export function validateRecipe(value) {
    const errors = [];
    if (!isObj(value)) return ['recipe must be an object'];
    checkVersion(errors, value);
    push(errors, isStr(value.id, 1, 160), 'recipe.id is required');
    push(errors, isStr(value.type, 1, 80), 'recipe.type is required');
    push(errors, isStr(value.machine, 1, 80), 'recipe.machine is required');
    push(errors, isStr(value.tier, 1, 16), 'recipe.tier is required');
    if (value.tierValue !== undefined) push(errors, isInt(value.tierValue) && value.tierValue >= 0 && value.tierValue <= 16, 'recipe.tierValue invalid');
    push(errors, isInt(value.euPerTick) && value.euPerTick >= 0, 'recipe.euPerTick must be >= 0');
    push(errors, isInt(value.durationTicks) && value.durationTicks > 0, 'recipe.durationTicks must be > 0');
    if (value.steamPerTick !== undefined) push(errors, isNum(value.steamPerTick) && value.steamPerTick >= 0, 'recipe.steamPerTick invalid');
    if (value.amperage !== undefined) push(errors, isInt(value.amperage) && value.amperage >= 1, 'recipe.amperage invalid');
    if (value.parallel !== undefined) push(errors, isInt(value.parallel) && value.parallel >= 1, 'recipe.parallel invalid');
    if (value.circuit !== undefined) push(errors, isInt(value.circuit) && value.circuit >= 0 && value.circuit <= 32, 'recipe.circuit invalid');
    if (value.overclock !== undefined) push(errors, typeof value.overclock === 'boolean', 'recipe.overclock invalid');
    if (value.chanceBoost !== undefined) push(errors, isNum(value.chanceBoost) && value.chanceBoost >= 0, 'recipe.chanceBoost invalid');
    if (value.maxChancedOutputs !== undefined) push(errors, isInt(value.maxChancedOutputs) && value.maxChancedOutputs >= 0, 'recipe.maxChancedOutputs invalid');
    push(errors, Array.isArray(value.inputs) && value.inputs.length > 0, 'recipe.inputs must be non-empty');
    push(errors, Array.isArray(value.outputs) && value.outputs.length > 0, 'recipe.outputs must be non-empty');
    for (const [i, x] of (value.inputs || []).entries()) {
        push(errors, isObj(x) && isStr(x.item, 1, 128) && isInt(x.count) && x.count > 0, `recipe.inputs[${i}] invalid`);
        push(errors, x?.chance === undefined || (isNum(x.chance) && x.chance >= 0 && x.chance <= 1), `recipe.inputs[${i}].chance invalid`);
        push(errors, x?.catalyst === undefined || typeof x.catalyst === 'boolean', `recipe.inputs[${i}].catalyst invalid`);
    }
    for (const [i, x] of (value.outputs || []).entries()) {
        push(errors, isObj(x) && isStr(x.item, 1, 128) && isInt(x.count) && x.count > 0, `recipe.outputs[${i}] invalid`);
        push(errors, x?.chance === undefined || (isNum(x.chance) && x.chance >= 0 && x.chance <= 1), `recipe.outputs[${i}].chance invalid`);
    }
    push(errors, Array.isArray(value.fluidInputs), 'recipe.fluidInputs must be array');
    push(errors, Array.isArray(value.fluidOutputs), 'recipe.fluidOutputs must be array');
    for (const [i, x] of (value.fluidInputs || []).entries()) push(errors, isFluid(x), `recipe.fluidInputs[${i}] invalid`);
    for (const [i, x] of (value.fluidOutputs || []).entries()) push(errors, isFluid(x), `recipe.fluidOutputs[${i}] invalid`);
    push(errors, isStr(value.fingerprint, 1, 128), 'recipe.fingerprint is required');
    return errors;
}

export function validateQuest(value) {
    const errors = [];
    if (!isObj(value)) return ['quest must be an object'];
    checkVersion(errors, value);
    push(errors, isStr(value.id, 1, 160), 'quest.id is required');
    push(errors, isStr(value.provider, 1, 40), 'quest.provider is required');
    push(errors, isStr(value.title, 1, 200), 'quest.title is required');
    push(errors, Array.isArray(value.prerequisites), 'quest.prerequisites must be array');
    push(errors, Array.isArray(value.tasks), 'quest.tasks must be array');
    push(errors, ['locked', 'available', 'active', 'completed'].includes(value.status), 'quest.status invalid');
    if (value.scope !== undefined) push(errors, ['player', 'team'].includes(value.scope), 'quest.scope invalid');
    if (value.providerStatus !== undefined) push(errors, isStr(value.providerStatus, 1, 64), 'quest.providerStatus invalid');
    return errors;
}

export function validateCoverage(value) {
    const errors = [];
    if (!isObj(value)) return ['coverage must be an object'];
    checkVersion(errors, value);
    push(errors, isStr(value.fingerprint, 1, 128), 'coverage.fingerprint is required');
    push(errors, Array.isArray(value.providers), 'coverage.providers must be array');
    for (const [i, p] of (value.providers || []).entries()) {
        push(errors, isObj(p) && PACK_PROVIDERS.includes(p.name), `coverage.providers[${i}].name invalid`);
        if (isObj(p)) {
            push(errors, isInt(p.supported) && p.supported >= 0, `coverage.providers[${i}].supported invalid`);
            push(errors, isInt(p.referenceTotal) && p.referenceTotal >= 0, `coverage.providers[${i}].referenceTotal invalid`);
            push(errors, isObj(p.reasons), `coverage.providers[${i}].reasons required`);
            if (p.declaredCoverage !== undefined) push(errors, isNum(p.declaredCoverage) && p.declaredCoverage >= 0 && p.declaredCoverage <= 1, `coverage.providers[${i}].declaredCoverage invalid`);
            if (p.referenceCoverage !== undefined) push(errors, isNum(p.referenceCoverage) && p.referenceCoverage >= 0 && p.referenceCoverage <= 1, `coverage.providers[${i}].referenceCoverage invalid`);
        }
    }
    return errors;
}

export function assertValid(validator, value, label = 'value') {
    const errors = validator(value);
    if (errors.length) throw new TypeError(`${label} invalid: ${errors.join('; ')}`);
    return value;
}

export const isPosition = isPos;
export const isItemStack = isItem;
export const requiresAuthoritativeCheck = (kind) => WORLD_ACTION_KINDS.includes(kind);
