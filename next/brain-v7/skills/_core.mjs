// Shared contract for the v7 skill library.
//
// A skill is a small, typed, verifiable wrapper around one or more body tools.
// The body already owns the Minecraft mechanics (mineflayer-pathfinder,
// mineflayer-collectblock, mineflayer-tool, armor-manager, pvp, auto-eat);
// skills add Minecraft rules on top: preconditions, tool choice, world-state
// verification and honest failure text.

export function validateSchema(schema, value, path = 'args') {
    const errors = [];
    const type = schema?.type;
    const is = (t) => {
        if (t === 'object') return value !== null && typeof value === 'object' && !Array.isArray(value);
        if (t === 'array') return Array.isArray(value);
        if (t === 'integer') return Number.isInteger(value);
        if (t === 'number') return typeof value === 'number' && Number.isFinite(value);
        if (t === 'string') return typeof value === 'string';
        if (t === 'boolean') return typeof value === 'boolean';
        return true;
    };
    if (type && !is(type)) {
        errors.push(`${path} must be ${type}`);
        return errors;
    }
    if (type === 'object') {
        for (const key of schema.required || []) {
            if (value[key] === undefined || value[key] === null || value[key] === '') errors.push(`${path}.${key} is required`);
        }
        for (const [key, child] of Object.entries(schema.properties || {})) {
            if (value[key] !== undefined && value[key] !== null) errors.push(...validateSchema(child, value[key], `${path}.${key}`));
        }
        if (schema.additionalProperties === false) {
            for (const key of Object.keys(value)) {
                if (!schema.properties || !(key in schema.properties)) errors.push(`${path}.${key} is not allowed`);
            }
        }
    }
    if (type === 'array') {
        if (Array.isArray(value)) {
            if (schema.minItems !== undefined && value.length < schema.minItems) errors.push(`${path} needs at least ${schema.minItems} items`);
            if (schema.maxItems !== undefined && value.length > schema.maxItems) errors.push(`${path} allows at most ${schema.maxItems} items`);
            if (schema.items) value.forEach((v, i) => errors.push(...validateSchema(schema.items, v, `${path}[${i}]`)));
        }
    }
    if (schema.enum && !schema.enum.includes(value)) errors.push(`${path} must be one of ${schema.enum.join(', ')}`);
    if (typeof value === 'number') {
        if (schema.minimum !== undefined && value < schema.minimum) errors.push(`${path} must be >= ${schema.minimum}`);
        if (schema.maximum !== undefined && value > schema.maximum) errors.push(`${path} must be <= ${schema.maximum}`);
    }
    if (typeof value === 'string' && schema.maxLength && value.length > schema.maxLength) errors.push(`${path} is too long`);
    return errors;
}

export function inventoryCount(state, item) {
    return Number(state?.inventory?.[item] || 0);
}

export function itemCountTotal(state) {
    return Object.values(state?.inventory || {}).reduce((a, b) => a + Number(b || 0), 0);
}

export function pos(state) {
    const p = state?.position || {};
    return { x: Number(p.x || 0), y: Number(p.y || 0), z: Number(p.z || 0) };
}

export function distance(a, b) {
    return Math.hypot((a?.x || 0) - (b?.x || 0), (a?.y || 0) - (b?.y || 0), (a?.z || 0) - (b?.z || 0));
}

export function hostiles(state) {
    return (state?.nearbyEntities || []).filter(e => e?.type === 'hostile');
}

export function nearestHostile(state) {
    const list = hostiles(state).sort((a, b) => (a.dist || 999) - (b.dist || 999));
    return list[0] || null;
}

export function freeSlots(state) {
    return Number(state?.freeSlots ?? 36);
}

/** Body tools report failures as Chinese text; invisible failures must not pass verify. */
export const FAIL_RE = /(失败|超时|异常|报错|Error|timeout|未就绪|不可达|无法|没有|找不到|禁止|不支持|不存在)/i;
export function notFailed(text) {
    return !FAIL_RE.test(String(text || ''));
}

export function inventoryDelta(before, after, item) {
    if (!item) return itemCountTotal(after) - itemCountTotal(before);
    return inventoryCount(after, item) - inventoryCount(before, item);
}

export const sleep = (ms) => new Promise(r => setTimeout(r, Math.max(0, Number(ms) || 0)));

/** Normalize a skill definition so every module exports the same shape. */
export function defineSkill(def) {
    const id = String(def?.id || '').trim();
    if (!id) throw new Error('skill id is required');
    if (!def.schema) throw new Error(`skill ${id}: schema is required`);
    if (typeof def.verify !== 'function' && !def.tool) throw new Error(`skill ${id}: verify or tool is required`);
    return {
        ...def,
        id,
        tags: Array.isArray(def.tags) ? def.tags : [],
        risk: def.risk || 'low',
        description: String(def.description || ''),
    };
}

/** Each module exports a plain object; detect accidental id collisions. */
export function mergeSkillGroups(...groups) {
    const out = {};
    for (const group of groups) {
        for (const [id, skill] of Object.entries(group || {})) {
            if (out[id] && out[id] !== skill) throw new Error(`duplicate skill id: ${id}`);
            out[id] = skill;
        }
    }
    return out;
}

/** Text of a body tool result, never throwing on odd shapes. */
export function textOf(res) {
    if (typeof res === 'string') return res;
    return String(res?.text ?? res?.result ?? res?.message ?? '');
}

/** Best-effort player entity lookup from a state snapshot. */
export function findEntity(state, name) {
    const wanted = String(name || '').toLowerCase();
    return (state?.nearbyEntities || []).find(e => String(e.name || '').toLowerCase() === wanted) || null;
}
