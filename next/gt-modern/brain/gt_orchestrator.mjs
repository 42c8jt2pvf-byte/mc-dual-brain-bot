// GTM orchestrator: mission queue + deterministic planner + typed GT skills.
//
// It is deliberately not an LLM loop. The planner produces a recipe DAG, the
// mission queue owns the cursor/checkpoint, and every world step needs an
// authoritative (Pack/server) check before the mission advances. A body job
// saying "done" is not enough.

import { MissionQueue } from './mission_queue.mjs';
import { planCraft } from './gt_planner.mjs';
import { GT_SKILLS } from './gt_skills.mjs';
import { SCHEMA_VERSION, validateAcceptance, validateAction, validateMachine } from '../contract/v1/types.mjs';

export const MISSION_PRIORITY = Object.freeze({
    SAFETY: 100,
    PLAYER: 70,
    AUTONOMOUS: 30,
});

// Keep one mission from exploding into an unbounded step list. A goal that
// needs more than this must be split by the caller.
const MAX_MISSION_STEPS = 512;

const WORLD_ACTIONS = new Set([
    'mine', 'place', 'use_block', 'use_item', 'attack', 'equip', 'drop', 'pickup',
    'sleep', 'craft', 'container_click', 'container_close', 'baritone', 'goto',
    'gui_click', 'gui_key', 'gui_type',
]);

// GT skills that change the world/container must satisfy the same authoritative
// evidence bar as the equivalent raw action.
const SKILL_ACCEPT_KIND = Object.freeze({
    gt_open_machine: 'use_block',
    gt_insert: 'container_click',
    gt_extract: 'container_click',
    gt_craft: 'craft',
});

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const num = (v, fallback = 0) => (Number.isFinite(Number(v)) ? Number(v) : fallback);
const pos = (p) => (isObj(p) ? { x: num(p.x), y: num(p.y), z: num(p.z) } : null);
const samePos = (a, b) => Boolean(a && b && a.x === b.x && a.y === b.y && a.z === b.z);
const dist = (a, b) => (a && b ? Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z) : Infinity);
const fmtPos = (p) => (p ? `(${p.x},${p.y},${p.z})` : '(?)');

function containerMatches(container, target) {
    if (!container || !target) return false;
    if (samePos(container.position, target)) return true;
    const id = String(container.id || '');
    const at = id.lastIndexOf('@');
    if (at < 0) return false;
    const [x, y, z] = id.slice(at + 1).split(',').map(Number);
    return samePos({ x, y, z }, target);
}

function invCount(player, itemId) {
    let total = 0;
    for (const slot of player?.inventory?.slots || []) {
        if (slot?.empty === true || !slot?.item) continue;
        if (slot.item.id === itemId) total += Number(slot.item.count) || 0;
    }
    return total;
}

function invTotal(player) {
    let total = 0;
    for (const slot of player?.inventory?.slots || []) {
        if (slot?.empty === true || !slot?.item) continue;
        total += Number(slot.item.count) || 0;
    }
    return total;
}

function machineSlot(machine, section, index) {
    const list = Array.isArray(machine?.[section]) ? machine[section] : [];
    return list.find((s) => s?.slot === index) || null;
}

function slotCount(slot) {
    return slot && slot.empty !== true && slot.item ? Number(slot.item.count) || 0 : 0;
}

function slotItemId(slot) {
    return slot && slot.empty !== true && slot.item ? slot.item.id : null;
}

function playerInventoryCheck(prefix, beforePlayer, afterPlayer, itemId, expectedDelta) {
    if (!beforePlayer?.inventory || !afterPlayer?.inventory) return check(`${prefix}_inventory`, false, 'pack', '服务端背包前后不可读');
    const before = invCount(beforePlayer, itemId);
    const after = invCount(afterPlayer, itemId);
    return check(`${prefix}_inventory`, after - before === expectedDelta, 'pack',
        `服务端背包 ${itemId} ${before}->${after}（期望 ${expectedDelta >= 0 ? '+' : ''}${expectedDelta}）`);
}

function check(name, ok, source, detail) {
    return { name, ok: Boolean(ok), source, detail: String(detail || '').slice(0, 300) };
}


function summarizeChecks(checks) {
    const failed = checks.filter((c) => !c.ok);
    return {
        ok: failed.length === 0,
        reason: failed.length ? failed.map((c) => `${c.name}: ${c.detail}`).join('；') : '全部证据通过',
        checks,
    };
}

function jobDone(job) {
    return job?.status === 'done';
}

function jobReason(job) {
    return job?.error?.message || job?.error?.code || job?.status || '没有 job';
}

function actionId(kind) {
    return `act_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}_${kind}`;
}

function actionIdFor(mission, step) {
    const raw = `${mission.id}:${mission.cursor}:${step.action}:${JSON.stringify(step.args || {})}`;
    let hash = 5381;
    for (let i = 0; i < raw.length; i++) hash = ((hash * 33) ^ raw.charCodeAt(i)) >>> 0;
    const safe = `${mission.id}_${mission.cursor}_${step.action}_${hash.toString(36)}`.replace(/[^a-zA-Z0-9_-]/g, '_');
    return `act_${safe}`.slice(0, 80);
}

// Job id for actions submitted by a typed skill. It is derived only from the
// mission/step identity and the per-run sequence, so a pause/resume retry
// produces the same ids and the body's idempotency table answers with the
// original job instead of executing the click a second time. Generation is
// deliberately excluded: resume bumps it, and the point is to match the
// already-executed prefix.
function stepJobId(mission, step, kind, seq) {
    const raw = `${mission.id}:${mission.cursor}:${step.skill || step.action}:${kind}:${seq}`;
    let hash = 5381;
    for (let i = 0; i < raw.length; i++) hash = ((hash * 33) ^ raw.charCodeAt(i)) >>> 0;
    const safe = `${mission.id}_${mission.cursor}_${kind}_${seq}_${hash.toString(36)}`.replace(/[^a-zA-Z0-9_-]/g, '_');
    return `job_${safe}`.slice(0, 80);
}

export class GTOrchestrator {
    constructor({
        body, pack, queue = null, skills = GT_SKILLS, planner = planCraft,
        trace = () => {}, now = () => new Date().toISOString(), maxSteps = 200,
    }) {
        if (!body) throw new TypeError('GTOrchestrator requires body');
        this.body = body;
        this.pack = pack || null;
        this.queue = queue || new MissionQueue({ now });
        this.skills = skills;
        this.planner = planner;
        this.trace = trace;
        this.now = now;
        this.maxSteps = maxSteps;
        this.stats = { missions: 0, steps: 0, ok: 0, failed: 0, planned: 0 };
        this.stepBusy = false;
    }

    get status() {
        const active = this.queue.getActive();
        return {
            active: active ? { id: active.id, goal: active.goal, cursor: active.cursor, steps: active.steps.length } : null,
            queued: this.queue.list().filter((m) => m.status === 'queued').length,
            stats: { ...this.stats },
        };
    }

    /** Plan a goal into typed mission steps. Returns a queued mission or an error. */
    enqueueGoal(goal, {
        priority = MISSION_PRIORITY.PLAYER, count = 1, recipes = [], inventory = {},
        machines = [], machinePositions = {}, steps = null, meta = {}, parentId = null, options = {},
    } = {}) {
        let missionSteps = steps;
        let plan = null;
        if (!missionSteps) {
            plan = this.planner({
                goal, count, recipes, inventory, machines, options,
            });
            this.stats.planned++;
            if (!plan?.ok) {
                return { ok: false, code: 'plan_failed', plan, reason: plan?.reason || '规划失败' };
            }
            missionSteps = this.stepsFromPlan(plan, machinePositions);
        }
        if (Array.isArray(missionSteps)) {
            const oversized = missionSteps.find((step) => step?.oversized === true);
            if (oversized) {
                return { ok: false, code: 'plan_failed', reason: oversized.expect, plan };
            }
            if (missionSteps.length > MAX_MISSION_STEPS) {
                return {
                    ok: false,
                    code: 'plan_failed',
                    reason: `任务步骤 ${missionSteps.length} 超过 M1 单任务上限 ${MAX_MISSION_STEPS}，请拆小目标`,
                    plan,
                };
            }
        }
        const mission = this.queue.enqueue({
            goal, priority, steps: missionSteps, parentId,
            meta: { ...meta, plan: plan ? { reason: plan.reason, cost: plan.cost } : null, machinePositions },
        });
        this.stats.missions++;
        this.trace('mission.enqueue', { id: mission.id, goal, priority, steps: missionSteps.length });
        return { ok: true, mission, plan };
    }

    /** Convert planner steps into executable mission steps. Gather needs a real target. */
    stepsFromPlan(plan, machinePositions = {}) {
        return (plan.steps || []).flatMap((s) => {
            if (s.kind === 'craft') {
                const count = Math.max(1, Number(s.count) || 1);
                const known = machinePositions?.[s.machine];
                const at = Array.isArray(known) ? known[0] : known;
                const position = at ? pos(at) : null;
                const needsMachine = s.machine && !/^minecraft:(crafting_table|furnace)$/.test(s.machine);
                const make = (n, index, total = 1) => {
                    const args = { recipeId: s.recipeId, count: n };
                    if (position) args.position = { ...position };
                    const expect = needsMachine && !position
                        ? `按 ${s.recipeId} 合成 ×${n}（缺少机器 ${s.machine} 的坐标）`
                        : (total > 1 ? `按 ${s.recipeId} 合成 ×${n}（第 ${index}/${total} 次）` : `按 ${s.recipeId} 合成 ×${n}`);
                    return { skill: 'gt_craft', args, expect, planStep: s };
                };
                // M1 drives one GT operation per step. Keep vanilla crafting as
                // one batch, but split a machine batch into count=1 steps so the
                // mission really performs every craft the planner priced.
                if (needsMachine && position && count > 1) {
                    if (count > MAX_MISSION_STEPS) {
                        return [{
                            action: 'unresolved_step',
                            args: { planStep: s },
                            expect: `机器批量 ${count} 超过 M1 单任务上限 ${MAX_MISSION_STEPS}`,
                            oversized: true,
                        }];
                    }
                    return Array.from({ length: count }, (_, i) => make(1, i + 1, count));
                }
                // A single body craft action is capped at 64 by the contract;
                // split larger vanilla batches instead of planning a step that
                // is guaranteed to fail precheck.
                if (!needsMachine && count > 64) {
                    if (count > 64 * MAX_MISSION_STEPS) {
                        return [{
                            action: 'unresolved_step',
                            args: { planStep: s },
                            expect: `原版批量 ${count} 超过 M1 单任务上限 ${64 * MAX_MISSION_STEPS}`,
                            oversized: true,
                        }];
                    }
                    const chunks = [];
                    const total = Math.ceil(count / 64);
                    let left = count;
                    let index = 1;
                    while (left > 0) {
                        const n = Math.min(64, left);
                        chunks.push(make(n, index, total));
                        left -= n;
                        index += 1;
                    }
                    return chunks;
                }
                return [make(count, 1)];
            }
            if (s.kind === 'gather') {
                const args = { item: s.item, count: Number(s.count) || 1 };
                if (s.position) return [{ action: 'mine', args: { position: pos(s.position) }, expect: `挖取 ${s.item}`, planStep: s }];
                if (s.block) return [{ action: 'baritone', args: { command: 'mine', block: s.block, count: args.count }, expect: `Baritone 采集 ${s.block}`, planStep: s }];
                return [{ action: 'unresolved_gather', args, expect: `需要目标坐标/方块才能采集 ${s.item}`, planStep: s }];
            }
            return [{ action: 'unresolved_step', args: { planStep: s }, expect: '未知计划步骤' }];
        });
    }

    /** Execute one mission step. Returns a structured result; never throws for expected failures. */
    async runOnce({ signal } = {}) {
        if (this.stepBusy) return { ok: false, code: 'busy', reason: '上一个步骤还在执行，拒绝并发重放' };
        this.stepBusy = true;
        try {
            this.queue.startNext();
            const mission = this.queue.getActive();
            if (!mission) return { ok: false, code: 'idle', reason: '没有运行中的任务' };
            const step = mission.steps[mission.cursor];
            if (!step) {
                return { ok: false, code: 'empty_step', reason: `任务 ${mission.id} 的 cursor ${mission.cursor} 没有步骤` };
            }
            this.stats.steps++;
            let outcome;
            try {
                outcome = step.skill ? await this.runSkill(mission, step, { signal }) : await this.runAction(mission, step, { signal });
            } catch (err) {
                outcome = { ok: false, code: 'exception', reason: `执行异常：${err?.message || err}`, checks: [] };
            }
            this.trace('mission.step', { id: mission.id, cursor: mission.cursor, step, outcome });
            const advanced = outcome.ok
                ? this.queue.completeStep(mission.id, outcome, { generation: mission.generation, stepIndex: mission.cursor })
                : this.queue.failStep(mission.id, { code: outcome.code || 'step_failed', message: outcome.reason || '步骤失败' }, { generation: mission.generation, stepIndex: mission.cursor });
            if (!advanced) {
                return {
                    ...outcome,
                    ok: false,
                    code: 'stale_generation',
                    reason: `任务 ${mission.id} 在步骤执行期间被暂停/取消/抢占，结果不得计为完成`,
                };
            }
            if (outcome.ok) this.stats.ok++;
            else this.stats.failed++;
            return outcome;
        } finally {
            this.stepBusy = false;
        }
    }

    /** Run until the queue is idle or maxSteps is reached. */
    async runUntilIdle({ maxSteps = this.maxSteps, signal } = {}) {
        const results = [];
        for (let i = 0; i < maxSteps; i++) {
            if (signal?.aborted) break;
            const active = this.queue.getActive();
            if (!active && this.queue.list().every((m) => m.status !== 'queued')) break;
            const result = await this.runOnce({ signal });
            results.push(result);
            if (result.code === 'idle') break;
            if (!result.ok && (result.code === 'exception' || result.code === 'pack_unavailable')) break;
        }
        return results;
    }

    async runSkill(mission, step, { signal } = {}) {
        const skill = this.skills[step.skill];
        if (!skill) return { ok: false, code: 'unknown_skill', reason: `没有技能 ${step.skill}`, checks: [] };
        const args = isObj(step.args) ? step.args : {};
        const before = await this.safeState();
        const pre = skill.precheck?.(before, args);
        if (pre) return { ok: false, code: 'precheck', reason: String(pre), checks: [check('precheck', false, 'body', pre)] };

        // gt_craft's body inventory is a claim; the server-side player inventory
        // is the authority for both crafting-table and machine crafts. Capture
        // it before the skill runs so verify can compare both sides.
        const packPlayerBefore = step.skill === 'gt_craft' ? await this.safePackPlayer(before) : null;
        const ctx = this.context(mission, step);
        let result;
        try {
            result = await skill.run(ctx, args, { signal });
        } catch (err) {
            return { ok: false, code: 'skill_exception', reason: `技能 ${step.skill} 异常：${err?.message || err}`, checks: [] };
        }
        const after = await this.safeState();
        let verify = { ok: true, checks: [], reason: '' };
        try {
            verify = skill.verify?.(before, after, args, result) || verify;
        } catch (err) {
            verify = { ok: false, checks: [check('verify_exception', false, 'body', String(err?.message || err))], reason: '验收异常' };
        }
        const checks = [...(verify.checks || [])];
        if (step.skill === 'gt_craft' && result?.recipe) {
            const packPlayerAfter = await this.safePackPlayer(after);
            checks.push(...this.craftPackChecks(packPlayerBefore, packPlayerAfter, result.recipe, Number(args.count) || 0));
        }
        if (step.args?.position) checks.push(...await this.machineChecks(step, result, after));
        const summary = summarizeChecks(checks);
        const ok = Boolean(result?.ok) && verify.ok !== false && summary.ok;
        // On failure, never echo the skill's success sentence ("已按 ... 合成")
        // as the mission reason. Prefer the failed check details.
        const reason = ok
            ? (result?.reason || verify.reason || summary.reason)
            : (result?.ok === false
                ? (result.reason || verify.reason || summary.reason)
                : (!summary.ok ? summary.reason : (verify.reason || summary.reason)));
        const acceptance = { kind: SKILL_ACCEPT_KIND[step.skill] || step.skill, checks };
        const acceptanceErrors = validateAcceptance(acceptance);
        if (ok && acceptanceErrors.length) {
            return { ok: false, code: 'acceptance', reason: `验收证据不足：${acceptanceErrors[0]}`, checks, result, acceptanceErrors };
        }
        return { ok, code: ok ? 'ok' : 'verify_failed', reason, checks, result, job: result?.job || null, acceptanceErrors };
    }

    async runAction(mission, step, { signal } = {}) {
        const kind = step.action;
        if (!kind || kind.startsWith('unresolved_')) {
            return { ok: false, code: 'unresolved_step', reason: step.expect || '计划步骤没有可执行目标', checks: [] };
        }
        // These need Pack endpoints that M1 does not have (entity health, equipment,
        // item effects, GUI/config readback). Refuse before dispatching a physical
        // action instead of executing and then failing acceptance.
        if (['attack', 'use_item', 'equip', 'gui_click', 'gui_key', 'gui_type', 'goto_player'].includes(kind)) {
            return { ok: false, code: 'unsupported_m1', reason: `${kind} 在 M1 没有 Pack 权威回读，拒绝派发`, checks: [] };
        }
        const args = isObj(step.args) ? step.args : {};
        const action = { schemaVersion: SCHEMA_VERSION, id: actionIdFor(mission, step), kind, args, timeoutMs: step.timeoutMs || 60000, expect: step.expect };
        const errors = validateAction(action);
        if (errors.length) return { ok: false, code: 'invalid_action', reason: `动作不符合契约：${errors[0]}`, checks: [] };

        const before = await this.safeState();
        const packBefore = await this.capturePack(before, kind, args);
        let res;
        try {
            res = await this.body.act(action);
        } catch (err) {
            return { ok: false, code: 'body_error', reason: `body 调用失败：${err?.message || err}`, checks: [] };
        }
        if (!res || res.ok !== true) {
            return { ok: false, code: res?.error?.code || 'rejected', reason: res?.error?.message || '动作被拒绝', checks: [] };
        }
        const job = await this.waitJob(action.id, step.timeoutMs || 60000, { signal });
        const after = await this.safeState();
        const bodyChecks = await this.bodyChecks(kind, args, before, after, job);
        const packChecks = WORLD_ACTIONS.has(kind) ? await this.actionPackChecks(kind, args, packBefore, before, after) : [];
        const checks = [...bodyChecks, ...packChecks];
        const summary = summarizeChecks(checks);
        const ok = jobDone(job) && summary.ok;
        const acceptance = { kind, checks };
        const acceptanceErrors = validateAcceptance(acceptance);
        if (ok && acceptanceErrors.length) {
            return { ok: false, code: 'acceptance', reason: `验收证据不足：${acceptanceErrors[0]}`, checks, job, acceptanceErrors };
        }
        return {
            ok, code: ok ? 'ok' : (jobDone(job) ? 'verify_failed' : 'job_failed'),
            reason: ok ? (step.expect || '动作完成') : `动作未完成：${jobReason(job)}`, checks, job, acceptanceErrors,
        };
    }

    context(mission = null, step = null) {
        let seq = 0;
        return {
            state: () => this.safeState(),
            body: this.body,
            pack: this.pack,
            sleep: (ms) => new Promise((r) => setTimeout(r, Math.max(0, Number(ms) || 0))),
            mission: mission ? { id: mission.id, cursor: mission.cursor, generation: mission.generation } : null,
            // Stable for one (mission, cursor, step) and reset on every run.
            // A resumed step therefore reuses the already-issued ids first and
            // only gets fresh ids for actions it never submitted.
            nextJobId: (kind = 'act') => {
                if (!mission || !step) {
                    seq += 1;
                    return `job_adhoc_${Date.now().toString(36)}_${seq}`;
                }
                seq += 1;
                return stepJobId(mission, step, kind, seq);
            },
        };
    }

    async safeState() {
        try {
            return await this.body.state();
        } catch {
            return null;
        }
    }

    async waitJob(id, timeoutMs, { signal } = {}) {
        if (!id) return null;
        if (typeof this.body.job !== 'function') return { id, status: 'unknown' };
        const limit = Math.max(1, Number(timeoutMs) || 60000);
        const start = Date.now();
        let last = null;
        while (Date.now() - start <= limit) {
            if (signal?.aborted) return last || { id, status: 'unknown' };
            try {
                last = await this.body.job(id);
            } catch {
                await new Promise((r) => setTimeout(r, 200));
                continue;
            }
            if (['done', 'failed', 'cancelled', 'unknown'].includes(last?.status)) return last;
            await new Promise((r) => setTimeout(r, 250));
        }
        return last || { id, status: 'unknown' };
    }

    async capturePack(state, kind, args) {
        if (!this.pack) return null;
        const name = state?.body?.username;
        const position = pos(args?.position);
        const dimension = state?.body?.dimension;
        const out = { playerBefore: null, blockBefore: null, machineBefore: null, worldBefore: null };
        try {
            if (name) out.playerBefore = await this.packPlayer(name);
        } catch {}
        try {
            if (position && typeof this.pack.block === 'function' && ['mine', 'place', 'use_block'].includes(kind)) {
                out.blockBefore = await this.packBlock(dimension, position);
            }
        } catch {}
        try {
            if (position && typeof this.pack.machine === 'function') {
                out.machineBefore = await this.packMachine(dimension, position);
            }
        } catch {}
        try {
            if (kind === 'sleep' && typeof this.pack.world === 'function') {
                out.worldBefore = await this.pack.world(dimension);
            }
        } catch {}
        return out;
    }

    async packPlayer(name) {
        const fn = this.pack?.players || this.pack?.player;
        if (typeof fn !== 'function') throw new Error('pack has no players()');
        return fn.call(this.pack, name);
    }

    async safePackPlayer(state) {
        const name = state?.body?.username;
        if (!this.pack || !name) return null;
        const fn = this.pack.players || this.pack.player;
        if (typeof fn !== 'function') return null;
        try {
            return await this.packPlayer(name);
        } catch {
            return null;
        }
    }

    /** Pack-authoritative inventory deltas for a craft (table or machine). */
    craftPackChecks(beforePlayer, afterPlayer, recipe, count) {
        const checks = [];
        if (!beforePlayer?.inventory || !afterPlayer?.inventory) {
            checks.push(check('craft_pack_inventory', false, 'pack', '服务端背包前后不可读，无法核对工作台合成'));
            return checks;
        }
        checks.push(check('craft_pack_inventory', true, 'pack', '服务端背包前后可读'));
        for (const out of recipe.outputs || []) {
            if ((out.chance ?? 1) < 1) continue;
            const expected = (Number(out.count) || 0) * count;
            checks.push(playerInventoryCheck(`craft_pack_out_${out.item}`, beforePlayer, afterPlayer, out.item, expected));
        }
        for (const input of recipe.inputs || []) {
            if (input.catalyst === true) continue;
            const expected = -(Number(input.count) || 0) * count;
            checks.push(playerInventoryCheck(`craft_pack_in_${input.item}`, beforePlayer, afterPlayer, input.item, expected));
        }
        return checks;
    }

    async packBlock(dimension, position) {
        if (typeof this.pack?.block !== 'function') throw new Error('pack has no block()');
        return this.pack.block({ ...position, dimension });
    }

    async packMachine(dimension, position) {
        if (typeof this.pack?.machine !== 'function') throw new Error('pack has no machine()');
        return this.pack.machine({ ...position, dimension });
    }

    async bodyChecks(kind, args, before, after, job) {
        const checks = [check('job_done', jobDone(job), 'body', `job ${job?.id || '?'} 状态 ${job?.status || '?'}`)];
        if (job?.evidence?.checks?.length) {
            for (const c of job.evidence.checks) {
                checks.push(check(`body:${c.name || 'check'}`, c.ok === true, 'body', c.detail || ''));
            }
        }
        if (kind === 'chat') checks.push(check('chat_sent', jobDone(job), 'body', '公屏消息已发送'));
        if (kind === 'use_block') {
            const opened = (job?.evidence?.checks || []).some((c) => c?.ok === true && /menu|container/i.test(String(c?.name || '')));
            const target = pos(args?.position);
            const container = after?.container;
            const stateMatch = Boolean(container?.session) && containerMatches(container, target);
            checks.push(check('container_opened', jobDone(job) && opened, 'body',
                opened ? 'body 报告菜单/容器已打开' : 'body 没有菜单/容器打开证据'));
            checks.push(check('container_state', stateMatch, 'body',
                stateMatch ? `after.container 对应 ${fmtPos(target)} session=${container.session}` : 'after.container 与目标坐标/session 不一致'));
        }
        if (kind === 'container_close') {
            const closed = (job?.evidence?.checks || []).some((c) => c?.ok === true && /close|closed|menu/i.test(String(c?.name || '')));
            checks.push(check('container_closed', jobDone(job) && closed, 'body',
                closed ? 'body 报告菜单已关闭' : 'body 没有菜单关闭证据'));
            checks.push(check('container_closed_state', Boolean(before?.container) && after?.container === null, 'body',
                before?.container && after?.container === null ? 'after.container 已清空' : 'before/after 容器状态不支持“关闭”'));
        }
        return checks;
    }

    async actionPackChecks(kind, args, packBefore, before, after) {
        if (!this.pack) return [check('pack_available', false, 'pack', '没有 Pack，无法做权威验收')];
        const checks = [];
        const name = after?.body?.username || before?.body?.username;
        const position = pos(args?.position);
        const dimension = after?.body?.dimension || before?.body?.dimension;
        const beforePlayer = packBefore?.playerBefore || null;
        checks.push(check('pack_player_before', Boolean(beforePlayer?.inventory), 'pack',
            beforePlayer?.inventory ? '服务端动作前背包可读' : '服务端动作前背包不可读'));

        let playerAfter = null;
        if (name && (typeof this.pack.players === 'function' || typeof this.pack.player === 'function')) {
            try {
                playerAfter = await this.packPlayer(name);
                checks.push(check('pack_player', Boolean(playerAfter), 'pack', `服务端玩家 ${name}`));
                checks.push(check('pack_inventory', Boolean(playerAfter?.inventory), 'pack',
                    playerAfter?.inventory ? '服务端背包可读' : '服务端背包不可读'));
            } catch (err) {
                checks.push(check('pack_player', false, 'pack', String(err?.message || err)));
            }
        } else {
            checks.push(check('pack_player', false, 'pack', '没有服务端权威玩家'));
        }

        const blockBefore = packBefore?.blockBefore || null;
        if (position && ['mine', 'place', 'use_block'].includes(kind) && typeof this.pack.block === 'function') {
            try {
                const blockAfter = await this.packBlock(dimension, position);
                checks.push(check('pack_block_before', Boolean(blockBefore?.id), 'pack', `服务端动作前方块 ${blockBefore?.id || '不可读'}`));
                if (kind === 'mine') {
                    checks.push(check('pack_block_before_solid', Boolean(blockBefore?.id) && blockBefore.id !== 'minecraft:air', 'pack', `服务端动作前方块 ${blockBefore?.id || '不可读'}`));
                    checks.push(check('pack_block_air', blockAfter?.id === 'minecraft:air', 'pack', `服务端方块 ${blockAfter?.id}`));
                }
                if (kind === 'place') {
                    checks.push(check('pack_block_before_air', blockBefore?.id === 'minecraft:air', 'pack', `服务端动作前方块 ${blockBefore?.id || '不可读'}`));
                    checks.push(check('pack_block_present', blockAfter?.id && blockAfter.id !== 'minecraft:air', 'pack', `服务端方块 ${blockAfter?.id}`));
                    checks.push(playerInventoryCheck('place', beforePlayer, playerAfter, args?.item, -1));
                }
                if (kind === 'use_block') {
                    checks.push(check('pack_block_present', blockAfter?.id && blockAfter.id !== 'minecraft:air', 'pack', `服务端方块 ${blockAfter?.id}`));
                }
            } catch (err) {
                checks.push(check('pack_block', false, 'pack', String(err?.message || err)));
            }
        }

        if (kind === 'craft') {
            if (!playerAfter?.inventory) {
                checks.push(check('craft_inventory', false, 'pack', '服务端背包不可读，无法核对合成产物'));
            } else if (typeof this.pack.recipe === 'function') {
                try {
                    const recipe = await this.pack.recipe(args?.recipeId);
                    if (!recipe?.id) {
                        checks.push(check('craft_recipe', false, 'pack', `Pack 没有配方 ${args?.recipeId}`));
                    } else {
                        const count = Number(args?.count) || 1;
                        for (const out of recipe.outputs || []) {
                            if ((out.chance ?? 1) < 1) continue;
                            checks.push(playerInventoryCheck(`craft_out_${out.item}`, beforePlayer, playerAfter, out.item, (Number(out.count) || 0) * count));
                        }
                        for (const input of recipe.inputs || []) {
                            if (input.catalyst === true) continue;
                            checks.push(playerInventoryCheck(`craft_in_${input.item}`, beforePlayer, playerAfter, input.item, -(Number(input.count) || 0) * count));
                        }
                    }
                } catch (err) {
                    checks.push(check('craft_recipe', false, 'pack', String(err?.message || err)));
                }
            } else {
                checks.push(check('craft_recipe', false, 'pack', 'Pack 没有 recipe()，无法核对材料/产物'));
            }
        }

        if (kind === 'container_click') {
            if (position && typeof this.pack.machine === 'function') {
                try {
                    const machineBefore = packBefore?.machineBefore || null;
                    const machineAfter = await this.packMachine(dimension, position);
                    const section = ['inputs', 'outputs'].find((s) => machineSlot(machineAfter, s, args?.slot) || machineSlot(machineBefore, s, args?.slot));
                    const beforeSlot = section ? machineSlot(machineBefore, section, args?.slot) : null;
                    const afterSlot = section ? machineSlot(machineAfter, section, args?.slot) : null;
                    checks.push(check('pack_machine_slot', Boolean(section) && slotCount(beforeSlot) !== slotCount(afterSlot), 'pack',
                        section ? `服务端机器 ${section}[${args?.slot}] ${slotCount(beforeSlot)}->${slotCount(afterSlot)}` : '服务端机器没有该槽位'));
                } catch (err) {
                    checks.push(check('pack_machine_slot', false, 'pack', String(err?.message || err)));
                }
            } else {
                checks.push(check('pack_container', false, 'pack', 'M1 Pack 没有箱子内容接口，非机器容器点击不能做权威验收'));
            }
        }

        if (kind === 'goto') {
            const target = pos(args?.position);
            const p = playerAfter || beforePlayer;
            const d = dist(pos(p?.position), target);
            checks.push(check('pack_position', d <= (Number(args?.range) || 4), 'pack', `服务端位置距目标 ${d.toFixed(1)} 格`));
        }

        if (kind === 'sleep') {
            if (typeof this.pack.world === 'function') {
                try {
                    const w0 = packBefore?.worldBefore || null;
                    const w1 = await this.pack.world(dimension);
                    const t0 = Number(w0?.timeOfDay);
                    const t1 = Number(w1?.timeOfDay);
                    const thunder = String(w0?.weather || '').toLowerCase() === 'thunder';
                    const night = (Number.isFinite(t0) && t0 >= 12000) || thunder;
                    const morning = Number.isFinite(t1) && ((t1 % 24000) + 24000) % 24000 < 1000;
                    checks.push(check('pack_world_before', Boolean(w0), 'pack', `服务端睡前时间 ${w0?.timeOfDay ?? '不可读'}`));
                    // timeOfDay increments every tick; a change alone is not proof
                    // of sleeping. Require night -> morning.
                    checks.push(check('pack_sleep_time', night && morning, 'pack',
                        `服务端时间 ${w0?.timeOfDay ?? '?'}->${w1?.timeOfDay ?? '?'}（需要夜间到早晨）`));
                } catch (err) {
                    checks.push(check('pack_world', false, 'pack', String(err?.message || err)));
                }
            } else {
                checks.push(check('pack_world', false, 'pack', 'Pack 没有 world()，无法验收睡觉'));
            }
        }

        if (kind === 'baritone') {
            const p0 = pos(beforePlayer?.position);
            const p1 = pos(playerAfter?.position);
            const stop = args?.command === 'stop' || args?.command === 'cancel';
            if (args?.command === 'mine') {
                checks.push(check('pack_baritone_mine', invTotal(playerAfter) > invTotal(beforePlayer), 'pack',
                    `服务端背包总数 ${invTotal(beforePlayer)}->${invTotal(playerAfter)}（采集应有增量）`));
            } else if (args?.command === 'build') {
                checks.push(check('pack_baritone_build', invTotal(playerAfter) < invTotal(beforePlayer), 'pack',
                    `服务端背包总数 ${invTotal(beforePlayer)}->${invTotal(playerAfter)}（建造应有消耗）`));
            } else {
                checks.push(check('pack_position', stop ? Boolean(p1) : Boolean(p0 && p1 && dist(p0, p1) > 0.5), 'pack',
                    stop ? 'Baritone 停止，位置可读' : `服务端位置移动 ${dist(p0, p1).toFixed(1)} 格`));
            }
        }

        if (kind === 'drop') {
            checks.push(playerInventoryCheck('drop', beforePlayer, playerAfter, args?.item, -(Number(args?.count) || 1)));
        }

        if (kind === 'pickup') {
            checks.push(check('pack_pickup', Boolean(playerAfter?.inventory) && invTotal(playerAfter) > invTotal(beforePlayer), 'pack',
                `服务端背包总数 ${invTotal(beforePlayer)}->${invTotal(playerAfter)}`));
        }

        if (kind === 'attack') {
            checks.push(check('pack_entity', false, 'pack', 'M1 Pack 没有实体血量接口，attack 不能做权威验收'));
        }
        if (kind === 'use_item') {
            checks.push(check('pack_item_effect', false, 'pack', 'M1 Pack 没有物品效果接口，use_item 不能做权威验收'));
        }
        if (kind === 'equip') {
            checks.push(check('pack_equipment', false, 'pack', 'M1 Pack 没有装备槽接口，equip 不能做权威验收'));
        }
        if (kind === 'gui_click' || kind === 'gui_key' || kind === 'gui_type') {
            checks.push(check('pack_gui_state', false, 'pack', 'M1 Pack 没有 GUI/机器配置回读，GUI 操作不能做权威验收'));
        }

        return checks;
    }

    async machineChecks(step, result, state) {
        const position = pos(step.args?.position);
        const dimension = state?.body?.dimension;
        if (!position || !this.pack || typeof this.pack.machine !== 'function') {
            return [check('pack_machine', false, 'pack', '没有 Pack 机器状态，不能验收机器步骤')];
        }
        try {
            const machine = await this.packMachine(dimension, position);
            if (!machine) return [check('pack_machine', false, 'pack', 'Pack 没有这台机器（区块未加载或坐标错）')];
            const shapeErrors = validateMachine(machine);
            if (shapeErrors.length) return [check('pack_machine', false, 'pack', `机器数据不合格：${shapeErrors[0]}`)];
            const checks = [check('pack_machine', true, 'pack', `机器 ${machine.id} tier=${machine.tier}`)];
            // Do not re-check progress here: a real GT machine may reset progress to 0
            // immediately after completing. The gt_wait skill's own verify is the
            // evidence that the polled transition happened.
            if (step.skill === 'gt_extract') checks.push(check('machine_output', Array.isArray(machine.outputs) && machine.outputs.length > 0, 'pack', '输出槽可读'));
            if (step.skill === 'gt_insert') checks.push(check('machine_input', Array.isArray(machine.inputs) && machine.inputs.length > 0, 'pack', '输入槽可读'));
            if (result?.proofAfter?.source === 'pack' && result?.proofAfter?.machine) {
                checks.push(check('skill_proof', true, 'pack', '技能自带 Pack proof'));
            }
            return checks;
        } catch (err) {
            return [check('pack_machine', false, 'pack', String(err?.message || err))];
        }
    }
}

export function createOrchestrator(options = {}) {
    return new GTOrchestrator(options);
}
