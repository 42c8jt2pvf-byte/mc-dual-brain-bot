// Priority Body Lock Arbiter (inspired by Buaichilajiao/minecraft-companion `withBody`).
// Ensures reflexes, player orders, and autonomous goals never fight over movement/hands.

export const PRIORITY = {
    AUTONOMOUS: 30,
    PLAYER: 70,
    GUARDIAN: 100,
};

export class BodyArbiter {
    constructor() {
        this.current = null; // { owner, priority, abortController, startedAt }
        this.stats = { acquired: 0, preempted: 0, rejected: 0 };
    }

    /**
     * Run `fn(signal)` with exclusive body ownership at the given priority.
     * Higher priority preempts lower priority cleanly via AbortSignal.
     */
    async withBody(owner, priority, fn) {
        if (this.current) {
            if (priority <= this.current.priority) {
                this.stats.rejected++;
                return { ok: false, reason: `busy(${this.current.owner}:${this.current.priority})` };
            }
            this.stats.preempted++;
            this.current.abortController.abort(`preempted_by_${owner}`);
        }

        const abortController = new AbortController();
        const lease = { owner, priority, abortController, startedAt: Date.now() };
        this.current = lease;
        this.stats.acquired++;

        try {
            const result = await fn(abortController.signal);
            return { ok: true, result };
        } finally {
            if (this.current === lease) {
                this.current = null;
            }
        }
    }

    getOwner() {
        return this.current ? { owner: this.current.owner, priority: this.current.priority } : null;
    }
}
