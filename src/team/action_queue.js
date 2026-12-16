// MC-Native Dual-System ActionQueue v2
// Combines:
// - Acting-While-Thinking batched execution & background prefetch (RRARA + JoyTwin)
// - Cancellable task tokens & event hooks (inspired by airi TaskExecutor + CancellationToken)
// - Silent execution: zero public-chat progress bar spam (console diagnostics only)

import { EventEmitter } from 'node:events';

export class CancellationToken {
    constructor(version = 0) {
        this.version = version;
        this.isCancelled = false;
        this.reason = '';
        this._listeners = [];
    }

    cancel(reason = 'cancelled') {
        if (this.isCancelled) return;
        this.isCancelled = true;
        this.reason = String(reason || 'cancelled');
        for (const fn of this._listeners.splice(0)) {
            try { fn(this.reason); } catch {}
        }
    }

    onCancel(fn) {
        if (typeof fn !== 'function') return;
        if (this.isCancelled) {
            try { fn(this.reason); } catch {}
            return;
        }
        this._listeners.push(fn);
    }
}

export class ActionQueue extends EventEmitter {
    constructor(agent) {
        super();
        this.agent = agent;
        this.intentVersion = 0;
        this.activeToken = new CancellationToken(0);
        this.prefetch = null; // { version, promise, startedAt }
        this.stats = {
            batches: 0,
            stepsExecuted: 0,
            prefetchStarted: 0,
            prefetchHits: 0,
            prefetchDiscarded: 0,
            hazardPauses: 0,
            cancellations: 0,
        };
    }

    bumpVersion(reason = 'user') {
        this.intentVersion++;
        if (this.activeToken && !this.activeToken.isCancelled) {
            this.activeToken.cancel(reason);
            this.stats.cancellations++;
        }
        this.activeToken = new CancellationToken(this.intentVersion);
        if (this.prefetch && this.prefetch.version !== this.intentVersion) {
            this.stats.prefetchDiscarded++;
            this.prefetch = null;
        }
        this.emit('preempt', { version: this.intentVersion, reason });
        return this.intentVersion;
    }

    getVersion() {
        return this.intentVersion;
    }

    getToken() {
        return this.activeToken;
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
     * Bound to the current intentVersion & CancellationToken.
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
     * Returns null if no prefetch exists or if invalidated by cancellation/interrupt.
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
        this.emit('prefetch_hit', { version: expectedVersion, ms: out.ms });
        console.log(`[dual-sys] prefetch HIT v=${expectedVersion} (${out.ms}ms, hits=${this.stats.prefetchHits})`);
        return out.res;
    }

    /**
     * Progress bar / public-chat stage spam is intentionally disabled.
     * Returns empty string so no `[进度 X/Y]` line is ever sent to Minecraft chat.
     */
    formatStageBrief() {
        return '';
    }
}
