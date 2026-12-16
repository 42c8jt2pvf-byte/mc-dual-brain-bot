// 3-Tier Hot-Reloadable Plugin Hub (0 MB idle overhead, zero bot restarts).
//
// Routing Priority:
//   Tier 1: Off-the-shelf Mineflayer ecosystem plugins (tool, hawkeye, bloodhound, pvp, etc.)
//   Tier 2: Lightweight pure-JS replacements for heavy plugins (blueprint_builder, stuck_guard, body_arbiter)
//   Tier 3: Persistent custom plugin library (`plugins/library/registry.json`) — if no existing
//           plugin matches the task, delegates to headless Claude Code (`PluginForge`), verifies
//           syntax, saves to registry.json, and hot-reloads via cache-busted ESM import without
//           restarting the bot process.

import fs from 'node:fs/promises';
import path from 'node:path';
import { LazyPluginManager, registerDefaultPlugins } from './lazy_plugin_manager.js';
import { PluginForge } from './plugin_forge.js';

export class PluginHub {
    constructor(agent, options = {}) {
        this.agent = agent;
        this.libraryDir = options.libraryDir || path.resolve(process.cwd(), 'plugins/library');
        this.registryFile = path.join(this.libraryDir, 'registry.json');
        this.lazy = new LazyPluginManager(agent, {
            maxRssMB: options.maxRssMB ?? 260,
            idleTtlMs: options.idleTtlMs ?? 5 * 60 * 1000,
        });
        registerDefaultPlugins(this.lazy);

        this.forge = new PluginForge(this.lazy, {
            pluginsDir: this.libraryDir,
            maxRssMB: options.maxRssMB ?? 260,
            claudeBin: options.claudeBin,
            baseUrl: options.baseUrl,
            model: options.model,
        });

        this.catalog = {}; // persisted custom plugin metadata
        this.loadedCustom = new Map(); // name -> { version, module, loadedAt }
    }

    /** Load persisted custom plugin index from disk (0 code loaded until invoked). */
    async init() {
        await fs.mkdir(this.libraryDir, { recursive: true });
        try {
            const raw = await fs.readFile(this.registryFile, 'utf8');
            this.catalog = JSON.parse(raw || '{}');
        } catch {
            this.catalog = {};
        }
        return Object.keys(this.catalog);
    }

    async _saveCatalog() {
        await fs.mkdir(this.libraryDir, { recursive: true });
        await fs.writeFile(this.registryFile, JSON.stringify(this.catalog, null, 2), 'utf8');
    }

    /**
     * Resolve a capability by name across Tier 1/2 (built-in lazy) and Tier 3 (custom library).
     * Automatically hot-reloads custom plugins when their version changes on disk.
     */
    async resolve(name) {
        if (this.lazy.registry.has(name)) {
            return { tier: 'builtin', name, plugin: await this.lazy.ensure(name) };
        }
        const meta = this.catalog[name];
        if (meta) {
            const mod = await this.hotLoadCustom(name);
            return { tier: 'custom', name, plugin: mod };
        }
        return null;
    }

    /** Hot-load or hot-reload a custom plugin from disk without restarting the bot. */
    async hotLoadCustom(name) {
        const meta = this.catalog[name];
        if (!meta) throw new Error(`Custom plugin not in registry: ${name}`);
        const absFile = path.resolve(this.libraryDir, meta.file);

        const prev = this.loadedCustom.get(name);
        if (prev && prev.version === meta.version) {
            return prev.module;
        }
        if (prev?.module?.dispose) {
            try { prev.module.dispose(); } catch {}
        }

        const bustUrl = `file://${absFile.replace(/\\/g, '/')}?v=${meta.version}_${Date.now()}`;
        const mod = await import(bustUrl);
        this.loadedCustom.set(name, { version: meta.version, module: mod, loadedAt: Date.now() });
        meta.useCount = (meta.useCount || 0) + 1;
        await this._saveCatalog();
        console.log(`[plugin-hub] hot-loaded custom plugin '${name}' v${meta.version}`);
        return mod;
    }

    /** Register or upgrade a custom plugin file on disk and hot-reload it immediately. */
    async registerAndHotReload(name, { file, description = '', triggers = [] }) {
        const prevVer = this.catalog[name]?.version || 0;
        this.catalog[name] = {
            name,
            file,
            description,
            triggers,
            version: prevVer + 1,
            updatedAt: new Date().toISOString(),
            useCount: this.catalog[name]?.useCount || 0,
        };
        await this._saveCatalog();
        return this.hotLoadCustom(name);
    }

    /**
     * Capability-gap fallback: if Tier 1/2/3 has no plugin for the task, ask headless
     * Claude Code to write a lightweight plugin, save to registry.json, and hot-load it.
     */
    async resolveOrForge(name, spec, triggers = []) {
        const existing = await this.resolve(name);
        if (existing) return existing;

        const forged = await this.forge.forge(name, spec);
        if (!forged.ok) return { tier: 'error', error: forged.error };

        const relFile = path.basename(forged.file);
        const mod = await this.registerAndHotReload(name, { file: relFile, description: spec, triggers });
        return { tier: 'forged_hot', name, plugin: mod };
    }

    listAll() {
        return {
            builtin: this.lazy.listStatus(),
            custom: Object.values(this.catalog),
        };
    }
}
