// Offline Simulation Tests for v4 3-Tier Hot-Reloadable PluginHub
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PluginHub } from '../src/team/plugin_hub.js';

async function run() {
    const tmpLib = await fs.mkdtemp(path.join(os.tmpdir(), 'mc-plugin-hub-'));
    const hub = new PluginHub({}, { libraryDir: tmpLib });
    await hub.init();

    // 1. Tier 1/2 built-in lazy resolution (0 MB until called)
    const bp = await hub.resolve('blueprint');
    assert.equal(bp.tier, 'builtin');
    assert.equal(typeof bp.plugin.compileBlueprint, 'function');
    console.log('[PASS] 1. Built-in lazy plugin resolution');

    // 2. Tier 3 custom plugin hot-load v1 -> hot-reload v2 WITHOUT restarting process
    const pluginFile = path.join(tmpLib, 'auto_fish_lite.js');
    await fs.writeFile(
        pluginFile,
        `export async function run() { return 'fish_v1'; }\nexport function dispose() { globalThis.__disposed_v1 = true; }\n`,
        'utf8'
    );
    const mod1 = await hub.registerAndHotReload('auto_fish_lite', {
        file: 'auto_fish_lite.js',
        description: 'Lightweight auto fishing',
        triggers: ['钓鱼', 'fish'],
    });
    assert.equal(await mod1.run(), 'fish_v1');

    // Upgrade the plugin file on disk to v2 and hot-reload in the SAME process!
    await fs.writeFile(
        pluginFile,
        `export async function run() { return 'fish_v2_upgraded'; }\nexport function dispose() {}\n`,
        'utf8'
    );
    const mod2 = await hub.registerAndHotReload('auto_fish_lite', {
        file: 'auto_fish_lite.js',
        description: 'Lightweight auto fishing v2',
        triggers: ['钓鱼', 'fish'],
    });
    assert.equal(await mod2.run(), 'fish_v2_upgraded', 'must hot-reload updated code without restart');
    assert.equal(globalThis.__disposed_v1, true, 'old plugin dispose() must be called before swap');
    console.log('[PASS] 2. Hot-reload v1 -> v2 + dispose() cleanup (zero restart)');

    // 3. Registry persistence check (new PluginHub instance discovers existing plugin)
    const hub2 = new PluginHub({}, { libraryDir: tmpLib });
    const discovered = await hub2.init();
    assert.ok(discovered.includes('auto_fish_lite'), 'persisted registry.json must be discovered');
    const resolved = await hub2.resolve('auto_fish_lite');
    assert.equal(resolved.tier, 'custom');
    assert.equal(await resolved.plugin.run(), 'fish_v2_upgraded');
    console.log('[PASS] 3. Persistent plugin library discovery');

    await fs.rm(tmpLib, { recursive: true, force: true });
    console.log('ALL_V4_PLUGIN_HUB_TESTS_PASSED');
}

run().catch(e => { console.error(e); process.exit(1); });
