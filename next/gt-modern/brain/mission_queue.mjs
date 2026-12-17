// GTM mission queue: the long-horizon goal scheduler for the GT Modern brain.
//
// It replaces the v7 single "active task" slot with a queue of missions:
//
//   * exactly one mission can be `running` at any time;
//   * `startNext()` is the only scheduler. `enqueue()` never starts or preempts,
//     pause/resume/cancel only touch one mission. Call `startNext()` after
//     enqueue/cancel/resume when you want the queue to advance.
//   * a strictly higher priority queued mission preempts the running one, which
//     becomes `paused` with its cursor and per-step status untouched;
//   * equal priority is FIFO by enqueue order;
//   * a cancelled/failed/done mission can never start another step;
//   * `snapshot()` / `restore()` round-trip the whole queue as plain JSON, so a
//     restarted brain continues at the first step that is not `done` and never
//     re-executes a completed one.
//
// Every accepted transition increments the mission `generation`. A caller that
// read the state before a pause/resume/preempt/cancel/restore holds a stale
// token, so an in-flight step result from the old attempt cannot advance the
// new one. Missions are also never re-identified, so a result for a finished
// mission cannot leak into another mission.
//
// Deliberately no IO, no LLM, no dependency, no ambient clock (the clock is
// injected): the queue is a pure function of its arguments and current state,
// which is what makes checkpoints and tests meaningful. GT planning (recipes,
// DAGs, machine/power/fluid constraints) lives in gt_planner.mjs, not here.

export const SCHEMA_VERSION = 'gtm.v1';
export const QUEUE_KIND = 'mission_queue';
export const QUEUE_VERSION = 1;

export const MISSION_STATUSES = Object.freeze([
    'queued', 'running', 'paused', 'blocked', 'done', 'failed', 'cancelled',
]);
export const TERMINAL_STATUSES = Object.freeze(['done', 'failed', 'cancelled']);
export const STEP_STATUSES = Object.freeze(['pending', 'done', 'failed']);

const MAX_GOAL_LENGTH = 512;
const TERMINAL = new Set(TERMINAL_STATUSES);
const STATUS_SET = new Set(MISSION_STATUSES);
const STEP_STATUS_SET = new Set(STEP_STATUSES);

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isTerminal = (status) => TERMINAL.has(status);

// Snapshots and views must stay JSON-safe: the checkpoint is plain JSON, and a
// caller mutating a returned object must never reach into queue state.
function cloneJson(value, label) {
    if (value === undefined) return null;
    try {
        return JSON.parse(JSON.stringify(value));
    } catch {
        throw new TypeError(`${label} must be JSON serializable`);
    }
}

function defaultNow() {
    return new Date().toISOString();
}

function requireGoal(goal) {
    if (typeof goal !== 'string') throw new TypeError('mission.goal must be a string');
    const clean = goal.trim();
    if (!clean) throw new TypeError('mission.goal must not be empty');
    if (clean.length > MAX_GOAL_LENGTH) throw new TypeError(`mission.goal must be <= ${MAX_GOAL_LENGTH} chars`);
    return clean;
}

function requirePriority(priority) {
    if (typeof priority !== 'number' || !Number.isFinite(priority)) {
        throw new TypeError('mission.priority must be a finite number');
    }
    return priority;
}

function requireParentId(parentId) {
    if (parentId === null || parentId === undefined) return null;
    if (typeof parentId !== 'string' || !parentId) throw new TypeError('mission.parentId must be null or a non-empty string');
    return parentId;
}

function requireMeta(meta) {
    if (!isPlainObject(meta)) throw new TypeError('mission.meta must be an object');
    return cloneJson(meta, 'mission.meta');
}

// index/status are owned by the queue, so a step spec can never pre-mark itself
// done or point at another slot.
function normalizeSteps(steps) {
    if (steps === null) return [];
    if (!Array.isArray(steps)) throw new TypeError('mission.steps must be an array');
    return steps.map((step, index) => {
        if (!isPlainObject(step)) throw new TypeError(`mission.steps[${index}] must be an object`);
        return { ...cloneJson(step, `mission.steps[${index}]`), index, status: 'pending' };
    });
}

function messageOf(error, fallback = 'step_failed') {
    if (typeof error === 'string' && error) return error;
    if (isPlainObject(error) && typeof error.message === 'string' && error.message) return error.message;
    return fallback;
}

function parseJson(text) {
    try {
        return JSON.parse(text);
    } catch {
        throw new TypeError('snapshot string is not valid JSON');
    }
}

function parseSnapshot(input) {
    const raw = typeof input === 'string' ? parseJson(input) : input;
    if (!isPlainObject(raw)) throw new TypeError('snapshot must be an object or a JSON string');
    if (raw.schemaVersion !== SCHEMA_VERSION) throw new TypeError(`snapshot.schemaVersion must be ${SCHEMA_VERSION}`);
    if (raw.kind !== QUEUE_KIND) throw new TypeError(`snapshot.kind must be ${QUEUE_KIND}`);
    if (raw.version !== QUEUE_VERSION) throw new TypeError(`snapshot.version must be ${QUEUE_VERSION}`);
    if (!Number.isInteger(raw.nextId) || raw.nextId < 1) throw new TypeError('snapshot.nextId must be a positive integer');
    if (!Array.isArray(raw.order) || raw.order.some((id) => typeof id !== 'string' || !id)) {
        throw new TypeError('snapshot.order must be an array of mission ids');
    }
    if (new Set(raw.order).size !== raw.order.length) throw new TypeError('snapshot.order must not repeat a mission id');
    if (!Array.isArray(raw.missions)) throw new TypeError('snapshot.missions must be an array');
    return raw;
}

// A checkpoint is accepted only if it still satisfies the invariants the
// scheduler relies on; a queue restored from a broken checkpoint is worse than
// an explicit failure at startup.
function normalizeRestoredMission(raw, position) {
    const bad = (why) => {
        throw new TypeError(`snapshot.missions[${position}] ${why}`);
    };
    if (!isPlainObject(raw)) bad('must be an object');
    const mission = cloneJson(raw, `snapshot.missions[${position}]`);
    if (typeof mission.id !== 'string' || !mission.id) bad('id is required');
    if (typeof mission.goal !== 'string' || !mission.goal) bad('goal is required');
    if (!STATUS_SET.has(mission.status)) bad(`status must be one of ${MISSION_STATUSES.join(',')}`);
    if (typeof mission.priority !== 'number' || !Number.isFinite(mission.priority)) bad('priority must be a finite number');
    if (!Array.isArray(mission.steps)) bad('steps must be an array');
    if (!Number.isInteger(mission.cursor) || mission.cursor < 0 || mission.cursor > mission.steps.length) {
        bad('cursor must be an integer within 0..steps.length');
    }
    mission.steps.forEach((step, index) => {
        if (!isPlainObject(step)) bad(`steps[${index}] must be an object`);
        if (step.index !== index) bad(`steps[${index}].index must be ${index}`);
        if (!STEP_STATUS_SET.has(step.status)) bad(`steps[${index}].status is invalid`);
        if (index < mission.cursor && step.status !== 'done') bad(`steps[${index}] before cursor must be done`);
        if (index > mission.cursor && step.status !== 'pending') bad(`steps[${index}] after cursor must be pending`);
    });
    if (mission.status === 'running' && mission.cursor < mission.steps.length
        && mission.steps[mission.cursor]?.status !== 'pending') {
        bad('a running mission must point at a pending step');
    }
    if (!Array.isArray(mission.history)) bad('history must be an array');
    if (mission.parentId !== null && (typeof mission.parentId !== 'string' || !mission.parentId)) {
        bad('parentId must be null or a non-empty string');
    }
    if (typeof mission.createdAt !== 'string' || !mission.createdAt) bad('createdAt is required');
    if (typeof mission.updatedAt !== 'string' || !mission.updatedAt) bad('updatedAt is required');
    if (!isPlainObject(mission.meta)) bad('meta must be an object');
    if (typeof mission.reason !== 'string') bad('reason must be a string');
    if (!Number.isInteger(mission.generation) || mission.generation < 0) bad('generation must be a non-negative integer');
    if (mission.status === 'running' && mission.cursor >= mission.steps.length) {
        bad('a running mission must have at least one unfinished step');
    }
    if (!isTerminal(mission.status) && mission.cursor >= mission.steps.length) {
        bad('a non-terminal mission must have at least one unfinished step');
    }
    return mission;
}

export class MissionQueue {
    // `now` is injectable so tests and replay are deterministic; the default is
    // the only place that reads the wall clock.
    constructor({ now = defaultNow } = {}) {
        if (typeof now !== 'function') throw new TypeError('now must be a function returning a timestamp');
        this.now = now;
        this.missions = new Map();
        this.order = [];
        this.nextId = 1;
    }

    // --- producer ---------------------------------------------------------

    // Adds a mission as `queued`. Never starts or preempts anything: scheduling
    // decisions belong to startNext(), so `enqueue` is safe to call from a chat
    // handler without side effects on the currently running mission.
    enqueue(input = {}) {
        if (!isPlainObject(input)) throw new TypeError('enqueue expects an object');
        const { goal, priority = 0, steps = [], parentId = null, meta = {} } = input;
        const cleanGoal = requireGoal(goal);
        const cleanPriority = requirePriority(priority);
        const cleanSteps = normalizeSteps(steps);
        const cleanParentId = requireParentId(parentId);
        const cleanMeta = requireMeta(meta);
        const id = `mission_${this.nextId}`;
        const at = this.now();
        const mission = {
            id,
            goal: cleanGoal,
            status: 'queued',
            priority: cleanPriority,
            steps: cleanSteps,
            cursor: 0,
            history: [],
            parentId: cleanParentId,
            createdAt: at,
            updatedAt: at,
            meta: cleanMeta,
            reason: '',
            generation: 0,
        };
        this.nextId += 1;
        this.missions.set(id, mission);
        this.order.push(id);
        return cloneJson(mission, `mission ${id}`);
    }

    // --- scheduler --------------------------------------------------------

    // Idempotent: if a mission is running and nothing queued outranks it, it
    // keeps running and is returned unchanged. Empty-step missions are closed
    // first so they can never occupy the single running slot.
    startNext() {
        this._closeEmptyMissions();
        const running = this._running();
        const next = this._nextQueued();
        if (running) {
            if (!next || next.priority <= running.priority) return cloneJson(running, `mission ${running.id}`);
            this._pause(running, `preempted_by:${next.id}`);
        }
        if (!next) return null;
        this._start(next);
        return cloneJson(next, `mission ${next.id}`);
    }

    getActive() {
        const running = this._running();
        return running ? cloneJson(running, `mission ${running.id}`) : null;
    }

    get(id) {
        const mission = this.missions.get(id);
        return mission ? cloneJson(mission, `mission ${mission.id}`) : null;
    }

    list() {
        return this.order.map((id) => cloneJson(this.missions.get(id), `mission ${id}`));
    }

    // --- transitions ------------------------------------------------------

    // Pausing a blocked mission downgrades it to paused; pausing queued/terminal
    // missions is a no-op (cancel is the way to drop work).
    pause(id, reason = 'paused') {
        const mission = this._require(id);
        if (mission.status !== 'running' && mission.status !== 'blocked') return null;
        this._pause(mission, reason);
        return cloneJson(mission, `mission ${mission.id}`);
    }

    // Extension over the required API: the status list has `blocked`, so there
    // must be a way to reach it (e.g. waiting on power/items). It resumes like a
    // paused mission and keeps its cursor.
    block(id, reason = 'blocked') {
        const mission = this._require(id);
        if (mission.status !== 'running' && mission.status !== 'paused') return null;
        mission.status = 'blocked';
        mission.reason = String(reason ?? 'blocked');
        this._touch(mission, { type: 'block', reason: mission.reason });
        return cloneJson(mission, `mission ${mission.id}`);
    }

    // A resumed mission runs only if it outranks the current one; otherwise it
    // rejoins the queue at its original FIFO position (cursor intact).
    resume(id) {
        const mission = this._require(id);
        if (mission.status !== 'paused' && mission.status !== 'blocked') return null;
        const running = this._running();
        if (running && running.id !== mission.id) {
            if (mission.priority <= running.priority) {
                mission.status = 'queued';
                mission.reason = `requeued_behind:${running.id}`;
                this._touch(mission, { type: 'requeue', reason: mission.reason });
                return cloneJson(mission, `mission ${mission.id}`);
            }
            this._pause(running, `preempted_by:${mission.id}`);
        }
        this._start(mission);
        return cloneJson(mission, `mission ${mission.id}`);
    }

    // Cancelling is terminal for future steps: no cursor change, and later
    // completeStep/failStep calls for this id are ignored.
    cancel(id, reason = 'cancelled') {
        const mission = this._require(id);
        if (isTerminal(mission.status)) return cloneJson(mission, `mission ${mission.id}`);
        mission.status = 'cancelled';
        mission.reason = String(reason ?? 'cancelled');
        this._touch(mission, { type: 'cancel', reason: mission.reason });
        return cloneJson(mission, `mission ${mission.id}`);
    }

    // Advances the cursor by exactly one step. Rejected (null) when the mission
    // is not running, when the caller's generation token is stale, when the
    // result names a step other than the current one, or when the cursor is
    // already at the end; the cursor can therefore never exceed steps.length.
    completeStep(id, result = {}, options = {}) {
        const mission = this._require(id);
        const stepIndex = options?.stepIndex
            ?? (isPlainObject(result) ? result.stepIndex : undefined);
        if (this._staleStep(mission, options, stepIndex)) return null;
        const index = mission.cursor;
        mission.steps[index].status = 'done';
        mission.cursor = index + 1;
        this._touch(mission, { type: 'step', index, ok: true, result: cloneJson(result, 'result') });
        if (mission.cursor >= mission.steps.length) {
            mission.status = 'done';
            mission.reason = 'all_steps_done';
            this._touch(mission, { type: 'done', reason: mission.reason });
        }
        return cloneJson(mission, `mission ${mission.id}`);
    }

    // Marks the current step and the mission failed. A failure is terminal: the
    // queue does not retry on its own (the brain decides whether to re-enqueue).
    failStep(id, error = null, options = {}) {
        const mission = this._require(id);
        if (this._staleStep(mission, options, options?.stepIndex)) return null;
        const index = mission.cursor;
        const message = messageOf(error);
        mission.steps[index].status = 'failed';
        mission.status = 'failed';
        mission.reason = message;
        this._touch(mission, { type: 'step', index, ok: false, error: cloneJson(error, 'error') });
        this._touch(mission, { type: 'failed', reason: message });
        return cloneJson(mission, `mission ${mission.id}`);
    }

    // --- checkpoint -------------------------------------------------------

    snapshot() {
        return {
            schemaVersion: SCHEMA_VERSION,
            kind: QUEUE_KIND,
            version: QUEUE_VERSION,
            nextId: this.nextId,
            order: [...this.order],
            missions: this.order.map((id) => cloneJson(this.missions.get(id), `mission ${id}`)),
        };
    }

    // Replaces the whole queue. Accepts the object from snapshot() or its JSON
    // text. Validates fully before mutating, so a bad checkpoint leaves the
    // current queue untouched. Restoring bumps the generation of live missions:
    // tokens handed out before the restart must not advance steps afterwards.
    restore(input) {
        const snapshot = parseSnapshot(input);
        const missions = new Map();
        snapshot.missions.forEach((raw, position) => {
            const mission = normalizeRestoredMission(raw, position);
            if (missions.has(mission.id)) throw new TypeError(`snapshot repeats mission ${mission.id}`);
            missions.set(mission.id, mission);
        });
        if (snapshot.order.length !== missions.size) {
            throw new TypeError('snapshot.order must list every mission exactly once');
        }
        for (const id of snapshot.order) {
            if (!missions.has(id)) throw new TypeError(`snapshot.order references unknown mission ${id}`);
        }
        let running = 0;
        for (const mission of missions.values()) {
            if (mission.status === 'running') running += 1;
        }
        if (running > 1) throw new TypeError('snapshot has more than one running mission');
        let maxId = 0;
        for (const mission of missions.values()) {
            const match = /^mission_(\d+)$/.exec(mission.id);
            if (match) maxId = Math.max(maxId, Number(match[1]));
        }
        if (!Number.isInteger(snapshot.nextId) || snapshot.nextId <= maxId) {
            throw new TypeError(`snapshot.nextId must be an integer greater than the largest mission id (${maxId})`);
        }
        for (const mission of missions.values()) {
            if (!isTerminal(mission.status)) mission.generation += 1;
        }
        this.missions = missions;
        this.order = [...snapshot.order];
        this.nextId = snapshot.nextId;
        return this;
    }

    static fromSnapshot(input, options = {}) {
        return new MissionQueue(options).restore(input);
    }

    // --- internals --------------------------------------------------------

    _running() {
        for (const mission of this.missions.values()) {
            if (mission.status === 'running') return mission;
        }
        return null;
    }

    // Highest priority first; strict `>` keeps equal priorities in enqueue order.
    _nextQueued() {
        let best = null;
        for (const id of this.order) {
            const mission = this.missions.get(id);
            if (!mission || mission.status !== 'queued') continue;
            if (best === null || mission.priority > best.priority) best = mission;
        }
        return best;
    }

    _closeEmptyMissions() {
        for (const id of this.order) {
            const mission = this.missions.get(id);
            if (mission && mission.status === 'queued' && mission.steps.length === 0) {
                mission.status = 'done';
                mission.reason = 'no_steps';
                this._touch(mission, { type: 'done', reason: mission.reason });
            }
        }
    }

    _require(id) {
        const mission = this.missions.get(id);
        if (!mission) throw new Error(`unknown mission: ${String(id)}`);
        return mission;
    }

    // The single place that records state changes: bumping generation and the
    // updatedAt stamp keeps history, stale-token rejection and checkpoints in
    // sync without each transition repeating that bookkeeping.
    _touch(mission, entry) {
        mission.generation += 1;
        mission.updatedAt = this.now();
        mission.history.push({ ...entry, at: mission.updatedAt });
    }

    _start(mission) {
        mission.status = 'running';
        mission.reason = '';
        this._touch(mission, { type: 'start' });
    }

    _pause(mission, reason) {
        mission.status = 'paused';
        mission.reason = String(reason ?? 'paused');
        this._touch(mission, { type: 'pause', reason: mission.reason });
    }

    _staleStep(mission, options, stepIndex) {
        if (mission.status !== 'running') return true;
        // A caller must prove it saw the current generation. Accepting a
        // missing token would let a pre-pause actor advance a resumed mission.
        if (!Number.isInteger(options?.generation) || options.generation !== mission.generation) return true;
        if (stepIndex !== undefined && stepIndex !== mission.cursor) return true;
        if (mission.cursor >= mission.steps.length) return true;
        return false;
    }
}

export function createMissionQueue(options = {}) {
    return new MissionQueue(options);
}
