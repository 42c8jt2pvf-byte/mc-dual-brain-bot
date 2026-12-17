// Campaign planner backed by the server's Claude Code CLI.
//
// The normal Planner uses the OpenAI-compatible endpoint. Campaign tasks can
// instead be planned by `claude -p` (headless, one turn, no tools): Claude Code
// only returns a 1-5 step JSON plan, TaskRunner still executes and verifies it.
// This keeps the long-horizon execution chain on the server-side Claude Code
// without giving it direct body/RCON access.

import { execFile } from 'node:child_process';
import { SKILLS, plannerCatalog, validateSchema } from './skills.mjs';

export const CLAUDE_PLAN_SYSTEM = [
    '你是 Minecraft 1.21.6 生存玩家 DaFeiYu 的任务规划器。你不执行任何工具，只输出一个 JSON 对象。',
    '输出格式（不要 markdown，不要解释）：',
    '{"done":false,"steps":[{"skill":"技能名","args":{},"expect":"可被世界状态验证的预期"}],"summary":""}',
    '硬规则：',
    '1) 1~5 步；每步只能用一个技能；args 必须符合该技能参数。',
    '2) 先自保：血量<=10 或饥饿<=6 先 eat；在水里/缺氧先 surface；敌对<=6 且血量<=12 先 flee。',
    '2b) 饥饿>=18 时绝对不要 eat（吃了也不回血）；血量低但饥饿满时先 flee/建掩体，不要浪费一步在 eat。',
    '3) 不重复已完成的事；只根据给出的真实状态和失败历史规划。',
    '4) 需要材料先 collect/craft；需要空地/农田/建筑先 terrain；箱子位置必须来自状态或扫描结果。',
    '5) 禁止作弊、斜杠命令、/give、/setblock、/fill、RCON；只能靠背包和真实方块。',
    '6) 目标完成时 done=true（steps 可为空）；未完成就给出下一小段可执行步骤。',
    '7) 如果当前没有可行动作，输出 {"done":false,"steps":[],"summary":"原因"}，不要编造坐标。',
    '可用技能目录：',
    plannerCatalog(),
].join('\n');

function compactState(state) {
    return {
        position: state?.position,
        health: state?.health,
        food: state?.food,
        isDay: state?.isDay,
        timeOfDay: state?.timeOfDay,
        freeSlots: state?.freeSlots,
        inventory: state?.inventory,
        heldItem: state?.heldItem,
        armor: state?.armor,
        toolDurability: state?.toolDurability,
        env: state?.env,
        nearbyEntities: (state?.nearbyEntities || []).slice(0, 12),
        recentEvents: (state?.recentEvents || []).slice(-6),
    };
}

export function buildClaudePrompt(ctx = {}) {
    const history = (ctx.history || []).map(h => ({
        skill: h.skill,
        args: h.args,
        ok: Boolean(h.ok),
        reason: String(h.reason || '').slice(0, 160),
    }));
    return [
        CLAUDE_PLAN_SYSTEM,
        '',
        `模式：${ctx.mode || 'new'}`,
        `长期目标：${ctx.goal || ''}`,
        ctx.note ? `上一轮失败/注意：${ctx.note}` : '',
        `真实状态：${JSON.stringify(compactState(ctx.state))}`,
        history.length ? `最近步骤：${JSON.stringify(history)}` : '',
        '请只输出计划 JSON。',
    ].filter(Boolean).join('\n');
}

export function parseClaudePlan(text) {
    const raw = String(text || '').trim();
    if (!raw) throw new Error('Claude 没有返回内容');
    const start = raw.indexOf('{');
    const end = raw.lastIndexOf('}');
    if (start < 0 || end <= start) throw new Error(`Claude 返回不是 JSON：${raw.slice(0, 160)}`);
    let parsed;
    try {
        parsed = JSON.parse(raw.slice(start, end + 1));
    } catch (err) {
        throw new Error(`Claude JSON 解析失败：${String(err?.message || err).slice(0, 120)}`);
    }
    const steps = Array.isArray(parsed.steps) ? parsed.steps.slice(0, 5) : [];
    const cleaned = [];
    for (const s of steps) {
        const skill = SKILLS[s?.skill];
        if (!skill) continue;
        const errs = validateSchema(skill.schema, s.args || {});
        if (errs.length) continue;
        cleaned.push({
            skill: s.skill,
            args: s.args || {},
            expect: String(s.expect || '').slice(0, 120),
        });
    }
    if (!parsed.done && cleaned.length === 0) {
        throw new Error(`Claude 计划没有有效步骤：${String(parsed.summary || 'empty').slice(0, 120)}`);
    }
    return {
        done: Boolean(parsed.done),
        steps: cleaned,
        summary: String(parsed.summary || '').slice(0, 180),
    };
}

function defaultRun({ command, prompt, home, pathEnv, timeoutMs }) {
    return new Promise((resolve, reject) => {
        execFile(command, [
            '-p', prompt,
            '--max-turns', '1',
            '--output-format', 'json',
            '--allowedTools', '',
        ], {
            timeout: timeoutMs,
            maxBuffer: 4 * 1024 * 1024,
            env: {
                ...process.env,
                HOME: home,
                PATH: `${pathEnv}:${process.env.PATH || ''}`,
            },
        }, (err, stdout, stderr) => {
            if (err) {
                reject(new Error(`Claude Code 调用失败：${String(err?.message || err).slice(0, 160)}${stderr ? ` | ${String(stderr).slice(0, 120)}` : ''}`));
                return;
            }
            resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
        });
    });
}

export class ClaudeCodePlanner {
    constructor({
        command = process.env.CLAUDE_BIN || 'claude',
        home = process.env.CLAUDE_HOME || '/opt/mc',
        pathEnv = '/usr/local/bin:/usr/bin:/bin',
        timeoutMs = 120_000,
        run = null,
        log = console.log,
        trace = () => {},
    } = {}) {
        this.command = command;
        this.home = home;
        this.pathEnv = pathEnv;
        this.timeoutMs = timeoutMs;
        this.run = run || ((prompt) => defaultRun({
            command: this.command, prompt, home: this.home,
            pathEnv: this.pathEnv, timeoutMs: this.timeoutMs,
        }));
        this.log = log;
        this.trace = trace;
        this.lastPlan = null;
    }

    async next(ctx = {}) {
        const prompt = buildClaudePrompt(ctx);
        const started = Date.now();
        const res = await this.run(prompt, ctx);
        let envelope = null;
        try {
            envelope = JSON.parse(String(res?.stdout || ''));
        } catch {
            // Some CLI builds print only the result text; parse it directly.
        }
        if (envelope?.is_error) {
            throw new Error(`Claude Code is_error：${String(envelope.result || '').slice(0, 160)}`);
        }
        const text = envelope?.result ?? res?.stdout ?? '';
        const out = parseClaudePlan(text);
        // Deterministic guard: eating at full hunger wastes the first step and
        // used to make the model loop on `eat` while a zombie was nearby.
        if (Number(ctx.state?.food ?? 20) >= 18) {
            const before = out.steps.length;
            out.steps = out.steps.filter(s => s.skill !== 'eat');
            if (!out.done && out.steps.length === 0) {
                throw new Error(`Claude 在饥饿 ${ctx.state?.food}/20 时只给了 eat，已丢弃`);
            }
            if (out.steps.length !== before) out.summary = `${out.summary}（已丢弃满饥饿时的 eat）`.slice(0, 180);
        }
        this.lastPlan = out;
        this.trace('claude.plan', {
            mode: ctx.mode, goal: ctx.goal, out,
            ms: Date.now() - started,
            costUsd: envelope?.total_cost_usd ?? null,
        });
        this.log(`[claude] ${ctx.mode}: ${out.steps.map(s => s.skill).join(' -> ') || (out.done ? 'done' : 'empty')}`);
        return out;
    }
}
