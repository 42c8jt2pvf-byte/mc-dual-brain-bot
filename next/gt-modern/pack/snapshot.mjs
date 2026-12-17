// GTM pack snapshot + coverage (contract/CONTRACT.md §6).
//
// Two rules drive this module:
// 1. A missing entry is a coverage problem (report it, stay honest about the gaps).
// 2. A fabricated entry is a correctness problem (never invent ids, never "guess" a recipe).
//
// Everything here is pure: same input => same normalized snapshot => same contentHash.
// Sorting, defaults and volatile-field stripping happen in one place so two reads of the same
// pack state hash identically regardless of provider iteration order.
//
// Coverage model (per provider):
// - `supported`   entries usable as-is.
// - `unsupported` entries withheld; each MUST carry a reason code from §6 (enforced, see below).
// - `unresolved`  entries with at least one dangling reference (tag member / recipe item /
//                 quest task item not present in the snapshot's own registry), plus tags that
//                 could not be resolved at all (no members, or `resolved:false`). This is a
//                 diagnostic counter; it overlaps with `unsupported` only for those tags.
// - `declaredCoverage`  = supported / present (what the provider claims about what it shipped).
// - `referenceCoverage` = supported / referenceTotal (what it covers of the whole universe).
//
// Identity: items/fluids/recipes/quests are keyed by `id`, tags by `id`/`tag`, and machines by
// dimension+position — the pack reports a machine's `id` as its block type, so a snapshot may
// legitimately hold several machines with the same `id`. Machine entries must also satisfy
// contract §3.1 (`validateMachine`); the snapshot-level fingerprint stands in for the per
// machine `fingerprint` that normalization strips.

import { createHash } from 'node:crypto';
import { SCHEMA_VERSION, validateMachine } from '../contract/v1/types.mjs';

export const SNAPSHOT_PROVIDERS = Object.freeze(['items', 'fluids', 'tags', 'recipes', 'machines', 'quests']);

/** Reason codes from CONTRACT §6. An unsupported entry without one of these is an error. */
export const COVERAGE_REASON_CODES = Object.freeze([
    'unsupported_class',
    'dynamic_at_runtime',
    'requires_player',
    'requires_world_tick',
    'tag_unresolved',
    'nbt_unrepresentable',
    'research_gated',
    'multiblock_structure_unmodeled',
    'recipe_map_unmodeled',
    'mod_opaque',
    'client_only',
    'catalyst_unmodeled',
]);

/** Fields that describe the read, not the content; stripped before hashing. */
const VOLATILE_KEYS = Object.freeze([
    'fingerprint', 'contentHash', 'providerHashes', 'generatedAt', 'fetchedAt', 'timestamp', 'serverTime', 'asOf',
]);

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isStr = (v) => typeof v === 'string' && v.trim() !== '';
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const isInt = (v) => Number.isInteger(v);

export function isCoverageReasonCode(value) {
    return COVERAGE_REASON_CODES.includes(value);
}

/**
 * Deterministic JSON: object keys sorted, undefined dropped. Arrays keep their order, so
 * callers must sort set-like arrays (done by `buildSnapshot`).
 */
export function stableStringify(value, stack = new Set()) {
    if (value === null) return 'null';
    const kind = typeof value;
    if (kind === 'string' || kind === 'boolean') return JSON.stringify(value);
    if (kind === 'number') return Number.isFinite(value) ? JSON.stringify(value) : 'null';
    if (kind === 'bigint') return JSON.stringify(value.toString());
    if (Array.isArray(value)) {
        return `[${value.map((entry) => (entry === undefined ? 'null' : stableStringify(entry, stack))).join(',')}]`;
    }
    if (isObj(value)) {
        if (stack.has(value)) throw new TypeError('stableStringify: circular reference');
        stack.add(value);
        const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort();
        const body = keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key], stack)}`).join(',');
        stack.delete(value);
        return `{${body}}`;
    }
    return 'null';
}

/** `sha256:<hex>` over deterministic JSON. */
export function hashContent(value) {
    return `sha256:${createHash('sha256').update(stableStringify(value), 'utf8').digest('hex')}`;
}

const byId = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

function stripVolatile(entry) {
    const clean = { ...entry };
    for (const key of VOLATILE_KEYS) delete clean[key];
    return clean;
}

function sortMembers(list) {
    const copy = list.slice();
    if (copy.every((v) => typeof v === 'string')) return copy.sort();
    if (copy.every((v) => isObj(v) && isStr(v.id))) return copy.sort(byId);
    return copy;
}

function sortStacks(list) {
    const copy = list.slice();
    return copy.sort((a, b) => {
        const left = isObj(a) ? a.item ?? a.fluid ?? '' : '';
        const right = isObj(b) ? b.item ?? b.fluid ?? '' : '';
        if (left !== right) return left < right ? -1 : 1;
        const leftCount = isObj(a) && isNum(a.count) ? a.count : 0;
        const rightCount = isObj(b) && isNum(b.count) ? b.count : 0;
        if (leftCount !== rightCount) return leftCount - rightCount;
        const leftNbt = isObj(a) && typeof a.nbtHash === 'string' ? a.nbtHash : '';
        const rightNbt = isObj(b) && typeof b.nbtHash === 'string' ? b.nbtHash : '';
        return leftNbt < rightNbt ? -1 : leftNbt > rightNbt ? 1 : 0;
    });
}

function machinePosition(entry) {
    const pos = isObj(entry.position) ? entry.position : { x: entry.x, y: entry.y, z: entry.z };
    if (!isObj(pos) || !isNum(pos.x) || !isNum(pos.y) || !isNum(pos.z)) return null;
    return pos;
}

/**
 * Machine identity is its position, not its type: `/machine` reports `id` as the machine block
 * (e.g. `gtceu:lv_macerator`), so two macerators at different coordinates are two machines.
 */
function machineKey(entry) {
    const pos = machinePosition(entry);
    if (!pos) return null;
    const dimension = isStr(entry.dimension) ? entry.dimension : entry.dim ?? 'minecraft:overworld';
    return `${dimension}@${pos.x},${pos.y},${pos.z}`;
}

function identityOf(name, entry) {
    if (name === 'machines') return isStr(entry.id) ? machineKey(entry) : null;
    if (name === 'tags') return entry.id ?? entry.tag ?? entry.name;
    // `name` is a display name, never an identity: fabricating an id from it would invent a
    // registry entry the server never declared.
    return entry.id;
}

const identityLabel = (name) => (name === 'machines' ? 'dimension/position' : 'id');

function shapeEntry(name, entry, path, errors) {
    if (name === 'tags') {
        for (const key of ['items', 'values', 'entries']) {
            if (Array.isArray(entry[key])) entry[key] = sortMembers(entry[key]);
        }
        return entry;
    }
    if (name === 'items') {
        if (Array.isArray(entry.tags)) entry.tags = sortMembers(entry.tags);
        return entry;
    }
    if (name === 'recipes') {
        for (const key of ['inputs', 'outputs', 'fluidInputs', 'fluidOutputs']) {
            if (entry[key] === undefined) {
                if (key === 'inputs' || key === 'outputs') errors.push(`${path}.${key} must be a non-empty array`);
                else entry[key] = [];
                continue;
            }
            if (!Array.isArray(entry[key])) {
                errors.push(`${path}.${key} must be an array`);
                continue;
            }
            entry[key] = sortStacks(entry[key]);
        }
        for (const key of ['inputs', 'outputs']) {
            if (!Array.isArray(entry[key]) || entry[key].length === 0) continue;
            entry[key].forEach((stack, index) => {
                if (!isObj(stack) || !isStr(stack.item)) errors.push(`${path}.${key}[${index}].item is required`);
                else if (!isInt(stack.count) || stack.count <= 0) errors.push(`${path}.${key}[${index}].count must be a positive integer`);
                if (isObj(stack) && stack.chance !== undefined && (!isNum(stack.chance) || stack.chance < 0 || stack.chance > 1)) {
                    errors.push(`${path}.${key}[${index}].chance must be 0..1`);
                }
                if (!isObj(stack)) errors.push(`${path}.${key}[${index}] must be an object`);
            });
        }
        for (const key of ['fluidInputs', 'fluidOutputs']) {
            if (!Array.isArray(entry[key])) continue;
            entry[key].forEach((stack, index) => {
                if (!isObj(stack) || !isStr(stack.fluid)) errors.push(`${path}.${key}[${index}].fluid is required`);
                else if (!isInt(stack.count) || stack.count <= 0) errors.push(`${path}.${key}[${index}].count must be a positive integer`);
            });
        }
        return entry;
    }
    if (name === 'machines') {
        const pos = machinePosition(entry);
        if (!pos) {
            errors.push(`${path}.position must be {x,y,z}`);
        } else if (!isObj(entry.position)) {
            entry.position = { x: pos.x, y: pos.y, z: pos.z };
        }
        return entry;
    }
    return entry;
}

function normalizeProvider(name, list, errors) {
    if (list === undefined || list === null) return [];
    if (!Array.isArray(list)) {
        errors.push(`${name} must be an array`);
        return [];
    }
    const out = [];
    const seen = new Set();
    list.forEach((raw, index) => {
        const path = `${name}[${index}]`;
        if (!isObj(raw)) {
            errors.push(`${path} must be an object`);
            return;
        }
        const clean = stripVolatile(raw);
        const identity = identityOf(name, clean);
        if (!isStr(identity)) {
            errors.push(name === 'machines' ? `${path}.id and position are required` : `${path}.id is required`);
            return;
        }
        if (seen.has(identity)) {
            errors.push(`${name} has duplicate ${identityLabel(name)} ${identity} (${path})`);
            return;
        }
        seen.add(identity);
        const shaped = shapeEntry(name, { ...clean }, path, errors);
        if (name === 'tags') shaped.id = identity;
        out.push(shaped);
    });
    return out.sort((a, b) => {
        const left = identityOf(name, a) ?? '';
        const right = identityOf(name, b) ?? '';
        return left < right ? -1 : left > right ? 1 : 0;
    });
}

function normalizeReferenceTotal(value) {
    if (value === undefined || value === null) return null;
    if (isNum(value)) return isInt(value) && value >= 0 ? value : null;
    if (isObj(value)) {
        const candidate = value.referenceTotal ?? value.total ?? value.count;
        return isNum(candidate) && isInt(candidate) && candidate >= 0 ? candidate : null;
    }
    return null;
}

/**
 * Build a normalized, stably sorted snapshot.
 *
 * `{ fingerprint, items, fluids, tags, recipes, machines, quests }` — every provider list is
 * optional (missing list = empty = "nothing known", which coverage will report as a gap).
 * Throws `TypeError` on structural problems: empty/missing id, duplicate id, malformed recipe.
 */
export function buildSnapshot(input = {}) {
    if (!isObj(input)) throw new TypeError('buildSnapshot invalid: input must be an object');
    const errors = [];
    if (!isStr(input.fingerprint)) errors.push('snapshot.fingerprint is required');

    const providers = {};
    for (const name of SNAPSHOT_PROVIDERS) providers[name] = normalizeProvider(name, input[name], errors);
    if (errors.length) throw new TypeError(`buildSnapshot invalid: ${errors.join('; ')}`);

    const providerHashes = {};
    const counts = {};
    for (const name of SNAPSHOT_PROVIDERS) {
        providerHashes[name] = hashContent(providers[name]);
        counts[name] = providers[name].length;
    }
    const contentHash = hashContent({ fingerprint: input.fingerprint, providerHashes });

    const snapshot = {
        schemaVersion: SCHEMA_VERSION,
        fingerprint: input.fingerprint,
        ...providers,
        counts,
        providerHashes,
        contentHash,
    };
    for (const name of SNAPSHOT_PROVIDERS) Object.freeze(snapshot[name]);
    Object.freeze(snapshot.counts);
    Object.freeze(snapshot.providerHashes);
    return Object.freeze(snapshot);
}

function validateRecipeShape(recipe, path, errors) {
    for (const key of ['inputs', 'outputs']) {
        const list = recipe[key];
        if (!Array.isArray(list) || list.length === 0) {
            errors.push(`${path}.${key} must be a non-empty array`);
            continue;
        }
        list.forEach((stack, index) => {
            const stackPath = `${path}.${key}[${index}]`;
            if (!isObj(stack)) {
                errors.push(`${stackPath} must be an object`);
                return;
            }
            if (!isStr(stack.item)) errors.push(`${stackPath}.item is required`);
            if (!isInt(stack.count) || stack.count <= 0) errors.push(`${stackPath}.count must be a positive integer`);
            if (stack.chance !== undefined && (!isNum(stack.chance) || stack.chance < 0 || stack.chance > 1)) {
                errors.push(`${stackPath}.chance must be 0..1`);
            }
        });
    }
    for (const key of ['fluidInputs', 'fluidOutputs']) {
        if (recipe[key] === undefined) continue;
        if (!Array.isArray(recipe[key])) {
            errors.push(`${path}.${key} must be an array`);
            continue;
        }
        recipe[key].forEach((stack, index) => {
            if (!isObj(stack) || !isStr(stack.fluid)) errors.push(`${path}.${key}[${index}].fluid is required`);
            else if (!isInt(stack.count) || stack.count <= 0) errors.push(`${path}.${key}[${index}].count must be a positive integer`);
        });
    }
}

function validateMachineShape(machine, path, snapshotFingerprint, errors) {
    if (!machinePosition(machine)) {
        errors.push(`${path}.position must be {x,y,z}`);
        return;
    }
    if (machine.fingerprint !== undefined && machine.fingerprint !== snapshotFingerprint) {
        errors.push(`${path}.fingerprint does not match snapshot.fingerprint`);
    }
    // The pack's contract shape for machine state (§3.1): the snapshot must not smuggle in a
    // half-filled machine that would later look like "evidence".
    const payload = {
        schemaVersion: SCHEMA_VERSION,
        fingerprint: snapshotFingerprint,
        ...machine,
    };
    for (const error of validateMachine(payload)) errors.push(`${path}: ${error}`);
}

function validateTagShape(tag, path, errors) {
    for (const key of ['items', 'values', 'entries']) {
        if (tag[key] !== undefined && !Array.isArray(tag[key])) errors.push(`${path}.${key} must be an array`);
    }
}

/**
 * Structural check of a snapshot. Returns an error array (same convention as contract validators).
 * Catches duplicate ids, empty ids, unsorted providers, malformed recipes and tampered hashes.
 */
export function validateSnapshot(snapshot) {
    const errors = [];
    if (!isObj(snapshot)) return ['snapshot must be an object'];
    if (snapshot.schemaVersion !== SCHEMA_VERSION) errors.push(`snapshot.schemaVersion must be ${SCHEMA_VERSION}`);
    if (!isStr(snapshot.fingerprint)) errors.push('snapshot.fingerprint is required');

    for (const name of SNAPSHOT_PROVIDERS) {
        const list = snapshot[name];
        if (!Array.isArray(list)) {
            errors.push(`snapshot.${name} must be an array`);
            continue;
        }
        const seen = new Set();
        list.forEach((entry, index) => {
            const path = `snapshot.${name}[${index}]`;
            if (!isObj(entry)) {
                errors.push(`${path} must be an object`);
                return;
            }
            if (!isStr(entry.id)) {
                errors.push(`${path}.id is required`);
                return;
            }
            const identity = identityOf(name, entry);
            if (!isStr(identity)) {
                errors.push(`${path}.position must be {x,y,z}`);
                return;
            }
            if (seen.has(identity)) errors.push(`${path}.${identityLabel(name)} ${identity} is duplicated`);
            seen.add(identity);
            if (name === 'recipes') validateRecipeShape(entry, path, errors);
            if (name === 'machines') validateMachineShape(entry, path, snapshot.fingerprint, errors);
            if (name === 'tags') validateTagShape(entry, path, errors);
        });
        const identities = list
            .map((entry) => (isObj(entry) ? identityOf(name, entry) : null))
            .filter((identity) => isStr(identity));
        const sorted = identities.slice().sort();
        if (identities.some((identity, index) => identity !== sorted[index])) {
            errors.push(`snapshot.${name} must be sorted by ${identityLabel(name)}`);
        }
    }

    if (isObj(snapshot.providerHashes) && SNAPSHOT_PROVIDERS.every((name) => Array.isArray(snapshot[name]))) {
        // Recompute from the entries, not from the stored hashes: a tampered entry must fail
        // both the provider hash and the content hash, otherwise the stored hashes would
        // vouch for each other.
        const actualHashes = {};
        for (const name of SNAPSHOT_PROVIDERS) {
            actualHashes[name] = hashContent(snapshot[name]);
            if (snapshot.providerHashes[name] !== actualHashes[name]) {
                errors.push(`snapshot.providerHashes.${name} does not match content`);
            }
        }
        if (!isStr(snapshot.contentHash)) {
            errors.push('snapshot.contentHash is required');
        } else {
            const expected = hashContent({ fingerprint: snapshot.fingerprint, providerHashes: actualHashes });
            if (snapshot.contentHash !== expected) errors.push('snapshot.contentHash does not match content');
        }
    } else if (snapshot.contentHash !== undefined && !isStr(snapshot.contentHash)) {
        errors.push('snapshot.contentHash must be a string');
    }
    return errors;
}

function membersOf(entry) {
    for (const key of ['items', 'values', 'entries']) {
        if (Array.isArray(entry[key])) return entry[key];
    }
    return null;
}

function memberId(member) {
    if (typeof member === 'string') return member;
    if (isObj(member) && isStr(member.id)) return member.id;
    return null;
}

function referencesOf(name, entry) {
    const items = [];
    const fluids = [];
    if (name === 'tags') {
        for (const member of membersOf(entry) ?? []) {
            const id = memberId(member);
            if (id !== null) items.push(id);
        }
    } else if (name === 'recipes') {
        for (const stack of Array.isArray(entry.inputs) ? entry.inputs : []) {
            if (isStr(stack?.item)) items.push(stack.item);
        }
        for (const stack of Array.isArray(entry.outputs) ? entry.outputs : []) {
            if (isStr(stack?.item)) items.push(stack.item);
        }
        for (const key of ['fluidInputs', 'fluidOutputs']) {
            for (const stack of Array.isArray(entry[key]) ? entry[key] : []) {
                if (isStr(stack?.fluid)) fluids.push(stack.fluid);
            }
        }
    } else if (name === 'quests') {
        for (const task of Array.isArray(entry.tasks) ? entry.tasks : []) {
            if (isStr(task?.item)) items.push(task.item);
        }
    }
    return { items, fluids };
}

/** Reason code for an entry, enforcing "unsupported must carry a reason". */
function reasonCodeOf(entry, path, errors) {
    if (entry.reason === undefined && entry.unsupportedReason === undefined) return null;
    const reason = entry.reason ?? entry.unsupportedReason;
    if (!isCoverageReasonCode(reason)) {
        errors.push(`${path}.reason ${JSON.stringify(reason)} is not a CONTRACT §6 reason code`);
        return null;
    }
    return reason;
}

function classifyEntry(name, entry, dangling, path, errors) {
    const declared = reasonCodeOf(entry, path, errors);
    if (declared !== null) return declared;
    if (entry.supported === false) {
        errors.push(`${path} is marked unsupported without a reason code`);
        return null;
    }
    if (name === 'tags') {
        const members = membersOf(entry);
        if (entry.resolved === false || entry.unresolved === true) return 'tag_unresolved';
        if (members === null || members.length === 0) return 'tag_unresolved';
        if (dangling.items.length > 0) return 'tag_unresolved';
    }
    if (name === 'recipes') {
        if (!Array.isArray(entry.inputs) || entry.inputs.length === 0) return 'recipe_map_unmodeled';
        if (!Array.isArray(entry.outputs) || entry.outputs.length === 0) return 'recipe_map_unmodeled';
    }
    return null;
}

const round4 = (value) => Math.round(value * 10000) / 10000;

/**
 * Coverage report for a snapshot against reference totals (the pack's own universe counts).
 *
 * `referenceTotals` accepts plain numbers or `{total|referenceTotal|count}` per provider; a
 * provider without a known total reports `referenceKnown:false` and leaves `referenceCoverage`
 * absent rather than pretending to be complete (0% and "unknown" are different facts).
 */
export function computeCoverage(snapshot, referenceTotals = {}) {
    if (!isObj(snapshot)) throw new TypeError('computeCoverage invalid: snapshot must be an object');
    if (referenceTotals !== null && !isObj(referenceTotals)) {
        throw new TypeError('computeCoverage invalid: referenceTotals must be an object');
    }
    const totals = referenceTotals ?? {};
    const errors = [];

    const itemIds = new Set((Array.isArray(snapshot.items) ? snapshot.items : []).filter((e) => isObj(e) && isStr(e.id)).map((e) => e.id));
    const fluidIds = new Set((Array.isArray(snapshot.fluids) ? snapshot.fluids : []).filter((e) => isObj(e) && isStr(e.id)).map((e) => e.id));

    const providers = SNAPSHOT_PROVIDERS.map((name) => {
        const entries = Array.isArray(snapshot[name]) ? snapshot[name] : [];
        let supported = 0;
        let unsupported = 0;
        let unresolved = 0;
        const reasons = {};

        entries.forEach((entry, index) => {
            const path = `${name}[${index}]`;
            if (!isObj(entry)) {
                errors.push(`${path} must be an object`);
                return;
            }
            const refs = referencesOf(name, entry);
            const dangling = {
                items: refs.items.filter((id) => !itemIds.has(id)),
                fluids: refs.fluids.filter((id) => !fluidIds.has(id)),
            };
            const reason = classifyEntry(name, entry, dangling, path, errors);
            if (reason === 'tag_unresolved' || dangling.items.length > 0 || dangling.fluids.length > 0) {
                unresolved += 1;
            }
            if (reason === null) {
                supported += 1;
            } else {
                unsupported += 1;
                reasons[reason] = (reasons[reason] ?? 0) + 1;
            }
        });

        const present = entries.length;
        const referenceTotal = normalizeReferenceTotal(totals[name]);
        const referenceKnown = referenceTotal !== null;
        const total = referenceKnown ? referenceTotal : 0;
        const missing = referenceKnown ? Math.max(0, total - present) : 0;

        const report = {
            name,
            present,
            supported,
            unsupported,
            unresolved,
            referenceTotal: total,
            referenceKnown,
            missing,
            overReference: referenceKnown && present > total,
            reasons,
            complete: referenceKnown && missing === 0 && unsupported === 0 && unresolved === 0,
        };
        // Unknown denominators leave the ratio absent instead of reporting a fake 0 (the
        // contract's coverage shape allows the two fields to be omitted).
        if (present > 0) report.declaredCoverage = round4(supported / present);
        if (referenceKnown && total > 0) report.referenceCoverage = round4(supported / total);
        return report;
    });

    if (errors.length) throw new TypeError(`computeCoverage invalid: ${errors.join('; ')}`);

    const sum = (key) => providers.reduce((acc, provider) => acc + provider[key], 0);
    const reasons = {};
    for (const provider of providers) {
        for (const [code, count] of Object.entries(provider.reasons)) {
            reasons[code] = (reasons[code] ?? 0) + count;
        }
    }
    const totalsPresent = sum('present');
    const totalsSupported = sum('supported');
    const totalsReference = sum('referenceTotal');
    const anyReferenceKnown = providers.some((provider) => provider.referenceKnown);
    const totalsReport = {
        present: totalsPresent,
        supported: totalsSupported,
        unsupported: sum('unsupported'),
        unresolved: sum('unresolved'),
        referenceTotal: totalsReference,
        referenceKnown: anyReferenceKnown,
        missing: providers.reduce((acc, provider) => acc + provider.missing, 0),
        reasons,
        complete: providers.length > 0 && providers.every((provider) => provider.complete),
    };
    if (totalsPresent > 0) totalsReport.declaredCoverage = round4(totalsSupported / totalsPresent);
    if (anyReferenceKnown && totalsReference > 0) totalsReport.referenceCoverage = round4(totalsSupported / totalsReference);

    return {
        schemaVersion: SCHEMA_VERSION,
        fingerprint: typeof snapshot.fingerprint === 'string' ? snapshot.fingerprint : null,
        contentHash: typeof snapshot.contentHash === 'string' ? snapshot.contentHash : null,
        providers,
        totals: totalsReport,
    };
}
