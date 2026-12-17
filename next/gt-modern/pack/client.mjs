// Read-only GTM pack client (contract/CONTRACT.md §0.1, §3, §6).
//
// The pack mod is the authority on pack facts: registry, recipes, machine state, server
// health and player authority. It has no write endpoints, so this client only ever issues GET.
//
// Topology (§0.1): Brain runs on the *client* host and reaches the pack through an SSH local
// forward (`ssh -N -L 38781:127.0.0.1:38781 user@server`), i.e. `http://127.0.0.1:38781`.
// The pack itself binds loopback on the server host. Connecting Brain straight to a public
// server port is a contract violation, so non-loopback URLs are rejected unless the caller
// explicitly opts in with `allowNonLoopback` (containers/tests only).
//
// Fingerprint policy: any reply that does not carry a `schemaVersion: "gtm.v1"` envelope plus
// a single, consistent `packFingerprint` is rejected; a reply whose fingerprint differs from
// the pinned one is `stale_pack`, never a "close enough" fallback. Consumers must therefore
// treat a thrown `stale_pack` as "drop every cached fact and re-read the pack".

import {
    SCHEMA_VERSION, validateBlock, validateMachine, validatePlayerAuthority, validateServer, validateWorld,
    validateRecipe, validateQuest,
} from '../contract/v1/types.mjs';

/** Only GET is ever used. Keeping the verb in one place proves the read-only property. */
const READ_ONLY_METHOD = 'GET';

export const PACK_ERROR_CODES = Object.freeze([
    'invalid_args',        // caller misuse (bad url/query/position/id)
    'timeout',             // no reply within timeoutMs
    'network_error',       // transport failed before an HTTP status arrived
    'http_error',          // non-2xx reply
    'bad_response',        // body is not JSON, not an object envelope, or fails its contract validator
    'schema_mismatch',     // envelope schemaVersion is missing or not gtm.v1
    'missing_fingerprint', // envelope carries no fingerprint
    'stale_pack',          // fingerprint differs from the pinned/expected one, or mixed inside one reply
    'authority_violation', // /players did not prove a non-OP survival player (contract §3.2)
    'read_only',           // server answered 405 to the read-only client
]);

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);
const isLoopbackHost = (hostname) => LOOPBACK_HOSTS.has(hostname) || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname);

export class PackError extends Error {
    constructor(code, message, detail = {}) {
        super(message);
        this.name = 'PackError';
        this.code = code;
        this.path = detail.path ?? null;
        this.status = detail.status ?? null;
        this.expected = detail.expected ?? null;
        this.actual = detail.actual ?? null;
        this.bodyPreview = detail.bodyPreview ?? null;
        if (detail.cause !== undefined) this.cause = detail.cause;
    }
}

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function preview(text) {
    if (typeof text !== 'string') return null;
    return text.length > 200 ? `${text.slice(0, 200)}…` : text;
}

/** Build `?a=1&b=2` from a query object. Undefined/null/empty values are dropped; keys are sorted. */
export function buildQuery(query) {
    if (query === undefined || query === null) return '';
    if (!isObj(query)) throw new PackError('invalid_args', 'query must be a plain object');
    const parts = [];
    for (const key of Object.keys(query).sort()) {
        const value = query[key];
        if (value === undefined || value === null || value === '') continue;
        const kind = typeof value;
        if (kind !== 'string' && kind !== 'number' && kind !== 'boolean') {
            throw new PackError('invalid_args', `query.${key} must be a string, number or boolean`);
        }
        if (kind === 'number' && !Number.isFinite(value)) {
            throw new PackError('invalid_args', `query.${key} must be a finite number`);
        }
        parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
    }
    return parts.length ? `?${parts.join('&')}` : '';
}

/**
 * Every `fingerprint` string found anywhere in a reply, top level included.
 * The pack may stamp the fingerprint on the envelope, on each recipe and on coverage blocks;
 * all of them must agree, otherwise the reply was assembled from more than one pack state.
 */
export function collectFingerprints(value, found = []) {
    if (Array.isArray(value)) {
        for (const entry of value) collectFingerprints(entry, found);
        return found;
    }
    if (isObj(value)) {
        for (const [key, nested] of Object.entries(value)) {
            if (key === 'fingerprint' && typeof nested === 'string') found.push(nested);
            else collectFingerprints(nested, found);
        }
    }
    return found;
}

function positionQuery(pos, label) {
    if (!isObj(pos)) throw new PackError('invalid_args', `${label} requires an object {x,y,z[,dimension]}`);
    for (const axis of ['x', 'y', 'z']) {
        const value = pos[axis];
        if (typeof value !== 'number' || !Number.isFinite(value)) {
            throw new PackError('invalid_args', `${label}.${axis} must be a finite number`);
        }
    }
    return { dimension: pos.dimension, x: pos.x, y: pos.y, z: pos.z };
}

function segmentId(id, label) {
    if (typeof id !== 'string' || id.trim() === '') {
        throw new PackError('invalid_args', `${label} id must be a non-empty string`);
    }
    return encodeURIComponent(id);
}

/**
 * Read-only client for one pack instance.
 *
 * Fingerprint policy:
 * - `expectedFingerprint` given: every reply must match it, otherwise `stale_pack`.
 * - not given: the first successful reply pins the fingerprint for the lifetime of the client
 *   (a mid-session change still raises `stale_pack`).
 *
 * `token` (optional) is sent as the `x-pack-token` header only; it is never stored on the
 * instance in a readable field, never put in URLs and never echoed in error messages.
 *
 * `allowNonLoopback` exists for tests/containers; the contract deployment is the SSH tunnel.
 */
export class PackClient {
    #baseUrl;
    #token;
    #timeoutMs;
    #fingerprint;

    constructor(options = {}) {
        if (!isObj(options)) throw new PackError('invalid_args', 'PackClient options must be an object');
        const { url, token = null, timeoutMs = 30000, expectedFingerprint = null, allowNonLoopback = false } = options;
        if (typeof url !== 'string' || url.trim() === '') {
            throw new PackError('invalid_args', 'PackClient url is required');
        }
        let parsed;
        try {
            parsed = new URL(url);
        } catch {
            throw new PackError('invalid_args', `PackClient url is not a valid URL: ${url}`);
        }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            throw new PackError('invalid_args', 'PackClient url must be http: or https:');
        }
        if (!isLoopbackHost(parsed.hostname) && allowNonLoopback !== true) {
            throw new PackError(
                'invalid_args',
                `PackClient url must be loopback (contract §0.1: reach the pack through the local SSH -L tunnel); got host ${parsed.hostname}`,
            );
        }
        if (allowNonLoopback !== false && allowNonLoopback !== true) {
            throw new PackError('invalid_args', 'PackClient allowNonLoopback must be a boolean');
        }
        if (token !== null && (typeof token !== 'string' || token === '')) {
            throw new PackError('invalid_args', 'PackClient token must be a non-empty string or null');
        }
        if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
            throw new PackError('invalid_args', 'PackClient timeoutMs must be a positive integer');
        }
        if (expectedFingerprint !== null && (typeof expectedFingerprint !== 'string' || expectedFingerprint.trim() === '')) {
            throw new PackError('invalid_args', 'PackClient expectedFingerprint must be a non-empty string or null');
        }
        this.#baseUrl = url.replace(/\/+$/, '');
        this.#token = token;
        this.#timeoutMs = timeoutMs;
        this.#fingerprint = expectedFingerprint;
    }

    /** Pinned/expected fingerprint (null until the first reply when none was configured). */
    get fingerprint() {
        return this.#fingerprint;
    }

    get baseUrl() {
        return this.#baseUrl;
    }

    get timeoutMs() {
        return this.#timeoutMs;
    }

    /** GET /health — server/mod/fingerprint liveness probe. */
    health() {
        return this.#request('/health');
    }

    /** GET /pack — MC/Forge/GT Modern/modlist and generation info. */
    pack() {
        return this.#request('/pack');
    }

    /** GET /registry/items?q=&limit= */
    items(query) {
        return this.#request('/registry/items', query);
    }

    /** GET /registry/fluids — fluids are their own namespace. */
    fluids() {
        return this.#request('/registry/fluids');
    }

    /** GET /registry/tags — item tags / ore-dictionary equivalents. */
    tags() {
        return this.#request('/registry/tags');
    }

    /** GET /recipes?type=&output=&input=&limit= */
    recipes(query) {
        return this.#request('/recipes', query);
    }

    /** GET /recipe/{id} — returns the bare recipe payload with envelope fields filled in. */
    async recipe(id) {
        const body = await this.#request(`/recipe/${segmentId(id, 'recipe')}`);
        const payload = isObj(body.recipe) ? body.recipe : body;
        return this.#assertPayload(payload, body, validateRecipe, '/recipe', 'recipe');
    }

    /** GET /machines?dimension=&radius=&x=&y=&z= — every entry must satisfy validateMachine. */
    async machines(query) {
        const body = await this.#request('/machines', query);
        if (!Array.isArray(body.machines)) {
            throw new PackError('bad_response', 'machines reply must carry machines[]: GET /machines', { path: '/machines' });
        }
        body.machines = body.machines.map((machine, index) =>
            this.#assertPayload(machine, body, validateMachine, `/machines[${index}]`, 'machine'));
        return body;
    }

    /** GET /machine?dimension=&x=&y=&z= — returns the bare machine payload (§3.1). */
    async machine(pos) {
        const body = await this.#request('/machine', positionQuery(pos, 'machine(pos)'));
        const payload = isObj(body.machine) ? body.machine : body;
        return this.#assertPayload(payload, body, validateMachine, '/machine', 'machine');
    }

    /** GET /block?dimension=&x=&y=&z= — returns the bare block payload (mine/place acceptance, §3.2). */
    async block(pos) {
        const body = await this.#request('/block', positionQuery(pos, 'block(pos)'));
        const payload = isObj(body.block) ? body.block : body;
        return this.#assertPayload(payload, body, validateBlock, '/block', 'block');
    }

    /** GET /blocks?dimension=&radius=&x=&y=&z= — authoritative block list, each entry validated. */
    async blocks(query) {
        const body = await this.#request('/blocks', query);
        if (!Array.isArray(body.blocks)) {
            throw new PackError('bad_response', 'blocks reply must carry blocks[]: GET /blocks', { path: '/blocks' });
        }
        body.blocks = body.blocks.map((block, index) =>
            this.#assertPayload(block, body, validateBlock, `/blocks[${index}]`, 'block'));
        return body;
    }

    /** GET /world?dimension= — authoritative time/weather (sleep acceptance, §3.2). */
    async world(dimension) {
        if (typeof dimension !== 'string' || dimension.trim() === '') {
            throw new PackError('invalid_args', 'world(dimension) requires a non-empty dimension id');
        }
        const body = await this.#request('/world', { dimension });
        this.#assertPayload(body, body, validateWorld, '/world', 'world');
        return body;
    }

    /** GET /server — authoritative TPS/MSPT/online count (validateServer, §3.2). */
    async server() {
        const body = await this.#request('/server');
        this.#assertPayload(body, body, validateServer, '/server', 'server');
        return body;
    }

    /**
     * GET /players?name= — server-side authority for "non-OP + survival" (§3.2).
     * `inventory` is optional on the wire but, when present, is the server-side basis for M2
     * inventory-delta reconciliation. A reply that fails validatePlayerAuthority is refused:
     * the Brain must never accept the Body's own claim about op/gameMode as M1/M2 evidence.
     */
    async players(name) {
        if (typeof name !== 'string' || name.trim() === '') {
            throw new PackError('invalid_args', 'players(name) requires a non-empty player name');
        }
        const body = await this.#request('/players', { name });
        const errors = validatePlayerAuthority(body);
        if (body?.name !== name) errors.push(`players reply is for ${body?.name ?? 'unknown'}, requested ${name}`);
        if (errors.length) {
            throw new PackError(
                'authority_violation',
                `players reply does not prove a non-OP survival player: ${errors.join('; ')}`,
                { path: '/players', actual: body.gameMode ?? null },
            );
        }
        return body;
    }

    /** GET /quests */
    quests() {
        return this.#request('/quests');
    }

    /** GET /quest/{id} — returns the bare quest payload with envelope fields filled in. */
    async quest(id) {
        const body = await this.#request(`/quest/${segmentId(id, 'quest')}`);
        const payload = isObj(body.quest) ? body.quest : body;
        return this.#assertPayload(payload, body, validateQuest, '/quest', 'quest');
    }

    /** GET /coverage — per-provider declared coverage plus reason codes. */
    coverage() {
        return this.#request('/coverage');
    }

    async #request(path, query) {
        const target = `${this.#baseUrl}${path}${buildQuery(query)}`;
        const headers = { accept: 'application/json' };
        if (this.#token !== null) headers['x-pack-token'] = this.#token;

        let response;
        try {
            response = await fetch(target, {
                method: READ_ONLY_METHOD,
                headers,
                redirect: 'manual',
                signal: AbortSignal.timeout(this.#timeoutMs),
            });
        } catch (err) {
            if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
                throw new PackError('timeout', `pack request timed out after ${this.#timeoutMs}ms: GET ${path}`, { path });
            }
            throw new PackError('network_error', `pack request failed: GET ${path}`, { path, cause: err });
        }

        const text = await response.text().catch(() => '');
        if (response.status === 405) {
            throw new PackError('read_only', `pack answered 405 to a read-only GET ${path}`, {
                path, status: 405, bodyPreview: preview(text),
            });
        }
        if (!response.ok) {
            throw new PackError('http_error', `pack replied ${response.status} to GET ${path}`, {
                path, status: response.status, bodyPreview: preview(text),
            });
        }

        let body;
        try {
            body = JSON.parse(text);
        } catch (err) {
            throw new PackError('bad_response', `pack reply is not JSON: GET ${path}`, {
                path, status: response.status, bodyPreview: preview(text), cause: err,
            });
        }
        return this.#accept(body, path);
    }

    #accept(body, path) {
        if (!isObj(body)) {
            throw new PackError('bad_response', `pack reply must be a JSON object envelope: GET ${path}`, { path });
        }
        if (body.schemaVersion !== SCHEMA_VERSION) {
            throw new PackError('schema_mismatch', `pack reply schemaVersion must be ${SCHEMA_VERSION}: GET ${path}`, {
                path, expected: SCHEMA_VERSION, actual: body.schemaVersion ?? null,
            });
        }
        if (typeof body.fingerprint !== 'string' || body.fingerprint === '') {
            throw new PackError('missing_fingerprint', `pack reply carries no fingerprint: GET ${path}`, { path });
        }
        for (const nested of collectFingerprints(body)) {
            if (nested !== body.fingerprint) {
                throw new PackError(
                    'stale_pack',
                    `pack reply mixes fingerprints (envelope ${body.fingerprint}, entry ${nested}): GET ${path}`,
                    { path, expected: body.fingerprint, actual: nested },
                );
            }
        }
        if (this.#fingerprint === null) {
            this.#fingerprint = body.fingerprint;
        } else if (body.fingerprint !== this.#fingerprint) {
            throw new PackError(
                'stale_pack',
                `pack fingerprint changed (expected ${this.#fingerprint}, got ${body.fingerprint}): GET ${path}`,
                { path, expected: this.#fingerprint, actual: body.fingerprint },
            );
        }
        return body;
    }

    #assertPayload(value, envelope, validator, path, label) {
        // A packed `{machine: ...}`/`{block: ...}` or a bare object both work; schemaVersion
        // and fingerprint may live on the envelope, so they are inherited and returned.
        const payload = {
            schemaVersion: value?.schemaVersion ?? envelope.schemaVersion,
            fingerprint: value?.fingerprint ?? envelope.fingerprint,
            ...value,
        };
        const errors = validator(payload);
        if (errors.length) {
            throw new PackError('bad_response', `${label} payload invalid at ${path}: ${errors.join('; ')}`, { path });
        }
        return payload;
    }
}
