// Server-side Claude Code execution supervisor.
//
// Every interval it snapshots body/brain/campaign, asks the local Claude Code
// CLI for one small JSON verdict, and executes only a whitelisted action:
//   none | ensure | restart-body | restart-brain
//
// Claude Code itself runs with --allowedTools "" and never gets shell access.
// The supervisor (this file) performs the action after validation. This keeps
// the long-running survival chain on the server, continuously, without turning
// the model into an unrestricted root shell.

import fs from 'node:fs';
import { execFile } from 'node:child_process';

const BODY = process.env.BODY_URL || 'http://127.0.0.1:38765';
const BRAIN = process.env.BRAIN_URL || 'http://127.0.0.1:38769';
const INTERVAL = Number(process.env.CLAUDE_EXEC_INTERVAL_MS || 90_000);
const OUT = process.env.CLAUDE_EXEC_LOG || '/opt/mc/logs/claude-exec.jsonl';
const CLAUDE = process.env.CLAUDE_BIN || '/usr/local/bin/claude';
const HOME = process.env.CLAUDE_HOME || '/opt/mc';
const ONCE = process.env.CLAUDE_EXEC_ONCE === '1';
const ALLOWED = new Set(['none', 'ensure', 'restart-body', 'restart-brain']);

function log(obj) {
    try {
        fs.mkdirSync('/opt/mc/logs', { recursive: true });
        fs.appendFileSync(OUT, `${JSON.stringify({ ts: new Date().toISOString(), ...obj })}\n`);
    } catch {}
}

async function getJson(url, ms = 5000) {
    try {
        const res = await fetch(url, { signal: AbortSignal.timeout(ms) });
        if (!res.ok) return null;
        return await res.json();
    } catch {
        return null;
    }
}

function run(cmd, args, timeout = 25_000) {
    return new Promise((resolve) => {
        execFile(cmd, args, { timeout, maxBuffer: 2 * 1024 * 1024 }, (err, stdout, stderr) => {
            resolve({ ok: !err, out: String(stdout || ''), err: String(stderr || '') });
        });
    });
}

function claude(prompt) {
    return new Promise((resolve) => {
        execFile(CLAUDE, [
            '-p', prompt,
            '--max-turns', '1',
            '--output-format', 'json',
            '--allowedTools', '',
        ], {
            timeout: 90_000,
            maxBuffer: 4 * 1024 * 1024,
            env: { ...process.env, HOME, PATH: `/usr/local/bin:/usr/bin:/bin:${process.env.PATH || ''}` },
        }, (err, stdout, stderr) => {
            if (err) {
                resolve({ ok: false, error: String(err?.message || err).slice(0, 200), stderr: String(stderr || '').slice(0, 200) });
                return;
            }
            try {
                const envelope = JSON.parse(String(stdout || ''));
                resolve({ ok: !envelope.is_error, text: String(envelope.result || ''), costUsd: envelope.total_cost_usd ?? null });
            } catch (e) {
                resolve({ ok: false, error: `bad Claude JSON: ${String(e?.message || e).slice(0, 120)}` });
            }
        });
    });
}

function parseAction(text) {
    const m = String(text || '').match(/\{[\s\S]*\}/);
    if (!m) return null;
    try {
        const j = JSON.parse(m[0]);
        const action = String(j.action || '').trim();
        if (!ALLOWED.has(action)) return null;
        return { action, reason: String(j.reason || '').slice(0, 180) };
    } catch {
        return null;
    }
}

function fallbackAction(snap) {
    if (!snap.body?.connected) return { action: 'restart-body', reason: 'body 未连接' };
    if (!snap.brain?.ok) return { action: 'restart-brain', reason: 'brain 不健康' };
    const pending = (snap.campaign?.milestones || []).some(m => {
        return m.status === 'pending' && !m.reason;
    });
    if (!snap.status?.busy && !snap.campaign?.currentId && pending) {
        return { action: 'ensure', reason: 'campaign 空闲且有未完成里程碑' };
    }
    return { action: 'none', reason: '运行正常' };
}

function buildPrompt(snap) {
    return [
        '你是 Minecraft 陪玩服 DaFeiYu 的服务器执行监督员。你只输出一个 JSON，不执行命令。',
        '可选 action（只能选一个）：',
        'none：正常，不打扰；',
        'ensure：campaign 空闲且有未完成里程碑时，让 brain 立即推进一次；',
        'restart-body：body 断开/未连接；',
        'restart-brain：brain 不健康/进程挂了。',
        '硬规则：有任务在跑时绝不打断；campaign 已被 blocked/没有 pending 时不要 ensure；不要因为一两次失败就重启。',
        '输出格式：{"action":"none|ensure|restart-body|restart-brain","reason":"不超过50字"}',
        `快照：${JSON.stringify(snap).slice(0, 3500)}`,
    ].join('\n');
}

async function snapshot() {
    const [body, brain, status, campaign, state] = await Promise.all([
        getJson(`${BODY}/health`),
        getJson(`${BRAIN}/health`),
        getJson(`${BRAIN}/status`),
        getJson(`${BRAIN}/campaign`),
        getJson(`${BODY}/state`),
    ]);
    return {
        body: body ? { connected: Boolean(body.connected), rssMB: body.rssMB } : null,
        brain: brain ? { ok: Boolean(brain.ok) } : null,
        status: status ? {
            busy: Boolean(status.busy),
            task: status.task ? { owner: status.task.owner, status: status.task.status, goal: String(status.task.goal || '').slice(0, 100) } : null,
            safety: status.safety,
        } : null,
        campaign: campaign ? {
            currentId: campaign.currentId,
            sawNight: campaign.sawNight,
            milestones: (campaign.milestones || []).slice(0, 7).map(m => ({ id: m.id, status: m.status })),
        } : null,
        state: state ? {
            connected: state.connected, username: state.username,
            health: state.health, food: state.food, position: state.position,
            isDay: state.isDay,
        } : null,
    };
}

async function act(action) {
    if (action === 'ensure') {
        const res = await fetch(`${BRAIN}/campaign/ensure`, { method: 'POST', signal: AbortSignal.timeout(20_000) });
        return { ok: res.ok, status: res.status, body: (await res.json().catch(() => null)) };
    }
    if (action === 'restart-body' || action === 'restart-brain') {
        const unit = action === 'restart-body' ? 'mc-body-mcp' : 'mc-brain-v7';
        const r = await run('systemctl', ['restart', unit], 60_000);
        return { ok: r.ok, unit, err: r.err.slice(0, 160) };
    }
    return { ok: true, skipped: true };
}

async function cycle() {
    const snap = await snapshot();
    const answer = await claude(buildPrompt(snap));
    let decision = answer.ok ? parseAction(answer.text) : null;
    let source = 'claude';
    if (!decision) {
        decision = fallbackAction(snap);
        source = 'fallback';
    }
    const result = await act(decision.action);
    log({
        source,
        action: decision.action,
        reason: decision.reason,
        result,
        claudeOk: answer.ok,
        claudeError: answer.ok ? undefined : answer.error,
        costUsd: answer.costUsd,
        snapshot: snap,
    });
    return { decision, result, source };
}

async function main() {
    if (ONCE) {
        const r = await cycle();
        console.log(JSON.stringify(r));
        return;
    }
    for (;;) {
        try {
            await cycle();
        } catch (err) {
            log({ action: 'supervisor-error', reason: String(err?.message || err).slice(0, 240) });
        }
        await new Promise(r => setTimeout(r, INTERVAL));
    }
}

main().catch(err => {
    log({ action: 'fatal', reason: String(err?.message || err).slice(0, 240) });
    process.exit(1);
});
