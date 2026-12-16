// Offline Simulation Tests for v3 Lazy On-Demand Plugin Ecosystem
import assert from 'node:assert/strict';
import { LazyPluginManager, registerDefaultPlugins } from '../src/team/lazy_plugin_manager.js';
import { BodyArbiter, PRIORITY } from '../src/team/body_arbiter.js';
import { StuckDetector } from '../src/team/stuck_detector.js';

async function run() {
    // 1. LazyPluginManager: 0 loaded at startup, on-demand load, RSS memory guard, TTL eviction
    const mgr = new LazyPluginManager({}, { maxRssMB: 500, idleTtlMs: 10 });
    registerDefaultPlugins(mgr);
    assert.ok(mgr.listStatus().every(p => !p.loaded), 'startup must have 0 loaded plugins');

    const bp = await mgr.ensure('blueprint');
    assert.ok(typeof bp.compileBlueprint === 'function', 'blueprint must load on demand');
    assert.equal(mgr.stats.loads, 1);

    const cabin = bp.compileBlueprint('cozy_cabin', { x: -296, y: 65, z: 137 });
    assert.equal(cabin.stages.length, 4);
    assert.ok(cabin.materials.oak_planks > 50);

    // Heavy plugin memory guard check
    const tightMgr = new LazyPluginManager({}, { maxRssMB: 1 });
    tightMgr.register('heavy_viewer', { heavy: true, loader: async () => ({ ok: true }) });
    const skipped = await tightMgr.ensure('heavy_viewer');
    assert.equal(skipped, null, 'heavy plugin must be skipped when RSS exceeds maxRssMB');
    assert.equal(tightMgr.stats.memorySkips, 1);

    // Idle eviction check
    await new Promise(r => setTimeout(r, 20));
    const evicted = mgr.evictIdle();
    assert.equal(evicted, 1, 'idle plugin past TTL must be evicted');
    console.log('[PASS] 1. LazyPluginManager (0-startup, on-demand, RSS guard, TTL eviction)');

    // 2. BodyArbiter priority preemption
    const arbiter = new BodyArbiter();
    let autoAborted = false;
    const autoTask = arbiter.withBody('build_cabin', PRIORITY.AUTONOMOUS, async (signal) => {
        signal.addEventListener('abort', () => { autoAborted = true; });
        await new Promise(r => setTimeout(r, 40));
        return 'auto_done';
    });
    const guardRes = await arbiter.withBody('lava_escape', PRIORITY.GUARDIAN, async () => 'escaped');
    assert.equal(guardRes.ok, true);
    assert.equal(autoAborted, true, 'GUARDIAN must preempt AUTONOMOUS cleanly');
    await autoTask;
    console.log('[PASS] 2. BodyArbiter priority preemption (GUARDIAN > PLAYER > AUTONOMOUS)');

    // 3. StuckDetector 4-level escalation
    const sd = new StuckDetector();
    assert.equal(sd.observe({ x: 0, y: 64, z: 0 }).level, 0);
    assert.equal(sd.observe({ x: 0, y: 64, z: 0 }).level, 0);
    assert.equal(sd.observe({ x: 0, y: 64, z: 0 }).level, 1); // 2 stalls -> jump_strafe
    sd.observe({ x: 0, y: 64, z: 0 });
    assert.equal(sd.observe({ x: 0, y: 64, z: 0 }).level, 2); // 4 stalls -> clear_obstruction
    sd.observe({ x: 0, y: 64, z: 0 });
    assert.equal(sd.observe({ x: 0, y: 64, z: 0 }).level, 3); // 6 stalls -> dig_out_or_pillar
    sd.observe({ x: 0, y: 64, z: 0 });
    assert.equal(sd.observe({ x: 0, y: 64, z: 0 }).level, 4); // 8 stalls -> abort_and_replan
    assert.equal(sd.observe({ x: 5, y: 64, z: 0 }).level, 0); // moved -> reset
    console.log('[PASS] 3. StuckDetector 4-level escalation');

    console.log('ALL_V3_LAZY_ECOSYSTEM_TESTS_PASSED');
}

run().catch(e => { console.error(e); process.exit(1); });
