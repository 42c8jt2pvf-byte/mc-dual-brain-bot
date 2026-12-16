// MC-Native Dual-System ActionQueue (RRARA Acting-While-Thinking + JoyTwin Versioned Arbiter)
//
// - Executes batched command queues back-to-back with 0ms LLM pause between steps.
// - Runs lightweight Mineflayer world-state hazard checks (<0.2ms) before each queued step.
// - Prefetches the next LLM turn in the background while the final MC action is still executing.
// - Uses monotonic intentVersion so any human interruption atomically discards stale prefetches.

export class ActionQueue {
    constructor(agent) {
        this.agent = agent;
        this.intentVersion = 0;
        this.prefetch = null; // { version, promise, startedAt }
        this.stats = {
            batches: 0,
            stepsExecuted: 0,
            prefetchStarted: 0,
            prefetchHits: 0,
            prefetchDiscarded: 0,
            hazardPauses: 0,
        };
    }

    bumpVersion(reason = 'user') {
        this.intentVersion++;
        if (this.prefetch && this.prefetch.version !== this.intentVersion) {
            this.stats.prefetchDiscarded++;
            this.prefetch = null;
        }
        return this.intentVersion;
    }

    getVersion() {
        return this.intentVersion;
    }

    /** Fast local System-1 Mineflayer safety check before popping the next queued step. */
    checkMCHazard() {
        const bot = this.agent?.bot;
        if (!bot || !bot.entity) return null;
        if (bot.interrupt_code) return 'interrupted';
        if (typeof bot.health === 'number' && bot.health <= 8) return `low_hp(${bot.health})`;
        if (typeof bot.oxygenLevel === 'number' && bot.oxygenLevel < 8) return `low_air(${bot.oxygenLevel})`;
        return null;
    }

    /**
     * Start background LLM prefetch while the current MC action is executing.
     * Only one prefetch runs at a time, bound to the current intentVersion.
     */
    startPrefetch(historySnapshot, teamOptions, version) {
        if (version !== this.intentVersion) return;
        if (this.prefetch && this.prefetch.version === version) return;
        if (!this.agent?.prompter?.promptConvo) return;

        this.stats.prefetchStarted++;
        const startedAt = Date.now();
        const promise = Promise.resolve()
            .then(() => this.agent.prompter.promptConvo(historySnapshot, teamOptions))
            .then(res => ({ ok: true, res, version, ms: Date.now() - startedAt }))
            .catch(err => ({ ok: false, err, version, ms: Date.now() - startedAt }));

        this.prefetch = { version, promise, startedAt };
    }

    /**
     * Consume a valid prefetched LLM response matching the current intentVersion.
     * Returns null if no prefetch exists or if the version was invalidated by a player interrupt.
     */
    async consumePrefetch(expectedVersion) {
        const slot = this.prefetch;
        this.prefetch = null;
        if (!slot) return null;
        if (slot.version !== expectedVersion || slot.version !== this.intentVersion) {
            this.stats.prefetchDiscarded++;
            return null;
        }
        const out = await slot.promise;
        if (!out.ok || out.version !== this.intentVersion) {
            this.stats.prefetchDiscarded++;
            return null;
        }
        this.stats.prefetchHits++;
        console.log(`[dual-sys] prefetch HIT v=${expectedVersion} (${out.ms}ms, hits=${this.stats.prefetchHits})`);
        return out.res;
    }

    /** Format a concise stage progress brief if the command carries a stage label. */
    formatStageBrief(cmd, index, total) {
        const stage = typeof cmd?.stage === 'string' ? cmd.stage.trim() : '';
        if (!stage) return '';
        if (total > 1) return `[进度 ${index + 1}/${total}] ${stage}`;
        return `[进度] ${stage}`;
    }
}
