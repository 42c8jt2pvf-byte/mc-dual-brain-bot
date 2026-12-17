// Deterministic task executor: the planner proposes a short plan, the runtime
// executes each typed skill, verifies the world, and only calls the LLM again
// when the plan is exhausted or a step actually fails.
//
// Every run carries a generation token. Replacing/cancelling a task bumps the
// generation, so an in-flight step from the old task can never write into the
// new task's cursor or history.

import fs from 'node:fs';
import path from 'node:path';
import { skillByName, validateSchema, distance, pos } from './skills.mjs';

class PausedError extends Error {}

// Looking around or walking somewhere is not progress toward most goals. If a
// plan only "succeeds" on these steps while every real action fails, counting
// them as progress hides a loop forever (e.g. scan -> failed torch -> repair).
const READ_ONLY_SKILLS = new Set(['goto', 'goto_player', 'terrain', 'scan', 'build_check', 'sleep']);

function isReadOnlyStep(step) {
    if (READ_ONLY_SKILLS.has(step?.skill)) return true;
    if (step?.skill === 'chest' && step?.args?.action === 'list') return true;
    return false;
}

export class TaskRunner {
    constructor({ body, bus, planner, memory, trace, stateDir, log = console.log, onNotify = () => {}, onPluginResult = () => {}, onTaskEnd = () => {} }) {
        this.body = body;
        this.bus = bus;
        this.planner = planner;
        this.memory = memory;
        this.trace = trace || (() => {});
        this.stateDir = stateDir;
        this.log = log;
        this.onNotify = onNotify;
        this.onPluginResult = onPluginResult;
        this.onTaskEnd = onTaskEnd;
        this.task = null;
        this.generation = 0;
        this.loopGen = -1;
        this.loopRunning = false;
        this.paused = false;
        this.pauseReason = '';
        this.abort = null;
        this.abortTaskId = '';
        this.lastResult = null;
        this.stats = { steps: 0, ok: 0, failed: 0, replans: 0, plannerCalls: 0 };
    }

    get busy() {
        return Boolean(this.task && ['running', 'paused', 'blocked'].includes(this.task.status));
    }

    /** Fire-and-forget user notification; a broken notifier must not abort
     * completion/failure bookkeeping (including onTaskEnd). */
    notify(message) {
        try {
            Promise.resolve(this.onNotify?.(message)).catch(() => {});
        } catch {
            // ignored
        }
    }

    get lastStep() {
        const last = this.task?.history?.slice(-1)[0] || this.lastResult;
        if (!last) return null;
        return {
            skill: last.skill,
            args: last.args || {},
            ok: Boolean(last.ok),
            reason: String(last.reason || '').slice(0, 120),
        };
    }

    get status() {
        if (!this.task) return { status: 'idle' };
        return {
            id: this.task.id,
            goal: this.task.goal,
            owner: this.task.owner || '',
            status: this.task.status,
            cursor: this.task.cursor,
            planLength: this.task.plan.length,
            current: this.task.plan[this.task.cursor] || null,
            paused: this.paused,
            pauseReason: this.pauseReason,
            stats: this.stats,
        };
    }

    _file() {
        return path.join(this.stateDir, 'task.json');
    }

    save(task = this.task) {
        if (!task) return;
        try {
            fs.mkdirSync(this.stateDir, { recursive: true });
            const tmp = `${this._file()}.tmp`;
            fs.writeFileSync(tmp, JSON.stringify(task, null, 2), 'utf8');
            fs.renameSync(tmp, this._file());
        } catch (err) {
            this.log(`[task] save failed: ${err?.message || err}`);
        }
    }

    load() {
        try {
            if (!fs.existsSync(this._file())) return null;
            this.task = JSON.parse(fs.readFileSync(this._file(), 'utf8'));
            return this.task;
        } catch {
            return null;
        }
    }

    async start(goal, owner = 'player') {
        const clean = String(goal || '').trim();
        if (!clean) return null;
        if (this.task) await this.cancel('replaced by new goal');
        this.generation++;
        const gen = this.generation;
        this.task = {
            id: `task_${Date.now().toString(36)}`,
            goal: clean,
            owner,
            status: 'running',
            plan: [],
            cursor: 0,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            history: [],
            repairs: 0,
            plannerCalls: 0,
            planHadOk: false,
            noProgressPlans: 0,
            failStreak: 0,
            steps: 0,
            autoComplete: false,
        };
        this.paused = false;
        this.pauseReason = '';
        this.memory?.setActiveGoal?.(clean, owner);
        this.save();
        this.trace('task.start', { id: this.task.id, goal: clean, owner });
        this.log(`[task] start ${this.task.id}: ${clean.slice(0, 80)}`);
        this.run(gen).catch(err => this.log(`[task] run error: ${err?.message || err}`));
        return this.task;
    }

    async run(gen = this.generation) {
        const task = this.task;
        if (!task || this.loopGen === gen) return;
        this.loopGen = gen;
        this.loopRunning = true;
        try {
            while (this.generation === gen && this.task === task && task.status === 'running') {
                if (this.paused) {
                    await new Promise(r => setTimeout(r, 300));
                    continue;
                }
                if (this.generation !== gen || this.task !== task) break;
                if (task.cursor >= task.plan.length) {
                    if (task.autoComplete) {
                        await this.complete(task, `已完成：${task.goal}`);
                        break;
                    }
                    const mode = (task.steps || 0) === 0 ? 'new' : 'continue';
                    const expanded = await this.expand(task, mode, gen);
                    if (!expanded) break;
                    if (this.generation !== gen || this.task !== task) break;
                }
                const step = task.plan[task.cursor];
                if (!step) break;
                const result = await this.executeStep(task, step, gen);
                if (this.generation !== gen || this.task !== task) return;
                if (result.superseded) return;
                task.cursor++;
                task.steps = (task.steps || 0) + 1;
                task.updatedAt = new Date().toISOString();
                task.history.push(result);
                this.lastResult = result;
                if (task.history.length > 24) task.history = task.history.slice(-24);
                this.save(task);
                this.stats.steps++;
                if (result.ok) this.stats.ok++;
                else this.stats.failed++;
                if (result.ok) {
                    if (!isReadOnlyStep(step)) {
                        task.planHadOk = true;
                        task.failStreak = 0;
                    }
                } else {
                    task.failStreak = (task.failStreak || 0) + 1;
                }
                if ((task.failStreak || 0) >= 6) {
                    await this.fail(task, `连续 ${task.failStreak} 个步骤失败（最后一次：${String(result.reason || '未知原因').slice(0, 120)}）`);
                    break;
                }
                if (this.paused) continue;
                if (!result.ok) {
                    const repaired = await this.repair(task, result, gen);
                    if (!repaired) break;
                }
            }
        } catch (err) {
            if (err instanceof PausedError) {
                this.log(`[task] paused: ${this.pauseReason}`);
            } else if (this.generation === gen && this.task === task) {
                this.log(`[task] loop error: ${err?.message || err}`);
                await this.fail(task, `执行器异常：${err?.message || err}`).catch(() => {});
            }
        } finally {
            if (this.loopGen === gen) this.loopRunning = false;
        }
    }

    async expand(task, mode, gen) {
        if (this.generation !== gen || this.task !== task) return false;
        if (this.paused) throw new PausedError('paused before planning');
        // A long goal can legitimately need many plans. Only count a plan as
        // "no progress" when the previous plan produced zero successful steps;
        // failing after 12 productive plans was cutting off real farm/store work.
        const previousPlan = Array.isArray(task.plan) && task.plan.length > 0;
        if (previousPlan && !task.planHadOk) task.noProgressPlans = (task.noProgressPlans || 0) + 1;
        else if (previousPlan) task.noProgressPlans = 0;
        if (task.noProgressPlans >= 3) {
            const lastReason = task.history?.slice(-1)[0]?.reason || '没有成功步骤';
            await this.fail(task, `连续 3 轮计划没有成功步骤（最后一次：${String(lastReason).slice(0, 120)}）`);
            return false;
        }
        // No planner-call ceiling: a productive long task may need many plans.
        // The only stop condition is the no-progress guard above (three
        // consecutive plans with zero successful steps) or an actual failure.
        task.plannerCalls++;
        this.stats.plannerCalls++;
        const state = await this.body.getState({ fresh: true });
        if (this.generation !== gen || this.task !== task) return false;
        const last = task.history.slice(-5);
        const memoryText = this.memory?.buildPromptMemory?.(task.goal) || '';
        const out = await this.planner.next({
            mode,
            goal: task.goal,
            state,
            memory: memoryText,
            task,
            history: last,
            note: mode === 'repair'
                ? '上一轮没有给出可执行步骤。请直接给 1~3 个具体技能步骤；已经在箱子/目标旁就直接 chest deposit 或 store，不要再 goto 或 chest list。'
                : '',
        });
        if (this.generation !== gen || this.task !== task) return false;
        this.trace('task.plan', { id: task.id, mode, out, state: this.compactState(state) });
        if (out.done) {
            await this.complete(task, out.summary || '目标已完成。');
            return false;
        }
        if (out.autoComplete) task.autoComplete = true;
        const steps = Array.isArray(out.steps) ? out.steps : [];
        if (!steps.length) {
            if (mode !== 'repair') {
                task.repairs = (task.repairs || 0) + 1;
                this.log('[task] planner returned an empty plan; asking for a concrete repair plan');
                return this.expand(task, 'repair', gen);
            }
            await this.fail(task, '规划器连续返回空计划。');
            return false;
        }
        task.plan = steps.map((s, i) => ({
            ...s,
            index: task.cursor + i,
            status: 'pending',
        }));
        task.planHadOk = false;
        task.cursor = 0;
        if (mode !== 'repair') task.repairs = 0;
        this.save(task);
        return true;
    }

    async repair(task, failure, gen) {
        if (this.generation !== gen || this.task !== task) return false;
        // No fixed repair ceiling. Repeated plans with zero successful steps are
        // caught by the no-progress guard in expand().
        task.repairs++;
        this.stats.replans++;
        this.log(`[task] repair #${task.repairs}: ${failure.reason}`);
        return this.expand(task, 'repair', gen);
    }

    async executeStep(task, step, gen) {
        const started = Date.now();
        const skill = skillByName(step.skill);
        const base = { skill: step.skill, args: step.args, expect: step.expect || '', startedAt: new Date().toISOString() };
        if (!skill) {
            return { ...base, ok: false, reason: `未知技能 ${step.skill}`, ms: 0 };
        }
        const errors = validateSchema(skill.schema, step.args || {});
        if (errors.length) {
            return { ...base, ok: false, reason: `参数无效：${errors.join('; ')}`, ms: 0 };
        }
        // A successful read-only step to the same place must not be repeated; it burns
        // planner calls and makes the bot look like it is only moving/talking.
        // Check the last few steps, not only the immediately previous one: a
        // failed repair can otherwise re-run the same successful goto forever.
        const recent = task.history?.slice(-6) || [];
        const readOnlyRepeat = ['goto', 'goto_player', 'terrain', 'scan', 'sleep', 'till_sow'].includes(step.skill)
            || (step.skill === 'chest' && step.args?.action === 'list');
        const sig = (h) => `${h.skill}:${JSON.stringify(h.args || {})}`;
        const same = readOnlyRepeat && recent.find(h => h.ok && sig(h) === sig(step));
        if (same) {
            const lastPos = String(same.after?.pos || '').split(',').map(Number);
            const target = { x: Number(step.args?.x), y: Number(step.args?.y), z: Number(step.args?.z) };
            const alreadyThere = lastPos.length === 3 && lastPos.every(Number.isFinite)
                && distance({ x: lastPos[0], y: lastPos[1], z: lastPos[2] }, target) <= Number(step.args?.range || 2) + 3;
            if (step.skill !== 'goto' || alreadyThere) {
                return { ...base, ok: false, reason: `重复步骤：${step.skill}(${JSON.stringify(step.args || {})}) 已经成功执行过；请直接做实质动作（chest/collect/place/dig）`, ms: 0 };
            }
        }

        let last = null;
        for (let attempt = 0; attempt <= 2; attempt++) {
            if (this.paused) throw new PausedError('paused');
            if (this.generation !== gen || this.task !== task) return { ...base, ok: false, superseded: true, reason: 'task replaced', ms: 0 };
            try {
                const before = await this.body.getState({ fresh: true });
                if (this.generation !== gen || this.task !== task) return { ...base, ok: false, superseded: true, reason: 'task replaced', ms: 0 };
                if (typeof skill.precheck === 'function') {
                    const pre = skill.precheck(step.args || {}, before);
                    if (pre) return { ...base, ok: false, reason: `前置条件不满足：${pre}`, ms: Date.now() - started };
                }
                const controller = new AbortController();
                this.abort = controller;
                this.abortTaskId = task.id;
                let res;
                if (typeof skill.run === 'function') {
                    const out = await skill.run({ body: this.body, bus: this.bus, log: this.log }, step.args || {}, { signal: controller.signal });
                    res = typeof out === 'string' ? { text: out } : (out || { text: '' });
                } else {
                    res = await this.bus.run(skill.tool, step.args || {}, {
                        priority: 50,
                        timeoutMs: 90_000,
                        signal: controller.signal,
                    });
                }
                if (this.generation !== gen || this.task !== task) return { ...base, ok: false, superseded: true, reason: 'task replaced after tool call', ms: Date.now() - started };
                const after = await this.body.getState({ fresh: true });
                if (this.generation !== gen || this.task !== task) return { ...base, ok: false, superseded: true, reason: 'task replaced after state read', ms: Date.now() - started };
                const verdict = skill.verify(before, after, step.args || {}, res);
                const ms = Date.now() - started;
                const record = {
                    ...base, ok: Boolean(verdict.ok), reason: verdict.reason, result: String(res.text || '').slice(0, 400),
                    before: this.compactState(before), after: this.compactState(after), attempt, ms,
                };
                this.trace('task.step', record);
                if (step.skill === 'use_plugin' && step.args?.plugin_name) {
                    try { this.onPluginResult(step.args.plugin_name, Boolean(verdict.ok), verdict.reason); } catch {}
                }
                if (verdict.ok) return record;
                last = record;
                this.log(`[task] step ${step.skill} attempt ${attempt + 1} failed: ${verdict.reason}`);
            } catch (err) {
                if (this.generation !== gen || this.task !== task) return { ...base, ok: false, superseded: true, reason: 'task replaced during call', ms: Date.now() - started };
                if (this.paused || err?.name === 'AbortError' || /aborted|preempted|paused/i.test(String(err?.message || ''))) {
                    throw new PausedError(err?.message || 'paused');
                }
                last = { ...base, ok: false, reason: `工具异常：${err?.message || err}`, ms: Date.now() - started };
                this.trace('task.step', last);
                this.log(`[task] step ${step.skill} attempt ${attempt + 1} error: ${err?.message || err}`);
            }
            await new Promise(r => setTimeout(r, 400));
        }
        return last || { ...base, ok: false, reason: '未知失败', ms: Date.now() - started };
    }

    compactState(state) {
        const p = pos(state);
        return {
            pos: `${Math.round(p.x)},${Math.round(p.y)},${Math.round(p.z)}`,
            hp: state?.health, food: state?.food,
            inWater: state?.env?.inWater, oxygen: state?.env?.oxygen,
            slots: state?.freeSlots,
            hostiles: (state?.nearbyEntities || []).filter(e => e.type === 'hostile').map(e => `${e.name}@${e.dist}`).slice(0, 4),
        };
    }

    pause(reason = 'safety') {
        if (!this.task || this.task.status !== 'running') return;
        this.paused = true;
        this.pauseReason = reason;
        this.generation++;
        this.task.status = 'paused';
        this.save();
        this.trace('task.pause', { id: this.task.id, reason });
        try { this.abort?.abort(new Error(`paused: ${reason}`)); } catch {}
        this.log(`[task] paused (${reason})`);
    }

    resume(reason = 'resume') {
        if (!this.task || !['paused', 'blocked'].includes(this.task.status)) return;
        this.paused = false;
        this.pauseReason = '';
        this.generation++;
        this.loopGen = -1;
        this.task.status = 'running';
        this.save();
        this.trace('task.resume', { id: this.task.id, reason });
        this.log(`[task] resumed (${reason})`);
        this.run(this.generation).catch(err => this.log(`[task] resume error: ${err?.message || err}`));
    }

    async cancel(reason = 'cancelled') {
        const task = this.task;
        if (!task) return;
        task.status = 'cancelled';
        task.reason = reason;
        this.save(task);
        this.paused = false;
        this.generation++;
        this.task = null;
        try { this.abort?.abort(new Error(reason)); } catch {}
        this.memory?.clearActiveGoal?.(reason);
        this.trace('task.cancel', { id: task.id, reason });
        this.log(`[task] cancelled: ${reason}`);
        this.onTaskEnd?.({ status: 'cancelled', task, reason });
        await this.bus.stop(reason);
        try { fs.rmSync(this._file(), { force: true }); } catch {}
    }

    async complete(task, summary) {
        if (this.task !== task) return;
        task.status = 'done';
        task.summary = summary;
        task.updatedAt = new Date().toISOString();
        this.save(task);
        this.generation++;
        this.task = null;
        this.memory?.clearActiveGoal?.('completed');
        this.trace('task.done', { id: task.id, summary });
        this.log(`[task] done: ${summary}`);
        this.notify(summary);
        this.onTaskEnd?.({ status: 'done', task, summary });
        try { fs.rmSync(this._file(), { force: true }); } catch {}
    }

    async fail(task, reason) {
        if (this.task !== task) return;
        task.status = 'failed';
        task.reason = reason;
        task.updatedAt = new Date().toISOString();
        this.save(task);
        this.generation++;
        this.task = null;
        this.memory?.clearActiveGoal?.('failed');
        this.trace('task.fail', { id: task.id, reason });
        this.log(`[task] failed: ${reason}`);
        this.notify(`任务失败：${reason}`);
        this.onTaskEnd?.({ status: 'failed', task, reason });
        try { fs.rmSync(this._file(), { force: true }); } catch {}
    }
}
