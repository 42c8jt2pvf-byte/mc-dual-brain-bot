// Priority scheduler for the persistent background plan.
//
// Player commands always preempt: Dialogue/HTTP call scheduler.playerGoal(),
// which starts a task owned by "player:...". When that task ends, the scheduler
// picks the highest-priority due background job and continues the base plan.
//
// This is intentionally a deterministic ONI-style table, not another LLM loop:
// every job has priority, interval, enabled flag and world conditions.

import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_JOBS = [
    {
        id: 'eat_when_hungry', priority: 9, intervalSec: 120, enabled: true,
        goal: '吃点东西，补充饥饿；没有食物就先去箱子找',
        condition: { foodBelow: 15 },
    },
    {
        id: 'harvest_wheat', priority: 7, intervalSec: 300, enabled: true,
        goal: '收获成熟小麦并补种，把多余小麦存进箱子',
        condition: { day: true, hostilesClear: true },
    },
    {
        id: 'store_junk', priority: 6, intervalSec: 240, enabled: true,
        goal: '把背包里多余的杂物分类存进附近箱子，保留工具和食物',
        condition: { freeSlotsBelow: 12 },
    },
    {
        id: 'torch_base', priority: 5, intervalSec: 600, enabled: true,
        goal: '在基地周围插火把，保证夜里不刷怪',
        condition: { night: true, hostilesClear: true },
    },
    {
        id: 'mine_stone', priority: 4, intervalSec: 600, enabled: true,
        goal: '挖 16 个圆石补充建材，挖完把掉落物捡起来',
        condition: { day: true, hostilesClear: true },
    },
    {
        id: 'scout_base', priority: 1, intervalSec: 300, enabled: true,
        goal: '在基地附近看看地形，确认农田、箱子和道路位置',
        condition: {},
    },
];

function mergeJobs(saved = []) {
    const byId = new Map(saved.map(j => [j.id, j]));
    const jobs = DEFAULT_JOBS.map(d => ({ ...d, ...(byId.get(d.id) || {}) }));
    for (const j of saved) if (!jobs.some(x => x.id === j.id)) jobs.push(j);
    return jobs;
}

export class PriorityScheduler {
    constructor({ runner, body, trace = () => {}, log = console.log, stateDir, maxTaskMs = 15 * 60_000 }) {
        this.runner = runner;
        this.body = body;
        this.trace = trace;
        this.log = log;
        this.maxTaskMs = Math.max(60_000, Number(maxTaskMs) || 15 * 60_000);
        this.file = path.join(stateDir, 'schedule.json');
        this.jobs = mergeJobs(this.load());
        this.activeJobId = null;
        this.playerActive = false;
        this.playerGoalText = '';
        this.lastPlayerGoal = '';
        this.pausedByPlayer = false;
        this.starting = false;
        this.timer = null;
        this.save();
    }

    load() {
        try {
            const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
            return Array.isArray(data.jobs) ? data.jobs : [];
        } catch {
            return [];
        }
    }

    save() {
        try {
            fs.mkdirSync(path.dirname(this.file), { recursive: true });
            fs.writeFileSync(this.file, JSON.stringify({
                jobs: this.jobs,
                lastPlayerGoal: this.lastPlayerGoal,
                updatedAt: new Date().toISOString(),
            }, null, 2), 'utf8');
        } catch (err) {
            this.log(`[schedule] save failed: ${err?.message || err}`);
        }
    }

    start() {
        if (this.timer) return;
        this.timer = setInterval(() => this.tick().catch(err => this.log(`[schedule] tick: ${err?.message || err}`)), 3000);
        this.timer.unref?.();
        this.tick().catch(() => {});
    }

    stop() {
        if (this.timer) clearInterval(this.timer);
        this.timer = null;
    }

    job(id) {
        return this.jobs.find(j => j.id === id) || null;
    }

    /** Player command: highest priority, always preempts the background job. */
    async playerGoal(goal, owner = 'player') {
        const clean = String(goal || '').trim();
        if (!clean) return null;
        this.playerGoalText = clean;
        this.lastPlayerGoal = clean;
        this.pausedByPlayer = false;
        this.trace('schedule.player', { goal: clean, owner });
        this.log(`[schedule] player command preempts: ${clean.slice(0, 80)}`);
        this.save();
        const task = await this.runner.start(clean, `player:${owner}`);
        // Set after start(): replacing an older player task fires onTaskEnd,
        // which would otherwise clear this flag while the new task is running.
        this.playerActive = true;
        return task;
    }

    async playerStop(reason = 'player stop') {
        this.playerActive = false;
        this.playerGoalText = '';
        this.pausedByPlayer = true;
        this.trace('schedule.pause', { reason });
        this.save();
        return this.runner.cancel(reason);
    }

    onTaskEnd({ status, task, summary, reason } = {}) {
        const owner = String(task?.owner || '');
        if (owner.startsWith('player:')) {
            this.playerActive = false;
            this.playerGoalText = '';
            this.trace('schedule.player.end', { status, summary: summary || reason || '' });
            return;
        }
        if (owner.startsWith('schedule:')) {
            const id = owner.slice('schedule:'.length);
            const job = this.job(id);
            if (job) {
                job.lastAt = new Date().toISOString();
                job.lastStatus = status;
                job.lastResult = String(summary || reason || '').slice(0, 180);
                if (status === 'failed') job.nextDue = Date.now() + 120_000;
                else if (status === 'cancelled') job.nextDue = Date.now();
                else job.nextDue = Date.now() + Number(job.intervalSec || 300) * 1000;
            }
            this.activeJobId = null;
            this.save();
            this.trace('schedule.job.end', { id, status, result: String(summary || reason || '').slice(0, 180) });
        }
    }

    conditionOk(job, state) {
        const c = job.condition || {};
        if (!state?.connected) return false;
        if (c.foodBelow !== undefined && Number(state.food ?? 20) >= Number(c.foodBelow)) return false;
        if (c.freeSlotsBelow !== undefined && Number(state.freeSlots ?? 36) >= Number(c.freeSlotsBelow)) return false;
        if (c.day === true && !state.isDay) return false;
        if (c.night === true && state.isDay) return false;
        if (c.hostilesClear === true) {
            const hostile = (state.nearbyEntities || []).some(e => e.type === 'hostile' && Number(e.dist) <= 8);
            if (hostile) return false;
        }
        if (c.minItem) {
            const have = Number(state.inventory?.[c.minItem.item] || 0);
            if (have < Number(c.minItem.count || 1)) return false;
        }
        return true;
    }

    pick(state = this.body?.lastState) {
        const now = Date.now();
        return this.jobs
            .filter(j => j.enabled !== false)
            .filter(j => !j.nextDue || Number(j.nextDue) <= now)
            .filter(j => this.conditionOk(j, state))
            .sort((a, b) => Number(b.priority || 0) - Number(a.priority || 0))[0] || null;
    }

    /** Cancel a background chore that has overrun its time budget.
     *
     * Scheduled jobs are short, repeatable chores. A planner/skill loop can
     * otherwise keep one chore running forever and starve both the player and
     * the survival campaign. Player-owned tasks are never touched here.
     */
    async reapStaleTask(now = Date.now()) {
        const task = this.runner?.task;
        const owner = String(task?.owner || '');
        if (!task || task.status !== 'running' || !owner.startsWith('schedule:')) return false;
        const started = Date.parse(task.createdAt || '');
        if (!Number.isFinite(started)) return false;
        const elapsed = now - started;
        if (elapsed < this.maxTaskMs) return false;
        const minutes = Math.round(elapsed / 60_000);
        const reason = `后台任务 ${owner} 连续运行 ${minutes} 分钟，超过 ${Math.round(this.maxTaskMs / 60_000)} 分钟上限`;
        this.log(`[schedule] reap stale task: ${reason}`);
        this.trace('schedule.reap', { owner, minutes, maxTaskMs: this.maxTaskMs });
        await this.runner.cancel(reason);
        return true;
    }

    async tick() {
        if (this.starting) return;
        if (this.playerActive || this.pausedByPlayer) return;
        if (await this.reapStaleTask()) return;
        if (this.runner.busy) return;
        const state = this.body?.lastState || await this.body?.getState?.({ fresh: true }).catch(() => null);
        if (!state?.connected) return;
        const job = this.pick(state);
        if (!job) return;
        this.starting = true;
        this.activeJobId = job.id;
        job.lastStart = new Date().toISOString();
        this.save();
        this.trace('schedule.job.start', { id: job.id, priority: job.priority, goal: job.goal });
        this.log(`[schedule] start ${job.id} (p${job.priority}): ${job.goal.slice(0, 80)}`);
        try {
            await this.runner.start(job.goal, `schedule:${job.id}`);
        } catch (err) {
            this.log(`[schedule] start failed: ${err?.message || err}`);
            job.lastStatus = 'failed';
            job.lastResult = String(err?.message || err).slice(0, 180);
            job.nextDue = Date.now() + 120_000;
            this.activeJobId = null;
            this.save();
        } finally {
            this.starting = false;
        }
    }

    status() {
        const now = Date.now();
        const state = this.body?.lastState;
        const owner = String(this.runner?.task?.owner || '');
        const activeJobId = owner.startsWith('schedule:') ? owner.slice('schedule:'.length) : this.activeJobId;
        return {
            playerActive: this.playerActive,
            playerGoal: this.playerGoalText,
            lastPlayerGoal: this.lastPlayerGoal,
            pausedByPlayer: this.pausedByPlayer,
            activeJobId,
            jobs: this.jobs
                .map(j => {
                    const due = !j.nextDue || Number(j.nextDue) <= now;
                    const ready = this.conditionOk(j, state);
                    return {
                        id: j.id, goal: j.goal, priority: j.priority, enabled: j.enabled !== false,
                        intervalSec: j.intervalSec, condition: j.condition || {},
                        lastStatus: j.lastStatus || '', lastResult: j.lastResult || '', lastStart: j.lastStart || '',
                        lastAt: j.lastAt || '',
                        nextDueSec: j.nextDue ? Math.max(0, Math.round((Number(j.nextDue) - now) / 1000)) : 0,
                        state: j.enabled === false ? 'disabled'
                            : activeJobId === j.id ? 'running'
                                : due ? (ready ? 'due' : 'blocked') : 'waiting',
                    };
                })
                .sort((a, b) => b.priority - a.priority),
        };
    }
}
