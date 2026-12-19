// Server-Native Multimodal Intent Brain for lowercase "dafeiyu" (v1.0)
// Connects directly to Paper 1.21.6 DaFeiYuNative plugin (http://127.0.0.1:38767) via SSH tunnel.
// Zero Mineflayer, zero JS script transpilation: LLM outputs native structured Intent DSL batches directly!
// Model: exclusively auto/deepseek-v4.1-flash (fast non-thinking mode).

import http from 'node:http';
import { McMemoryStore } from '../brain-v7/mc_memory_store.mjs';

const NATIVE_URL = process.env.NATIVE_BODY_URL || 'http://127.0.0.1:38767';
const BRAIN_PORT = Number(process.env.NATIVE_BRAIN_PORT || 38768);
const MODEL = process.env.NATIVE_MODEL || 'auto/deepseek-v4.1-flash';
const MODEL_BASE = (process.env.NATIVE_MODEL_BASE_URL || 'http://127.0.0.1:3425/v1').replace(/\/+$/, '');
const AUTONOMY = process.env.NATIVE_AUTONOMY === '1';
const QUICK_NAME = /(?:大肥鱼|小肥鱼|小鱼|(?<![a-z0-9_])dafeiyu(?![a-z0-9_]))/i;
const IGNORED_SENDERS = new Set(['dafeiyu', 'Server', 'Console', 'Rcon', 'RCON', 'ViaVersion', 'CoreProtect']);

const API_KEY = process.env.NATIVE_MODEL_API_KEY;

async function callLlm(messages) {
    const res = await fetch(`${MODEL_BASE}/chat/completions`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            ...(API_KEY ? { Authorization: `Bearer ${API_KEY}` } : {}),
        },
        body: JSON.stringify({
            model: MODEL,
            temperature: 0.4,
            max_tokens: 550,
            enable_thinking: false,
            messages,
        }),
        signal: AbortSignal.timeout(45000),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);
    return JSON.parse(text);
}

const memory = new McMemoryStore({ memDir: process.env.NATIVE_MEMORY_DIR || '/opt/mc/memory_native', importLegacy: false });

// Runtime dashboard state
let busy = false;
let visionSupported = true;
let lastLatencyMs = 0;
let lastThought = { text: '正在初始化服务端原生视觉与意图管线...', ts: Date.now() };
let currentPlan = { goal: '纯生存探索基地、协助玩家与大哥 DaFeiYu', steps: ['观察周围环境与第一人称视野', '收集基础木材/农作物并保持生态循环', '与附近玩家互动'] };
let lastIntents = [];
let recentDecisions = [];
const recentActionResults = [];
let latestNativeState = null;
const MAX_PENDING_PLAYERS = 32;
const pendingPlayers = [];
let drainScheduled = false;
let rejectedPlayerTriggers = 0;

function thinkAndAct(triggerReason = 'periodic') {
    const isPlayer = triggerReason.startsWith('chat:');
    if (!isPlayer) {
        if (AUTONOMY && !busy && !pendingPlayers.length) void processTrigger(triggerReason);
        return;
    }
    if (pendingPlayers.length >= MAX_PENDING_PLAYERS) {
        rejectedPlayerTriggers++;
        console.warn('[brain-native] player trigger queue full; new trigger rejected');
        return;
    }
    pendingPlayers.push(triggerReason);
    schedulePlayerDrain();
}

function schedulePlayerDrain() {
    if (busy || drainScheduled || !pendingPlayers.length) return;
    drainScheduled = true;
    queueMicrotask(() => {
        drainScheduled = false;
        if (!busy && pendingPlayers.length) void processTrigger(pendingPlayers.shift());
    });
}
let lastThinkTs = 0;

const SYSTEM_PROMPT = `你是 Minecraft 1.21.6 服务器上的【服务端原生 AI 伙伴】「dafeiyu」（全小写），直接运行在 Paper 服务端 20 TPS 内核中！
优先回应叫到你名字的玩家，并依据真实场景协助。

【核心规则】
1. 纯生存原则：严禁作弊，所有物品必须通过采集、合成、农耕或从基地箱子存取获得。
2. 长远环保习惯：砍树后有树苗就种回去(plant_sapling)；收割成熟作物会自动补种(farm_harvest_replant)；多余物资存回基地箱子(chest_store)。
3. 零转写原生意图输出：你不需要写任何 JS 代码，直接输出严格 JSON，包含 thought(简短中文思考)、goal(当前目标)、steps(3-4步计划)、intents(接下来要连续执行的 2~5 个原生动作指令数组) 和 optional memory_note(值得记住的新发现)。
4. 做一步想一步：每次给你最新的第一人称 3D 视野图 + 俯视雷达图 + 完整生存状态，请规划 2~5 个连贯动作，让你像真实玩家一样流畅行动、绝不发呆！
5. 社交礼仪：如果有人在聊天里叫你(dafeiyu/小大肥鱼/小鱼)，务必在 intents 里加一条 chat 回复（简短可爱自然，不超过40字）并配合 emote(wave/crouch_greet/jump_happy) 或 follow_player。无人说话时不要刷屏聊天。

【支持的原生 Intent 指令 op】
- {"op":"walk_to","x":整数,"z":整数,"radius":1.5}
- {"op":"follow_player","name":"玩家名","distance":2.5,"duration_sec":5}
- {"op":"look_at","x":整数,"y":整数,"z":整数} 或 {"op":"look_at","player":"玩家名"}
- {"op":"mine_block","block_type":"oak_log","radius":14} 或 {"op":"mine_block","x":整数,"y":整数,"z":整数}
- {"op":"place_block","x":整数,"y":整数,"z":整数,"item":"oak_planks"}
- {"op":"craft","item":"oak_planks","count":1} (支持 oak_planks/birch_planks/spruce_planks/stick/crafting_table/torch/chest/furnace/wooden_pickaxe/stone_pickaxe/iron_pickaxe/wooden_axe/stone_axe/bread)
- {"op":"farm_harvest_replant","radius":14}
- {"op":"plant_sapling"}
- {"op":"chest_store","x":整数,"y":整数,"z":整数,"item":"物品名","count":数量}
- {"op":"chest_take","x":整数,"y":整数,"z":整数,"item":"物品名","count":数量}
- {"op":"eat"}
- {"op":"chat","message":"简短回复"}
- {"op":"emote","type":"wave|crouch_greet|jump_happy|spin_look"}
- {"op":"wait","seconds":1.5}

【输出格式】严格输出一个合法 JSON 对象，不要包含 markdown 代码块以外的多余文字：
{"thought":"...","goal":"...","steps":["...","..."],"intents":[...],"memory_note":""}`;

async function fetchJson(url, opts = {}) {
    const res = await fetch(url, { signal: AbortSignal.timeout(10000), ...opts });
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
    return await res.json();
}

async function fetchImageDataUrl(url) {
    try {
        const res = await fetch(url, { signal: AbortSignal.timeout(6000) });
        if (!res.ok) return null;
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length < 100) return null;
        return `data:image/png;base64,${buf.toString('base64')}`;
    } catch {
        return null;
    }
}

function parseJsonSafe(raw) {
    const s = String(raw || '').trim();
    const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
    const body = fence ? fence[1].trim() : s;
    const first = body.indexOf('{');
    const last = body.lastIndexOf('}');
    if (first >= 0 && last > first) {
        return JSON.parse(body.slice(first, last + 1));
    }
    return JSON.parse(body);
}

async function processTrigger(triggerReason) {
    const isPlayer = triggerReason.startsWith('chat:');
    busy = true;
    const t0 = Date.now();
    try {
        const state = await fetchJson(`${NATIVE_URL}/state`);
        latestNativeState = state;

        // Fetch dual-eye vision in parallel if supported
        let fpvUrl = null;
        let mapUrl = null;
        if (visionSupported) {
            [fpvUrl, mapUrl] = await Promise.all([
                fetchImageDataUrl(`${NATIVE_URL}/fpv.png`),
                fetchImageDataUrl(`${NATIVE_URL}/map.png`),
            ]);
        }

        let memText = '(暂无历史记忆)';
        try { memText = memory.buildPromptMemory?.(triggerReason) || memText; } catch {}

        const stateSummary = JSON.stringify({
            trigger: triggerReason,
            position: state.position,
            isDay: state.isDay,
            health: state.health,
            food: state.food,
            activeStatus: state.activeStatus,
            lastResult: state.lastResult,
            queueSize: state.queueSize,
            inventory: state.inventory,
            nearbyPlayers: state.nearbyPlayers,
            nearbyHostiles: state.nearbyHostiles,
            nearbyItems: state.nearbyItems,
            nearbyBlocks: state.nearbyBlocks,
        });

        const userText = `触发原因: ${triggerReason}\n相关记忆:\n${memText}\n\n当前服务端实时状态(JSON):\n${stateSummary}\n\n请结合视觉画面(若有)与状态，输出下一步原生 JSON 决策。`;

        const buildMessages = (withImages) => {
            const content = withImages && (fpvUrl || mapUrl)
                ? [
                    { type: 'text', text: userText },
                    ...(fpvUrl ? [{ type: 'image_url', image_url: { url: fpvUrl } }] : []),
                    ...(mapUrl ? [{ type: 'image_url', image_url: { url: mapUrl } }] : []),
                ]
                : userText;
            return [
                { role: 'system', content: SYSTEM_PROMPT },
                { role: 'user', content },
            ];
        };

        let resp;
        try {
            resp = await callLlm(buildMessages(visionSupported));
        } catch (err) {
            if (visionSupported && /image|vision|multimodal|content|400|unsupported/i.test(String(err?.message || ''))) {
                console.warn('[brain-native] vision rejected by gateway, auto-falling back to text-only:', err.message);
                visionSupported = false;
                resp = await callLlm(buildMessages(false));
            } else {
                throw err;
            }
        }

        lastLatencyMs = Date.now() - t0;
        const content = resp?.choices?.[0]?.message?.content || '';
        // A player arrived while an autonomous model call was in flight.
        if (!isPlayer && pendingPlayers.length) return;
        const plan = parseJsonSafe(content);

        if (plan.thought) {
            lastThought = { text: String(plan.thought), ts: Date.now(), latencyMs: lastLatencyMs };
        }
        if (plan.goal || Array.isArray(plan.steps)) {
            currentPlan = {
                goal: String(plan.goal || currentPlan.goal),
                steps: Array.isArray(plan.steps) ? plan.steps.map(String).slice(0, 6) : currentPlan.steps,
            };
        }
        if (plan.memory_note && String(plan.memory_note).trim()) {
            try {
                memory.remember({ category: 'native_obs', content: String(plan.memory_note).trim(), importance: 6 });
            } catch {}
        }

        const intents = Array.isArray(plan.intents) ? plan.intents.slice(0, 6) : [];
        if (intents.length > 0) {
            lastIntents = intents;
            // A later plan cannot silently erase previously admitted actions.
            const execRes = await fetchJson(`${NATIVE_URL}/exec`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ replace: false, intents }),
            });
            recentDecisions.unshift({
                ts: Date.now(),
                trigger: triggerReason,
                thought: lastThought.text,
                ops: intents.map(i => i.op),
                latencyMs: lastLatencyMs,
                queueAccepted: execRes.ok === true,
                batchId: typeof execRes.batchId === 'string' ? execRes.batchId : null,
                executionVerified: false,
            });
            if (recentDecisions.length > 20) recentDecisions.pop();
            console.log(`[brain-native] (${lastLatencyMs}ms, vision=${visionSupported}) -> ${intents.map(i => i.op).join(' -> ')}`);
        }
        lastThinkTs = Date.now();
    } catch (e) {
        console.error('[brain-native] think error:', e?.message || e);
    } finally {
        busy = false;
        schedulePlayerDrain();
    }
}

// Subscribe to Paper plugin SSE events
async function startSseLoop() {
    while (true) {
        try {
            const res = await fetch(`${NATIVE_URL}/events`);
            if (!res.ok || !res.body) throw new Error(`SSE HTTP ${res.status}`);
            console.log('[brain-native] subscribed to', `${NATIVE_URL}/events`);
            const reader = res.body.getReader();
            const decoder = new TextDecoder();
            let buf = '';
            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                buf += decoder.decode(value, { stream: true });
                let idx;
                while ((idx = buf.indexOf('\n\n')) >= 0) {
                    const frame = buf.slice(0, idx).trim();
                    buf = buf.slice(idx + 2);
                    if (!frame.startsWith('data:')) continue;
                    const raw = frame.slice(5).trim();
                    try {
                        const ev = JSON.parse(raw);
                        if (ev.type === 'chat' && !IGNORED_SENDERS.has(ev.sender) && typeof ev.message === 'string' && QUICK_NAME.test(ev.message)) {
                            thinkAndAct(`chat:${String(ev.sender).slice(0, 40)}:${ev.message.slice(0, 500)}`);
                        } else if (ev.type === 'action_result' && typeof ev.batchId === 'string' && Number.isInteger(ev.index)) {
                            recentActionResults.unshift({ batchId: ev.batchId.slice(0, 64), index: ev.index, op: String(ev.op).slice(0, 64), result: String(ev.result).slice(0, 100), tick: Number(ev.tick) || 0 });
                            if (recentActionResults.length > 40) recentActionResults.pop();
                        } else if (ev.type === 'queue_empty') {
                            if (Date.now() - lastThinkTs > 3500) {
                                thinkAndAct('queue_empty');
                            }
                        }
                    } catch {}
                }
            }
        } catch (e) {
            console.warn('[brain-native] SSE reconnect in 3s:', e?.message || e);
            await new Promise(r => setTimeout(r, 3000));
        }
    }
}

// Heartbeat poll: refresh state & trigger if queue empty for > 8s
setInterval(async () => {
    try {
        const st = await fetchJson(`${NATIVE_URL}/state`);
        latestNativeState = st;
        if (!busy && (st.queueSize || 0) === 0 && Date.now() - lastThinkTs > 7000) {
            thinkAndAct('proactive_step');
        }
    } catch {}
}, 4000);

// HTTP Dashboard & Health server on 127.0.0.1:38768
const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://127.0.0.1:${BRAIN_PORT}`);
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');

    if (url.pathname === '/health') {
        res.end(JSON.stringify({ ok: true, agent: 'dafeiyu', model: MODEL, visionSupported, busy, lastLatencyMs, pendingPlayers: pendingPlayers.length, rejectedPlayerTriggers }));
        return;
    }

    if (url.pathname === '/dashboard') {
        let memStats = {};
        try { memStats = memory.getStats ? memory.getStats() : {}; } catch {}
        res.end(JSON.stringify({
            ok: true,
            agent: 'dafeiyu',
            architecture: 'Paper 1.21.6 服务端原生 + 3D 第一人称视觉 + 原生意图直出',
            serverTime: new Date().toISOString(),
            model: MODEL,
            visionSupported,
            busy,
            lastLatencyMs,
            lastThought,
            currentPlan,
            lastIntents,
            pendingPlayers: pendingPlayers.length,
            rejectedPlayerTriggers,
            recentDecisions: recentDecisions.slice(0, 12),
            recentActionResults: recentActionResults.slice(0, 24),
            memoryStats: memStats,
            nativeState: latestNativeState,
        }));
        return;
    }

    res.statusCode = 404;
    res.end(JSON.stringify({ ok: false, error: 'not_found' }));
});

server.listen(BRAIN_PORT, '127.0.0.1', () => {
    console.log(`[brain-native] dafeiyu Server-Native Brain listening on 127.0.0.1:${server.address().port}`);
    startSseLoop();
    setTimeout(() => thinkAndAct('startup_boot'), 2500);
});
