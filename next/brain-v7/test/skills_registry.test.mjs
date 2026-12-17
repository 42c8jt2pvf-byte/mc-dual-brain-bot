// Registry-level contract tests for the rewritten skill library.
//
// These do not exercise Minecraft; they guarantee that every skill the planner
// can see is well-formed, that old skill ids still exist, and that the planner
// catalog/tool schema stay in sync with the registry.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
    SKILLS, skillByName, plannerCatalog, planToolSchema, validateSchema,
} from '../skills.mjs';

const LEGACY_IDS = [
    'goto', 'goto_player', 'collect', 'craft', 'place', 'dig', 'eat', 'attack',
    'flee', 'surface', 'sleep', 'chest', 'store', 'till_sow', 'terrain', 'scan',
    'equip', 'smelt', 'clear_furnace', 'pickup', 'toss', 'give', 'say', 'use_plugin',
];

test('every skill has a stable id, schema, description and verifier', () => {
    for (const [id, skill] of Object.entries(SKILLS)) {
        assert.equal(skill.id, id, `${id}: id mismatch`);
        assert.equal(typeof skill.schema, 'object', `${id}: schema`);
        assert.equal(skill.schema.type, 'object', `${id}: schema must be an object`);
        assert.ok(skill.description && skill.description.length > 0, `${id}: description`);
        assert.equal(typeof skill.verify, 'function', `${id}: verify`);
        assert.ok(['low', 'medium', 'high'].includes(skill.risk), `${id}: risk`);
        assert.ok(Array.isArray(skill.tags), `${id}: tags`);
    }
});

test('legacy skill ids stay available for the planner and routine plans', () => {
    for (const id of LEGACY_IDS) {
        assert.ok(skillByName(id), `missing legacy skill ${id}`);
    }
});

test('skillByName rejects unknown ids instead of throwing', () => {
    assert.equal(skillByName('not_a_skill'), null);
});

test('planner catalog lists exactly the registered skills', () => {
    const catalog = plannerCatalog();
    for (const id of Object.keys(SKILLS)) {
        assert.match(catalog, new RegExp(`- ${id}\\(`), `catalog missing ${id}`);
    }
});

test('planner tool schema enum matches the registry', () => {
    const schema = planToolSchema();
    const enumIds = schema.function.parameters.properties.steps.items.properties.skill.enum;
    assert.deepEqual([...enumIds].sort(), Object.keys(SKILLS).sort());
});

test('sample invalid args are rejected by the shared validator', () => {
    const mine = SKILLS.mine;
    if (mine) {
        const errs = validateSchema(mine.schema, { block_name: 'iron_ore', count: 0 });
        assert.ok(errs.length > 0, 'count=0 should be rejected');
    }
    const goto = SKILLS.goto;
    assert.ok(validateSchema(goto.schema, { x: 1 }).length > 0, 'missing y/z should be rejected');
});
