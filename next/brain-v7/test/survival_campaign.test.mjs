import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SurvivalCampaign, MILESTONES } from '../survival_campaign.mjs';

function tmpDir() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'mc-campaign-'));
}

function state(over = {}) {
    return {
        connected: true, isDay: true, timeOfDay: 6000, health: 20, food: 20,
        inventory: {}, ...over,
    };
}

function campaign(over = {}) {
    let t = 1000000;
    const c = new SurvivalCampaign({
        stateDir: tmpDir(),
        now: () => t,
        log: () => {},
        ...over,
    });
    c.advance = (ms) => { t += ms; };
    return c;
}

test('an empty daytime bot starts with food, then wood', () => {
    const c = campaign();
    const first = c.nextGoal(state());
    assert.equal(first.id, 'food');
    assert.match(first.goal, /食物/);

    const second = c.nextGoal(state({ inventory: { apple: 8 } }));
    assert.equal(second.id, 'wood');
});

test('peek returns urgency without claiming the milestone', () => {
    const c = campaign();
    const peek = c.nextGoal(state(), { commit: false });
    assert.equal(peek.id, 'food');
    assert.equal(peek.urgency, 8);
    assert.equal(c.data.currentId, null);
    assert.equal(c.data.milestones.food.starts, 0);
    const claimed = c.nextGoal(state());
    assert.equal(claimed.id, 'food');
    assert.equal(c.data.currentId, 'food');
    assert.equal(c.data.milestones.food.starts, 1);
});

test('inventory evidence advances the tech tree without trusting task text', () => {
    const c = campaign();
    c.nextGoal(state({ inventory: { apple: 8 } }));
    let next = c.nextGoal(state({
        inventory: {
            apple: 8, oak_log: 16,
            stone_pickaxe: 1, stone_sword: 1, cobblestone: 32,
        },
    }));
    assert.equal(next.id, 'iron');
    next = c.nextGoal(state({
        inventory: {
            apple: 8, oak_log: 16, cobblestone: 32,
            stone_pickaxe: 1, stone_sword: 1,
            iron_ingot: 9, iron_pickaxe: 1, shield: 1,
        },
    }));
    assert.equal(next.id, 'diamond');
});

test('first night is event-based and death invalidates it', () => {
    const c = campaign();
    const night = state({ isDay: false, timeOfDay: 14000 });
    const goal = c.nextGoal(night);
    assert.equal(goal.id, 'first_night');
    assert.match(goal.goal, /天黑/);
    assert.equal(c.data.sawNight, true);

    c.onDeath();
    assert.equal(c.data.sawNight, false);

    c.nextGoal(state({ isDay: false, timeOfDay: 14000 }));
    const morning = state({ isDay: true, timeOfDay: 1000 });
    c.observe(morning);
    assert.equal(c.isDone('first_night'), true);
    assert.equal(c.data.sawNight, false);
});

test('blocked endgame milestones are reported but never executed', () => {
    const c = campaign();
    const blocked = new Set(c.status(state()).blocked.map((m) => m.id));
    assert.ok(blocked.has('stronghold'));
    assert.ok(blocked.has('end'));
    const all = [];
    let s = state({ inventory: {} });
    for (let i = 0; i < 8; i++) {
        const g = c.nextGoal(s);
        if (!g) break;
        all.push(g.id);
        s = state({ inventory: {
            apple: 8, oak_log: 16, cobblestone: 32, stone_pickaxe: 1, stone_sword: 1,
            iron_ingot: 9, iron_pickaxe: 1, shield: 1, diamond: 3, diamond_pickaxe: 1,
            obsidian: 10, flint_and_steel: 1,
            ...(i >= 4 ? { blaze_rod: 6, ender_pearl: 12, ender_eye: 12 } : {}),
        } });
    }
    assert.ok(!all.includes('stronghold'));
    assert.ok(!all.includes('end'));
});

test('three failed campaign tasks back off and then block the milestone', () => {
    const c = campaign();
    const first = c.nextGoal(state());
    assert.equal(first.id, 'food');
    for (let i = 0; i < 3; i++) {
        c.onTaskEnd({ status: 'failed', task: { owner: 'campaign:food' }, reason: 'boom' });
        c.advance(300000);
    }
    const entry = c.data.milestones.food;
    assert.equal(entry.status, 'blocked');
    assert.match(entry.reason, /连续 3 次/);
    const next = c.nextGoal(state({ inventory: { apple: 8 } }));
    assert.equal(next.id, 'wood', 'blocked food must not block the rest of the plan');
});

test('a successful task whose world predicate is still false cannot loop forever', () => {
    const c = campaign();
    c.nextGoal(state()); // food, starts=1
    for (let i = 0; i < 3; i++) {
        c.onTaskEnd({ status: 'done', task: { owner: 'campaign:food' }, summary: 'done' });
        c.advance(5000);
        const g = c.nextGoal(state());
        assert.equal(g.id, 'food');
    }
    // Fourth start hits the cap.
    c.onTaskEnd({ status: 'done', task: { owner: 'campaign:food' }, summary: 'done' });
    c.advance(5000);
    assert.equal(c.nextGoal(state()).id, 'wood');
    assert.equal(c.data.milestones.food.status, 'blocked');
});

test('a task ending after its milestone is already done cannot reopen it', () => {
    const c = campaign();
    c.nextGoal(state({ inventory: { apple: 8 } })); // food done via state
    c.observe(state({ inventory: { apple: 8 } }));
    assert.equal(c.isDone('food'), true);
    for (let i = 0; i < 4; i++) {
        c.onTaskEnd({ status: 'cancelled', task: { owner: 'campaign:food' }, reason: 'stale' });
    }
    assert.equal(c.isDone('food'), true);
    assert.equal(c.data.milestones.food.status, 'done');
});

test('campaign progress survives a restart', () => {
    const dir = tmpDir();
    let c = new SurvivalCampaign({ stateDir: dir, now: () => 1000, log: () => {} });
    c.nextGoal(state());
    c.save();
    c = new SurvivalCampaign({ stateDir: dir, now: () => 2000, log: () => {} });
    assert.equal(c.data.currentId, 'food');
    assert.equal(c.data.milestones.food.starts, 1);
});

test('the roadmap keeps the endgame visible as blocked reasons', () => {
    const ids = MILESTONES.map((m) => m.id);
    assert.deepEqual(ids.slice(-6), ['nether', 'blaze_rods', 'ender_pearls', 'eyes', 'stronghold', 'end']);
    const c = campaign();
    const status = c.status(state());
    assert.equal(status.milestones.find((m) => m.id === 'stronghold').status, 'blocked');
    assert.match(status.milestones.find((m) => m.id === 'end').reason, /末影龙/);
});
