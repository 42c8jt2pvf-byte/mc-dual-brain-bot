// BodyClient: the only way the brain touches the world.
// All calls go through one serialized queue; safety can abort the in-flight call.

export class BodyClient {
    constructor({ url, timeoutMs = 90_000, log = console.log } = {}) {
        this.url = String(url || 'http://127.0.0.1:38765').replace(/\/+$/, '');
        this.timeoutMs = timeoutMs;
        this.log = log;
        this.nextId = 1;
        this.tools = [];
        this.lastState = null;
        this.lastStateAt = 0;
        this.inflight = null; // { controller, name }
        this.writerToken = String(process.env.BODY_WRITER_TOKEN || '');
    }

    async rpc(method, params = {}, { timeoutMs = this.timeoutMs, signal } = {}) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(new Error(`body rpc timeout: ${method}`)), timeoutMs);
        const onAbort = () => controller.abort(signal.reason || new Error('aborted'));
        if (signal) {
            if (signal.aborted) onAbort();
            else signal.addEventListener('abort', onAbort, { once: true });
        }
        try {
            const res = await fetch(`${this.url}/mcp`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    ...(this.writerToken ? { 'x-writer-token': this.writerToken } : {}),
                },
                body: JSON.stringify({ jsonrpc: '2.0', id: this.nextId++, method, params }),
                signal: controller.signal,
            });
            if (!res.ok) throw new Error(`body http ${res.status}`);
            const json = await res.json();
            if (json.error) throw new Error(json.error.message || 'body rpc error');
            return json.result;
        } finally {
            clearTimeout(timer);
            if (signal) signal.removeEventListener('abort', onAbort);
        }
    }

    async init() {
        // The body accepts stateless MCP calls; initialize is still sent for protocol correctness.
        try {
            await this.rpc('initialize', {
                protocolVersion: '2024-11-05',
                capabilities: {},
                clientInfo: { name: 'mc-brain-v7', version: '7.0.0' },
            }, { timeoutMs: 8000 });
        } catch (err) {
            this.log(`[body] initialize warning: ${err?.message || err}`);
        }
        await this.refreshTools();
        return this.tools;
    }

    async refreshTools() {
        const result = await this.rpc('tools/list', {}, { timeoutMs: 8000 });
        this.tools = Array.isArray(result?.tools) ? result.tools : [];
        return this.tools;
    }

    hasTool(name) {
        return this.tools.some(t => t.name === name);
    }

    async call(name, args = {}, { timeoutMs, signal } = {}) {
        const controller = new AbortController();
        const onAbort = () => controller.abort(signal.reason || new Error('aborted'));
        if (signal) {
            if (signal.aborted) onAbort();
            else signal.addEventListener('abort', onAbort, { once: true });
        }
        this.inflight = { controller, name };
        try {
            const result = await this.rpc('tools/call', { name, arguments: args }, {
                timeoutMs: timeoutMs || this.timeoutMs,
                signal: controller.signal,
            });
            const text = result?.content?.map(c => c?.text || '').join('\n') || '';
            return { text, raw: result, isError: Boolean(result?.isError) };
        } finally {
            this.inflight = null;
            if (signal) signal.removeEventListener('abort', onAbort);
        }
    }

    /** Abort the in-flight body call and tell the body to stop moving/digging. */
    async preempt(reason = 'safety') {
        try { this.inflight?.controller.abort(new Error(reason)); } catch {}
        try {
            await this.rpc('tools/call', { name: 'stop_action', arguments: {} }, { timeoutMs: 5000 });
        } catch {}
    }

    async getState({ fresh = false, timeoutMs = 8000 } = {}) {
        const now = Date.now();
        if (!fresh && this.lastState && now - this.lastStateAt < 700) return this.lastState;
        const out = await this.call('get_state', {}, { timeoutMs });
        try {
            this.lastState = JSON.parse(out.text);
            this.lastStateAt = Date.now();
            return this.lastState;
        } catch {
            throw new Error(`get_state returned non-JSON: ${out.text.slice(0, 120)}`);
        }
    }

    /** Follow the body's SSE stream. Calls onEvent(eventName, data). Reconnects forever. */
    async events(onEvent, { signal } = {}) {
        while (!signal?.aborted) {
            try {
                const res = await fetch(`${this.url}/events`, {
                    signal,
                    headers: this.writerToken ? { 'x-writer-token': this.writerToken } : {},
                });
                if (!res.ok || !res.body) throw new Error(`events http ${res.status}`);
                this.log('[body] event stream connected');
                const reader = res.body.getReader();
                const decoder = new TextDecoder();
                let buf = '';
                let event = 'message';
                while (true) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    buf += decoder.decode(value, { stream: true });
                    const lines = buf.split('\n');
                    buf = lines.pop() || '';
                    for (const line of lines) {
                        if (line.startsWith('event:')) event = line.slice(6).trim();
                        else if (line.startsWith('data:')) {
                            const raw = line.slice(5).trim();
                            let data = {};
                            try { data = JSON.parse(raw); } catch {}
                            try { onEvent(event, data); } catch (err) { this.log(`[body] event handler error: ${err?.message || err}`); }
                        }
                    }
                }
            } catch (err) {
                if (signal?.aborted) break;
                this.log(`[body] event stream lost: ${err?.message || err}; retrying in 3s`);
            }
            await new Promise(r => setTimeout(r, 3000));
        }
    }
}

/** One writer for all body actions. Higher priority aborts the lower one. */
export class BodyBus {
    constructor(body, { log = console.log } = {}) {
        this.body = body;
        this.log = log;
        this.active = null; // { priority, name, controller, startedAt }
        this.queue = [];
        this.seq = 0;
    }

    async run(name, args, { priority = 50, timeoutMs, signal } = {}) {
        if (this.active && priority > this.active.priority) {
            this.log(`[bus] preempt ${this.active.name} (${this.active.priority}) with ${name} (${priority})`);
            try { this.active.controller.abort(new Error(`preempted by ${name}`)); } catch {}
            try { await this.body.preempt(`preempted by ${name}`); } catch {}
        }
        if (this.active) {
            await new Promise((resolve, reject) => {
                const waiter = { priority, name, resolve, reject };
                this.queue.push(waiter);
                this.queue.sort((a, b) => b.priority - a.priority);
                if (signal) signal.addEventListener('abort', () => {
                    const i = this.queue.indexOf(waiter);
                    if (i >= 0) { this.queue.splice(i, 1); reject(new Error('aborted while queued')); }
                }, { once: true });
            });
        }
        const controller = new AbortController();
        const onAbort = () => controller.abort(signal.reason || new Error('aborted'));
        if (signal) {
            if (signal.aborted) onAbort();
            else signal.addEventListener('abort', onAbort, { once: true });
        }
        this.active = { priority, name, controller, startedAt: Date.now(), seq: ++this.seq };
        try {
            return await this.body.call(name, args, { timeoutMs, signal: controller.signal });
        } finally {
            this.active = null;
            if (signal) signal.removeEventListener('abort', onAbort);
            const next = this.queue.shift();
            if (next) next.resolve();
        }
    }

    stop(reason = 'stop') {
        try { this.active?.controller.abort(new Error(reason)); } catch {}
        return this.body.preempt(reason).catch(() => {});
    }

    get busy() {
        return Boolean(this.active);
    }
}
