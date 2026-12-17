// Adapt the HTTP BodyClient's job-shaped return to the {ok, job, error}
// envelope used by GT skills and the orchestrator.
//
// The HTTP client intentionally returns a Job (and throws on rejection) so it
// can implement idempotency/reconciliation cleanly. Skills prefer a non-throwing
// envelope. This file is the only place that translates between them.

export class BodyAdapter {
    constructor(client) {
        if (!client) throw new TypeError('BodyAdapter requires a BodyClient');
        this.client = client;
    }

    get url() { return this.client.url; }

    async state() { return this.client.state(); }

    async health() { return this.client.health(); }

    async job(id) { return this.client.job(id); }

    async act(action, options = {}) {
        try {
            const job = await this.client.act(action, options);
            return { ok: true, job };
        } catch (err) {
            return { ok: false, error: { code: err?.code || 'body_error', message: err?.message || String(err) }, cause: err };
        }
    }

    async chat(text, options = {}) {
        try {
            const job = await this.client.chat(text, options);
            return { ok: true, job };
        } catch (err) {
            return { ok: false, error: { code: err?.code || 'body_error', message: err?.message || String(err) }, cause: err };
        }
    }

    async cancel(id) { return this.client.cancel(id); }

    events(onEvent, options = {}) { return this.client.events(onEvent, options); }
}

export function adaptBody(client) {
    return client instanceof BodyAdapter ? client : new BodyAdapter(client);
}
