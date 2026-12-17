// GTM v1 body bridge. Talks to the Forge client mod (or body/simulator.mjs) over
// loopback HTTP + SSE, following contract/CONTRACT.md and contract/v1/types.mjs.
//
// Guarantees the brain relies on:
// - one writer token on every mutating call (`x-writer-token`);
// - the same action id never triggers a second physical action: local cache first,
//   server-side idempotency second;
// - a transport timeout is reconciled through GET /job/{id} and never replayed;
// - /state and /job responses are validated against the v1 contract and invalid
//   payloads raise a readable BodyClientError.
//
// Topology (contract §0.1): the body URL is loopback on the client host. Pack is
// reached separately through the SSH local forward to 127.0.0.1:38781; this client
// never talks to the server's public interface.

import { randomUUID } from 'node:crypto';
import {
    SCHEMA_VERSION,
    validateAction,
    validateJob,
    validateState,
} from '../contract/v1/types.mjs';

const TERMINAL_STATUSES = new Set(['done', 'failed', 'cancelled', 'unknown']);
const DEFAULT_POLL_INTERVAL_MS = 25;
const RECONCILE_TIMEOUT_MS = 10000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class BodyClientError extends Error {
    constructor(code, message, details = {}) {
        super(message);
        this.name = 'BodyClientError';
        this.code = code;
        this.status = details.status ?? null;
        this.jobId = details.jobId ?? null;
        this.details = details;
    }
}

export const isTerminalJobStatus = (status) => TERMINAL_STATUSES.has(status);

function canonicalJson(value) {
    if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
    if (value && typeof value === 'object') {
        const keys = Object.keys(value).sort();
        return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
    }
    return JSON.stringify(value ?? null);
}

// Contract §7.2 hashes {kind,args}. `expect`/`timeoutMs` are advisory and may
// legitimately differ on a resumed step, so they must not turn a duplicate id
// into a conflict.
const actionKey = (action) => canonicalJson({ kind: action.kind, args: action.args ?? null });

function parseSseFrame(text) {
    const dataLines = [];
    let event = 'message';
    let id;
    for (const line of text.split('\n')) {
        if (!line || line.startsWith(':')) continue;
        const colon = line.indexOf(':');
        const field = colon === -1 ? line : line.slice(0, colon);
        let value = colon === -1 ? '' : line.slice(colon + 1);
        if (value.startsWith(' ')) value = value.slice(1);
        if (field === 'event') event = value;
        else if (field === 'data') dataLines.push(value);
        else if (field === 'id') id = value;
    }
    if (dataLines.length === 0) return null;
    const raw = dataLines.join('\n');
    let data = raw;
    try {
        data = JSON.parse(raw);
    } catch {
        // Non-JSON SSE payloads are passed through as raw text.
    }
    return { event, data, id, raw };
}

export class BodyClient {
    #token;
    #fetch;
    #pollIntervalMs;
    #cache = new Map(); // action id -> { actionJson, promise }

    constructor({ url, token, timeoutMs = 75000, pollIntervalMs = DEFAULT_POLL_INTERVAL_MS, fetch: fetchImpl } = {}) {
        if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) {
            throw new TypeError('BodyClient: url must be an http(s) URL');
        }
        if (typeof token !== 'string' || token.trim() === '') {
            throw new TypeError('BodyClient: token must be a non-empty string');
        }
        if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
            throw new TypeError('BodyClient: timeoutMs must be a positive integer');
        }
        this.url = url.replace(/\/+$/, '');
        this.timeoutMs = timeoutMs;
        this.#token = token;
        this.#pollIntervalMs = pollIntervalMs;
        this.#fetch = fetchImpl ?? globalThis.fetch;
        if (typeof this.#fetch !== 'function') {
            throw new TypeError('BodyClient: no fetch implementation available');
        }
    }

    // ------------------------------------------------------------------ transport

    async #request(method, path, { body, timeoutMs = this.timeoutMs, auth = false, signal } = {}) {
        const headers = { accept: 'application/json' };
        if (body !== undefined) headers['content-type'] = 'application/json';
        if (auth) headers['x-writer-token'] = this.#token;

        const signals = [AbortSignal.timeout(timeoutMs)];
        if (signal) signals.push(signal);

        let res;
        try {
            res = await this.#fetch(`${this.url}${path}`, {
                method,
                headers,
                body: body === undefined ? undefined : JSON.stringify(body),
                signal: AbortSignal.any(signals),
            });
        } catch (err) {
            const timedOut = err?.name === 'TimeoutError' || err?.name === 'AbortError';
            throw new BodyClientError(
                timedOut ? 'timeout' : 'not_connected',
                `${method} ${path} ${timedOut ? `timed out after ${timeoutMs}ms` : `failed: ${err?.message ?? err}`}`,
                { cause: err },
            );
        }

        const text = await res.text();
        let parsed = null;
        if (text) {
            try {
                parsed = JSON.parse(text);
            } catch {
                throw new BodyClientError('bad_json', `${method} ${path} returned non-JSON (HTTP ${res.status})`, { status: res.status });
            }
        }
        if (!res.ok) {
            const code = parsed?.error?.code ?? (res.status === 403 ? 'writer_token' : `http_${res.status}`);
            const message = parsed?.error?.message ?? `${method} ${path} failed with HTTP ${res.status}`;
            throw new BodyClientError(code, message, { status: res.status, details: parsed });
        }
        if (parsed === null) {
            throw new BodyClientError('bad_json', `${method} ${path} returned an empty body`, { status: res.status });
        }
        return parsed;
    }

    #readJob(value, label) {
        if (!value || typeof value !== 'object' || Array.isArray(value)) {
            throw new BodyClientError('contract', `${label} returned no job object`);
        }
        const errors = validateJob(value);
        if (errors.length) {
            throw new BodyClientError('contract', `${label} returned an invalid job: ${errors.join('; ')}`, { jobId: value.id ?? null });
        }
        return value;
    }

    // ------------------------------------------------------------------ reads

    async health() {
        return this.#request('GET', '/health');
    }

    async state() {
        const raw = await this.#request('GET', '/state');
        const state = raw?.state ?? raw;
        const errors = validateState(state);
        if (errors.length) {
            throw new BodyClientError('contract', `GET /state returned an invalid state: ${errors.join('; ')}`);
        }
        return state;
    }

    async job(id, { timeoutMs = this.timeoutMs } = {}) {
        if (typeof id !== 'string' || id.length === 0) {
            throw new BodyClientError('invalid_action', 'job(id) requires a non-empty action id');
        }
        const raw = await this.#request('GET', `/job/${encodeURIComponent(id)}`, { timeoutMs });
        return this.#readJob(raw?.job ?? raw, `GET /job/${id}`);
    }

    // ------------------------------------------------------------------ writes

    async act(action, { wait = true, timeoutMs } = {}) {
        const errors = validateAction(action);
        if (errors.length) {
            throw new BodyClientError('invalid_action', `act rejected locally: ${errors.join('; ')}`);
        }
        const actionJson = actionKey(action);
        const cached = this.#cache.get(action.id);
        if (cached) {
            if (cached.actionJson !== actionJson) {
                throw new BodyClientError('id_conflict', `action id ${action.id} was already used with different arguments`);
            }
            return cached.promise;
        }

        const entry = { actionJson, promise: null };
        entry.promise = this.#runAct(action, { wait, timeoutMs }).catch((err) => {
            // Rejections (4xx) mean nothing was executed, so the id stays reusable.
            const definitive = err instanceof BodyClientError
                && (err.code === 'invalid_action' || err.code === 'id_conflict'
                    || (err.status !== null && err.status >= 400 && err.status < 500));
            if (definitive) this.#cache.delete(action.id);
            throw err;
        });
        this.#cache.set(action.id, entry);
        return entry.promise;
    }

    async #runAct(action, { wait, timeoutMs }) {
        const requestTimeout = timeoutMs ?? action.timeoutMs ?? this.timeoutMs;
        const deadline = Date.now() + (action.timeoutMs ?? timeoutMs ?? this.timeoutMs);

        let response;
        try {
            response = await this.#request('POST', '/act', { body: action, auth: true, timeoutMs: requestTimeout });
        } catch (err) {
            if (err instanceof BodyClientError && err.code === 'timeout') {
                return this.#reconcile(action, err);
            }
            throw err;
        }
        if (response?.ok !== true) {
            const code = response?.error?.code ?? 'rejected';
            const message = response?.error?.message ?? `POST /act rejected ${action.id}`;
            throw new BodyClientError(code, message, { status: 200, details: response });
        }
        const job = this.#readJob(response?.job, 'POST /act');
        return this.#settle(job, { wait, deadline });
    }

    async #settle(job, { wait, deadline }) {
        if (!wait || TERMINAL_STATUSES.has(job.status)) return job;
        let current = job;
        while (!TERMINAL_STATUSES.has(current.status)) {
            if (Date.now() >= deadline) {
                return this.#unknownJob(job.id, job.kind, 'timeout', `job ${job.id} was still ${current.status} when the deadline expired`);
            }
            await sleep(this.#pollIntervalMs);
            try {
                current = await this.job(job.id, { timeoutMs: Math.min(this.timeoutMs, RECONCILE_TIMEOUT_MS) });
            } catch (err) {
                if (err instanceof BodyClientError && (err.code === 'unknown_job' || err.status === 404)) {
                    return this.#unknownJob(job.id, job.kind, 'result_unknown', `body no longer knows job ${job.id}`);
                }
                throw err;
            }
        }
        return current;
    }

    // Transport timeout: ask the body what happened. Never re-POST the action.
    async #reconcile(action, timeoutError) {
        try {
            return await this.job(action.id, { timeoutMs: Math.min(this.timeoutMs, RECONCILE_TIMEOUT_MS) });
        } catch (err) {
            if (err instanceof BodyClientError && (err.code === 'unknown_job' || err.status === 404)) {
                return this.#unknownJob(action.id, action.kind, 'result_unknown', `POST /act timed out and the body has no job ${action.id}`);
            }
            const error = new BodyClientError(
                'transport_timeout',
                `POST /act timed out (${timeoutError.message}) and GET /job/${action.id} failed: ${err.message}`,
                { cause: err, jobId: action.id },
            );
            error.unknown = true;
            throw error;
        }
    }

    #unknownJob(id, kind, code, message) {
        return {
            schemaVersion: SCHEMA_VERSION,
            id,
            kind,
            status: 'unknown',
            error: { code, message },
        };
    }

    async cancel(id, { timeoutMs } = {}) {
        if (typeof id !== 'string' || id.length === 0) {
            throw new BodyClientError('invalid_action', 'cancel(id) requires a non-empty action id');
        }
        const raw = await this.#request('POST', '/cancel', { body: { id }, auth: true, timeoutMs });
        const job = this.#readJob(raw?.job ?? raw, 'POST /cancel');
        const cached = this.#cache.get(id);
        if (cached) cached.promise = Promise.resolve(job);
        return job;
    }

    async chat(text, { id, wait = true, timeoutMs } = {}) {
        if (typeof text !== 'string') {
            throw new BodyClientError('invalid_action', 'chat(text) requires a string');
        }
        if (text.trimStart().startsWith('/')) {
            throw new BodyClientError('invalid_action', 'chat text must not start with / (commands are not allowed)');
        }
        const actionId = typeof id === 'string' && id.length > 0 ? id : `chat_${randomUUID()}`;
        const probe = { schemaVersion: SCHEMA_VERSION, id: actionId, kind: 'chat', args: { text } };
        const errors = validateAction(probe);
        if (errors.length) {
            throw new BodyClientError('invalid_action', `chat rejected locally: ${errors.join('; ')}`);
        }

        const requestTimeout = timeoutMs ?? this.timeoutMs;
        const raw = await this.#request('POST', '/chat', { body: { text, id: actionId }, auth: true, timeoutMs: requestTimeout });
        let job = this.#readJob(raw?.job ?? raw, 'POST /chat');
        job = await this.#settle(job, { wait, deadline: Date.now() + requestTimeout });
        if (typeof id === 'string' && id.length > 0) {
            this.#cache.set(actionId, { actionJson: actionKey(probe), promise: Promise.resolve(job) });
        }
        return job;
    }

    // ------------------------------------------------------------------ SSE

    /**
     * Subscribe to the body event stream.
     * @param {(message: {event: string, data: any, id?: string, raw: string}) => void} onEvent
     * @param {{lastEventId?: string|number, signal?: AbortSignal}} [options]
     *        lastEventId resumes after a reconnect (contract §1, Last-Event-ID).
     * @returns {Promise<{close: () => void, done: Promise<void>, readonly lastEventId: string|null}>}
     */
    async events(onEvent, { lastEventId, signal } = {}) {
        if (typeof onEvent !== 'function') throw new TypeError('events(onEvent) requires a function');

        const controller = new AbortController();
        if (signal) {
            if (signal.aborted) controller.abort();
            else signal.addEventListener('abort', () => controller.abort(), { once: true });
        }

        const headers = { accept: 'text/event-stream' };
        if (lastEventId !== undefined && lastEventId !== null) headers['last-event-id'] = String(lastEventId);

        let res;
        try {
            res = await this.#fetch(`${this.url}/events`, { headers, signal: controller.signal });
        } catch (err) {
            if (controller.signal.aborted) {
                return { close: () => {}, done: Promise.resolve(), lastEventId: null };
            }
            throw new BodyClientError('not_connected', `GET /events failed: ${err?.message ?? err}`, { cause: err });
        }
        if (!res.ok || !res.body) {
            throw new BodyClientError('sse', `GET /events failed with HTTP ${res.status}`, { status: res.status });
        }

        const state = { lastEventId: lastEventId !== undefined && lastEventId !== null ? String(lastEventId) : null };
        const done = this.#pump(res.body, onEvent, state).catch((err) => {
            if (controller.signal.aborted) return;
            try {
                onEvent({ event: 'client_error', data: { message: String(err?.message ?? err) }, id: state.lastEventId });
            } catch {
                // the listener must not break the bridge
            }
        });

        const handle = {
            close: () => controller.abort(),
            done,
            get lastEventId() {
                return state.lastEventId;
            },
        };
        return handle;
    }

    async #pump(stream, onEvent, state) {
        const reader = stream.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        try {
            for (;;) {
                const { value, done } = await reader.read();
                if (done) break;
                buffer += decoder.decode(value, { stream: true });
                buffer = buffer.replace(/\r\n/g, '\n');
                for (;;) {
                    const index = buffer.indexOf('\n\n');
                    if (index === -1) break;
                    const frameText = buffer.slice(0, index);
                    buffer = buffer.slice(index + 2);
                    const message = parseSseFrame(frameText);
                    if (!message) continue;
                    if (message.id !== undefined) state.lastEventId = message.id;
                    this.#dispatch(message, onEvent);
                }
            }
        } finally {
            try {
                reader.releaseLock();
            } catch {
                // stream already detached
            }
        }
    }

    #dispatch(message, onEvent) {
        const { event, data, id, raw } = message;
        if (event === 'job' && data && typeof data === 'object'
            && data.schemaVersion === SCHEMA_VERSION && data.kind && data.status) {
            const errors = validateJob(data);
            if (errors.length) {
                throw new BodyClientError('contract', `job event invalid: ${errors.join('; ')}`, { jobId: data.id ?? null });
            }
        }
        try {
            onEvent({ event, data, id, raw });
        } catch {
            // Listener bugs must not tear down the event stream.
        }
    }
}
