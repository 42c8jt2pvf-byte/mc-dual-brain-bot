// Offline Simulation Test Suite for MC Dual-Brain v2 Refactor
import assert from 'node:assert/strict';
import { StateDeltaTracker } from '../src/team/state_delta.js';
import { ActionQueue, CancellationToken } from '../src/team/action_queue.js';
import { GoalManager } from '../src/team/goal_manager.js';

function makeMockAgent() {
    const state = {
        pos: { x: -290, y: 65, z: 138 },
        health: 20,
        food: 19,
        items: [
            { name: 'oak_planks', count: 120 },
            { name: 'oak_log', count: 64 },
            { name: 'cobblestone', count: 80 },
        ],
    };
    const sp = {
        active: false,
        prompt: '',
        isActive() { return this.active; },
        start(p) { this.active = true; this.prompt = p; },
        async stop() { this.active = false; this.prompt = ''; },
    };
    const agent = {
        bot: {
            entity: { position: state.pos },
            get health() { return state.health; },
            get food() { return state.food; },
            time: { timeOfDay: 2000 },
            inventory: { items: () => state.items },
            interrupt_code: false,
        },
        actions: { currentActionLabel: 'action:fillBlocks' },
        self_prompter: sp,
        prompter: {
            async promptConvo() {
                await new Promise(r => setTimeout(r, 20));
                return '```command\n[{"name":"!fillBlocks","params":{}}]\n```';
            },
        },
        coordinator: { stateDelta: null },
        _state: state,
    };
    agent.actionQueue = new ActionQueue(agent);
    agent.goalManager = new GoalManager(agent);
    agent.coordinator.stateDelta = new StateDeltaTracker(8);
    return agent;
}

async function runTests() {
    // 1. StateDeltaTracker incremental diff test
    const agent = makeMockAgent();
    const sd = agent.coordinator.stateDelta;
    const d1 = sd.formatDelta(agent, '草地,无敌对');
    assert.match(d1, /\[rev=1 全量\]/, 'rev 1 must be full baseline');
    assert.match(d1, /oak_planks:120/, 'rev 1 must include inventory');

    const d2 = sd.formatDelta(agent, '草地,无敌对');
    assert.match(d2, /\[rev=2 无变化\]/, 'rev 2 unchanged must be compact');
    assert.ok(d2.length < d1.length * 0.65, `expected delta compression: ${d2.length} vs ${d1.length}`);

    agent._state.items[0].count = 95;
    agent._state.pos.x = -292;
    const d3 = sd.formatDelta(agent, '草地,无敌对');
    assert.match(d3, /\[rev=3 变更\]/, 'rev 3 must emit delta');
    assert.match(d3, /oak_planks:120->95/, 'rev 3 must show material delta');
    assert.match(d3, /位置\(-292,65,138\)/, 'rev 3 must show position delta');
    assert.ok(!d3.includes('cobblestone:80'), 'rev 3 must omit unchanged items');
    console.log('[PASS] 1. StateDeltaTracker incremental diff');

    // 2. ActionQueue CancellationToken + Prefetch + ZERO progress bar spam
    const aq = agent.actionQueue;
    assert.equal(aq.formatStageBrief({ stage: '北墙y65' }, 0, 5), '', 'progress brief MUST be disabled');

    const v0 = aq.getVersion();
    const tok0 = aq.getToken();
    let cancelledReason = '';
    tok0.onCancel(r => { cancelledReason = r; });

    aq.startPrefetch([{ role: 'user', content: 'test' }], {}, v0);
    const hit = await aq.consumePrefetch(v0);
    assert.ok(hit && hit.includes('!fillBlocks'), 'matching version prefetch must HIT');
    assert.equal(aq.stats.prefetchHits, 1);

    // Now test preemption discarding stale prefetch & cancelling token
    aq.startPrefetch([{ role: 'user', content: 'stale' }], {}, v0);
    const v1 = aq.bumpVersion('player:jingjiangze');
    assert.equal(v1, v0 + 1);
    assert.equal(tok0.isCancelled, true, 'old token must be cancelled');
    assert.equal(cancelledReason, 'player:jingjiangze');
    const discarded = await aq.consumePrefetch(v0);
    assert.equal(discarded, null, 'stale prefetch must be discarded');
    console.log('[PASS] 2. ActionQueue CancellationToken + Prefetch + Zero Progress Spam');

    // 3. GoalManager: casual chat vs explicit set vs modify vs repeated emphasis vs clear
    const gm = agent.goalManager;
    const casual = gm.evaluatePlayerMessage('jingjiangze', '你在干嘛呢？');
    assert.equal(casual.action, 'none', 'casual chat must not mutate goal');

    // Repeated emphasis test (idle -> auto-promote on 2nd mention!)
    const m1 = gm.evaluatePlayerMessage('jingjiangze', '最近铁矿好像不够用了');
    assert.equal(m1.action, 'none', 'single casual mention should not set goal yet');
    const m2 = gm.evaluatePlayerMessage('jingjiangze', '家里真的缺铁矿啊');
    assert.equal(m2.action, 'promote', '2nd mention of same topic must auto-promote to goal');
    await gm.applyDecision(m2);
    assert.equal(agent.self_prompter.isActive(), true, 'promoted goal must activate self_prompter');
    assert.match(agent.self_prompter.prompt, /铁矿/);

    // Modify active goal smoothly
    const mod = gm.evaluatePlayerMessage('jingjiangze', '顺便多插点火把照明');
    assert.equal(mod.action, 'modify', 'refinement during active goal must modify in place');
    await gm.applyDecision(mod);
    assert.match(agent.self_prompter.prompt, /火把/, 'active goal must include modification');

    // Explicit switch to a new goal
    const sw = gm.evaluatePlayerMessage('jingjiangze', '把目标改成建一个带农场的小木屋');
    assert.equal(sw.action, 'set', 'explicit switch must set new goal');
    await gm.applyDecision(sw);
    assert.match(agent.self_prompter.prompt, /带农场的小木屋/);

    // Casual chat while goal is active must NOT disturb it
    const casual2 = gm.evaluatePlayerMessage('Ii_Yys', '哈哈哈厉害');
    assert.equal(casual2.action, 'none');
    assert.equal(agent.self_prompter.isActive(), true);

    // Explicit clear
    const clr = gm.evaluatePlayerMessage('jingjiangze', '取消目标，先休息吧');
    assert.equal(clr.action, 'clear');
    await gm.applyDecision(clr);
    assert.equal(agent.self_prompter.isActive(), false, 'clear must stop self_prompter');
    console.log('[PASS] 3. GoalManager (casual/emphasis/modify/set/clear)');

    console.log('ALL_V2_SIMULATION_TESTS_PASSED');
}

runTests().catch(err => {
    console.error('SIMULATION_FAILED:', err);
    process.exit(1);
});

