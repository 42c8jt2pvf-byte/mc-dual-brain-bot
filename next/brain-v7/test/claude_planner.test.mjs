import test from 'node:test';
import assert from 'node:assert/strict';
import { ClaudeCodePlanner, parseClaudePlan, buildClaudePrompt } from '../claude_planner.mjs';

test('parseClaudePlan keeps only schema-valid skills and clamps to five steps', () => {
    const out = parseClaudePlan(JSON.stringify({
        done: false,
        steps: [
            { skill: 'goto', args: { x: 1, y: 64, z: 2 }, expect: '走过去' },
            { skill: 'nope', args: {} },
            { skill: 'scan', args: { radius: 32 } },
            { skill: 'place', args: { x: 1 } },
            { skill: 'eat', args: {} },
            { skill: 'torch', args: {} },
            { skill: 'surface', args: {} },
        ],
    }));
    assert.equal(out.steps.length, 3);
    assert.deepEqual(out.steps.map(s => s.skill), ['goto', 'scan', 'eat']);
});

test('parseClaudePlan accepts done with no steps', () => {
    const out = parseClaudePlan('{"done":true,"steps":[],"summary":"够了"}');
    assert.equal(out.done, true);
    assert.equal(out.summary, '够了');
});

test('parseClaudePlan rejects an empty non-done plan', () => {
    assert.throws(() => parseClaudePlan('{"done":false,"steps":[]}'), /没有有效步骤/);
});

test('ClaudeCodePlanner parses the Claude Code JSON envelope', async () => {
    let promptSeen = '';
    const planner = new ClaudeCodePlanner({
        run: async (prompt) => {
            promptSeen = prompt;
            return {
                stdout: JSON.stringify({
                    result: '{"done":false,"steps":[{"skill":"scan","args":{"radius":32},"expect":"找树"}]}',
                }),
            };
        },
    });
    const out = await planner.next({
        mode: 'new', goal: '找木头', state: { health: 20, food: 20, inventory: {} },
    });
    assert.equal(out.steps[0].skill, 'scan');
    assert.match(promptSeen, /长期目标：找木头/);
    assert.match(promptSeen, /可用技能目录/);
    assert.equal(planner.lastPlan, out);
});

test('ClaudeCodePlanner surfaces Claude is_error instead of executing a bad plan', async () => {
    const planner = new ClaudeCodePlanner({
        run: async () => ({ stdout: JSON.stringify({ is_error: true, result: 'rate limited' }) }),
    });
    await assert.rejects(
        () => planner.next({ mode: 'new', goal: 'x', state: {} }),
        /is_error/,
    );
});

test('ClaudeCodePlanner drops eat when hunger is already full', async () => {
    const planner = new ClaudeCodePlanner({
        run: async () => ({
            stdout: JSON.stringify({
                result: '{"done":false,"steps":[{"skill":"eat","args":{}},{"skill":"dig","args":{"x":1,"y":64,"z":2}}]}',
            }),
        }),
    });
    const out = await planner.next({
        mode: 'new', goal: '躲起来', state: { health: 6, food: 20, inventory: {} },
    });
    assert.deepEqual(out.steps.map(s => s.skill), ['dig']);
    assert.match(out.summary, /丢弃满饥饿/);
});

test('ClaudeCodePlanner rejects an eat-only plan at full hunger', async () => {
    const planner = new ClaudeCodePlanner({
        run: async () => ({
            stdout: JSON.stringify({ result: '{"done":false,"steps":[{"skill":"eat","args":{}}]}' }),
        }),
    });
    await assert.rejects(
        () => planner.next({ mode: 'new', goal: 'x', state: { food: 20 } }),
        /只给了 eat/,
    );
});

test('buildClaudePrompt includes real state and failure note', () => {
    const prompt = buildClaudePrompt({
        mode: 'repair', goal: '砍树', state: { health: 7, food: 12, position: { x: 1, y: 2, z: 3 } },
        note: '附近 24 格没有 oak_log',
    });
    assert.match(prompt, /模式：repair/);
    assert.match(prompt, /"health":7/);
    assert.match(prompt, /附近 24 格没有 oak_log/);
});
