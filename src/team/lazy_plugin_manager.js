// On-Demand Lazy Plugin Manager (0 MB startup footprint + RSS memory guard + idle eviction)
// Designed for RAM-constrained servers (e.g., 3.8 GiB VPS sharing Paper + LLM bot + QQ bridge).

export class LazyPluginManager {
    constructor(agent, options = {}) {
        this.agent = agent;
        this.maxRssMB = options.maxRssMB ?? 260;
        this.idleTtlMs = options.idleTtlMs ?? 5 * 60 * 1000;
        this.registry = new Map(); // name -> { loader, heavy, description, instance, loadedAt, lastUsedAt }
        this.stats = { loads: 0, hits: 0, evictions: 0, memorySkips: 0 };
    }

    /** Register a lazy plugin descriptor without loading its module. */
    register(name, { loader, heavy = false, description = '' }) {
        this.registry.set(name, {
            name,
            loader,
            heavy,
            description,
            instance: null,
            loadedAt: 0,
            lastUsedAt: 0,
        });
    }

    getRssMB() {
        return Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10;
    }

    /** Dynamically load a plugin only when first requested. */
    async ensure(name) {
        const entry = this.registry.get(name);
        if (!entry) throw new Error(`Unknown lazy plugin: ${name}`);

        const now = Date.now();
        if (entry.instance) {
            entry.lastUsedAt = now;
            this.stats.hits++;
            return entry.instance;
        }

        const rssMB = this.getRssMB();
        if (entry.heavy && rssMB >= this.maxRssMB) {
            this.stats.memorySkips++;
            console.warn(`[lazy-plugin] skipped heavy plugin '${name}' due to RSS=${rssMB}MB >= ${this.maxRssMB}MB`);
            return null;
        }

        const mod = await entry.loader(this.agent);
        entry.instance = mod;
        entry.loadedAt = now;
        entry.lastUsedAt = now;
        this.stats.loads++;
        console.log(`[lazy-plugin] loaded '${name}' on demand (RSS=${this.getRssMB()}MB)`);
        return entry.instance;
    }

    /** Unload idle plugins past TTL so V8 can reclaim memory. */
    evictIdle(now = Date.now()) {
        let evicted = 0;
        for (const entry of this.registry.values()) {
            if (!entry.instance) continue;
            if (now - entry.lastUsedAt >= this.idleTtlMs) {
                try { entry.instance.dispose?.(); } catch {}
                entry.instance = null;
                entry.loadedAt = 0;
                evicted++;
                this.stats.evictions++;
            }
        }
        return evicted;
    }

    listStatus() {
        return [...this.registry.values()].map(e => ({
            name: e.name,
            loaded: Boolean(e.instance),
            heavy: e.heavy,
            description: e.description,
        }));
    }
}

/** Register built-in default MC capability plugins (all lazy, 0 MB until used). */
export function registerDefaultPlugins(manager) {
    manager.register('tool', {
        heavy: false,
        description: 'Auto-equip optimal mining/digging tool (mineflayer-tool)',
        loader: async (agent) => {
            const mod = await import('mineflayer-tool');
            const plugin = mod.plugin || mod.default?.plugin || mod.default;
            if (agent?.bot && plugin && !agent.bot.tool) agent.bot.loadPlugin(plugin);
            return { equipBest: (block) => agent?.bot?.tool?.equipForBlock?.(block) };
        },
    });

    manager.register('hawkeye', {
        heavy: false,
        description: 'Ranged bow/crossbow auto-aiming (mineflayer-hawkeye)',
        loader: async (agent) => {
            const mod = await import('mineflayer-hawkeye');
            const plugin = mod.default || mod;
            if (agent?.bot && plugin && !agent.bot.hawkEye) agent.bot.loadPlugin(plugin);
            return { autoAttack: (target) => agent?.bot?.hawkEye?.autoAttack?.(target, 'bow') };
        },
    });

    manager.register('blueprint', {
        heavy: false,
        description: 'Parameterized survival blueprints (cabin, watchtower, farm, bridge)',
        loader: async () => import('../patterns/blueprint_builder.js'),
    });

    manager.register('stuck_guard', {
        heavy: false,
        description: '4-level automatic StuckDetector recovery',
        loader: async () => {
            const { StuckDetector } = await import('./stuck_detector.js');
            return new StuckDetector();
        },
    });

    manager.register('body_arbiter', {
        heavy: false,
        description: 'Priority body lock (GUARDIAN > PLAYER > AUTONOMOUS)',
        loader: async () => {
            const { BodyArbiter } = await import('./body_arbiter.js');
            return new BodyArbiter();
        },
    });
}
