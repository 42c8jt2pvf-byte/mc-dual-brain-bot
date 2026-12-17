// mc-brain-v7: a small task kernel for the live DaFeiYu body.
//
// Design rules:
//   1. The body owns the 20 Hz world; this process never touches mineflayer directly.
//   2. The planner proposes typed skills; the runtime executes and verifies them.
//   3. Dialogue never blocks task execution; safety can preempt both.
//   4. Every decision, skill call and verification is written to a JSONL trace.

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import OpenAI from 'openai';
import { BodyClient, BodyBus } from './body_client.mjs';
import {
    SKILLS, plannerCatalog, planToolSchema, validateSchema,
    nearestHostile, hostiles, freeSlots, distance, pos, inventoryCount,
} from './skills.mjs';
import { TaskRunner } from './task_runner.mjs';
import { McMemoryStore } from './mc_memory_store.mjs';
import { classifyChat, stripUrgency, statusLine, whyLine, correctiveRule } from './chat_control.mjs';
import { parsePluginList, rankPlugins, pluginPrompt, PluginStats } from './plugin_router.mjs';
import { PriorityScheduler } from './scheduler.mjs';
import { SurvivalCampaign } from './survival_campaign.mjs';
import { ClaudeCodePlanner } from './claude_planner.mjs';

const CFG = {
    bodyUrl: process.env.BODY_MCP_URL || 'http://127.0.0.1:38765',
    port: Number(process.env.BRAIN_HTTP_PORT || 38767),
    baseUrl: process.env.OPENAI_BASE_URL || 'http://127.0.0.1:3425/v1',
    model: process.env.BRAIN_MODEL || 'auto/deepseek-v4.1-flash',
    apiKey: readApiKey(),
    stateDir: process.env.BRAIN_STATE_DIR || '/opt/mc/state/brain-v7',
    logFile: process.env.BRAIN_LOG || '/opt/mc/logs/brain-v7.jsonl',
    memoryDir: process.env.MC_MEMORY_DIR || '/opt/mc/memory',
    username: process.env.MC_USERNAME || 'DaFeiYu',
    autoResume: process.env.AUTO_RESUME !== '0',
    scheduleEnabled: process.env.BRAIN_SCHEDULE !== '0',
    // Off unless explicitly enabled on a test/private server. The campaign
    // starts autonomous survival goals in the background.
    survivalCampaign: process.env.SURVIVAL_CAMPAIGN === '1',
    // Campaign tasks only: use the server-side Claude Code CLI as planner.
    // Chores/chat keep the existing OpenAI-compatible planner.
    campaignClaude: process.env.CAMPAIGN_CLAUDE === '1',
    claudePlannerAll: process.env.CLAUDE_PLANNER_ALL === '1',
};

const IGNORED_SENDERS = new Set(['ViaVersion', 'CoreProtect', 'Essentials', 'LuckPerms', 'MiniMOTD', 'SkinsRestorer', 'Server', 'Console', CFG.username]);

function readApiKey() {
    try {
        const k = JSON.parse(fs.readFileSync('/opt/mc/mindcraft/keys.json', 'utf8'));
        return k.OPENAI_API_KEY || process.env.OPENAI_API_KEY || 'sk-dummy';
    } catch {
        return process.env.OPENAI_API_KEY || 'sk-dummy';
    }
}

function ensureDir(file) {
    try { fs.mkdirSync(path.dirname(file), { recursive: true }); } catch {}
}

function log(...args) {
    console.log(new Date().toISOString(), ...args);
}

function makeTrace() {
    return (type, data = {}) => {
        try {
            ensureDir(CFG.logFile);
            fs.appendFileSync(CFG.logFile, JSON.stringify({ ts: new Date().toISOString(), type, ...data }) + '\n');
        } catch {}
    };
}
const trace = makeTrace();

const openai = new OpenAI({ baseURL: CFG.baseUrl, apiKey: CFG.apiKey });
const body = new BodyClient({ url: CFG.bodyUrl, log });
const bus = new BodyBus(body, { log });
const memory = new McMemoryStore({ memDir: CFG.memoryDir });

function compactState(state, maxInv = 22) {
    const p = pos(state);
    const inv = Object.entries(state?.inventory || {}).sort((a, b) => b[1] - a[1]).slice(0, maxInv)
        .map(([k, v]) => `${k}:${v}`).join(',');
    const hostiles = (state?.nearbyEntities || []).filter(e => e.type === 'hostile')
        .sort((a, b) => a.dist - b.dist).slice(0, 5).map(e => `${e.name}@${e.dist}`).join(',');
    const players = (state?.nearbyEntities || []).filter(e => e.type === 'player')
        .slice(0, 4).map(e => `${e.name}@${e.dist}`).join(',');
    return [
        `位置(${Math.round(p.x)},${Math.round(p.y)},${Math.round(p.z)})`,
        `血量${state?.health}/20 饥饿${state?.food}/20`,
        state?.timeHint || '',
        state?.env?.inWater ? `水中(氧气${state?.env?.oxygen})` : '',
        `空位${freeSlots(state)} 手持${state?.heldItem || '空'}`,
        inv ? `背包[${inv}]` : '背包空',
        hostiles ? `敌对[${hostiles}]` : '附近无敌对',
        players ? `玩家[${players}]` : '',
        (state?.knownChestsSummary || []).length ? `箱子[${state.knownChestsSummary.slice(0, 3).join(' | ')}]` : '',
        (state?.droppedItems || []).length ? `掉落物[${state.droppedItems.slice(0, 4).join(',')}]` : '',
        (state?.recentEvents || []).slice(-3).join(' | '),
    ].filter(Boolean).join(' ');
}

function stateForPrompt(state) {
    return [
        compactState(state),
        `朝向${state?.env?.facing || '?'} 生物群系${state?.env?.biome || '?'}`,
        (state?.onlineHumans || []).length ? `在线真人[${state.onlineHumans.join(',')}]` : '',
        (state?.nearbyPlayerActivity || []).length ? `附近玩家活动[${state.nearbyPlayerActivity.join(';')}]` : '',
        (state?.toolDurability || []).length ? `工具[${state.toolDurability.slice(0, 6).join(',')}]` : '',
    ].filter(Boolean).join(' ');
}

// ---------------------------------------------------------------- planner

class Planner {
    constructor({ pluginText = () => '' } = {}) {
        this.lastPlan = null;
        this.pluginText = pluginText;
    }

    routinePlan(goal, state) {
        const g = String(goal || '');
        const hp = Number(state?.health || 20);
        const food = Number(state?.food || 20);
        const inWater = Boolean(state?.env?.inWater);
        if (hp <= 10 || food <= 6) return this.plan('eat', {}, '先吃食物恢复状态');
        if (inWater && Number(state?.env?.oxygen || 20) < 14) return this.plan('surface', {}, '先上浮到水面');
        if (/(睡觉|睡一晚|过夜)/.test(g)) return this.plan('sleep', {}, '找床睡觉');
        if (/(看.*地形|地形图|俯视图|周围.*(有什么|看看)|看看周围)/.test(g)) return this.plan('terrain', { radius: 9 }, '生成周围俯视图');
        if (/(过来|来我|来这|跟我)/.test(g)) {
            const m = g.match(/@?([A-Za-z0-9_]{3,16})/);
            if (m) return this.plan('goto_player', { player_name: m[1], distance: 3 }, `走到 ${m[1]} 身边`);
        }
        if (/(收小麦|收割小麦|收麦子)/.test(g) && inventoryCount(state, 'wheat') < 64) {
            return this.plan('collect', { block_name: 'wheat', count: 8 }, '收 8 个小麦');
        }
        return null;
    }

    plan(skill, args = {}, expect = '') {
        return { done: false, autoComplete: true, steps: [{ skill, args, expect }], summary: '' };
    }

    async next(ctx) {
        const routine = ctx.mode === 'new' ? this.routinePlan(ctx.goal, ctx.state) : null;
        if (routine) {
            this.lastPlan = routine;
            return routine;
        }
        const system = [
            '你是 Minecraft 1.21.6 玩家 DaFeiYu 的任务规划器。你只通过 submit_plan 提交计划，不直接执行。',
            '硬规则：',
            '1) 每步只能用一个技能，1~5 步；步骤必须能由技能真实执行并被状态校验。',
            '2) 先自保：血量<=10 或饥饿<=6 先 eat；在水里/缺氧先 surface；敌对<=6 且血量<=12 先 flee。',
            '3) 不重复已完成的事；背包、位置、附近方块/敌对都在状态里，不要凭空假设。',
            '4) 存/取物用 store（一次存多种，如 {"wheat_seeds":64,"wheat":64}）或 chest deposit；它们会自动走箱子并在 destination full 时换下一个箱子。已有目标 3 格内时绝不能再 goto；也不要先 chest list 查看，直接 deposit。',
            '5) 需要空地/农田/建筑前先 terrain 看俯视图；需要材料先 collect/craft；不要刷物品。',
            '6) 一次给 2~4 步连贯动作（除非只剩收尾）；同一技能+同一参数不要连续重复，重复会被运行时判失败。',
            '7) 烧炼的 item_name 必须是原料（raw_iron/beef），不是成品（iron_ingot）；先确认背包有原料。smelt 返回 destination full 表示熔炉槽满：先 clear_furnace 或换熔炉，不要重复 smelt。刚 smelt 完还有成品没取时，先 clear_furnace 等待，不要跑去挖新矿。',
            '8) 严禁作弊、斜杠命令、RCON、/fill、/setblock、/give；只能靠背包和真实方块。',
            '9) 目标完成时 done=true；未完成就给出下一小段可验证步骤。失败会带着真实原因让你重规划。',
            '10) 熔炉/箱子坐标必须来自 scan_area、get_state 或上一步真实结果，不许猜。clear_furnace 传了坐标就只查那一台，坐标不对会直接报错。',
            '11) 有现成插件能更快完成时用 use_plugin，plugin_name 必须来自下面的实时插件列表；不要编造插件名。',
            plannerCatalog(),
            this.pluginText(ctx.goal),
        ].join('\n');
        const user = [
            `模式：${ctx.mode}`,
            `目标：${ctx.goal}`,
            `当前状态：${stateForPrompt(ctx.state)}`,
            ctx.memory ? `记忆：${String(ctx.memory).slice(0, 1200)}` : '',
            ctx.note ? `注意：${ctx.note}` : '',
            (ctx.history || []).length ? '已执行步骤（含参数，勿重复）：' + ctx.history.map(h => `- ${h.skill}(${JSON.stringify(h.args || {})}) ok=${h.ok} ${String(h.reason || '').slice(0, 120)} | 结果:${String(h.result || '').slice(0, 140)}`).join(' | ') : '',
            '请提交下一步计划。',
        ].filter(Boolean).join('\n');
        try {
            const completion = await openai.chat.completions.create({
                model: CFG.model,
                messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
                tools: [planToolSchema()],
                tool_choice: 'auto',
                max_tokens: 1400,
                temperature: 0.2,
                enable_thinking: false,
            });
            const msg = completion.choices?.[0]?.message;
            let args = null;
            const call = (msg?.tool_calls || []).find(c => c?.function?.name === 'submit_plan');
            if (call) {
                try { args = JSON.parse(call.function.arguments || '{}'); } catch {}
            }
            if (!args && msg?.content) {
                const m = String(msg.content).match(/\{[\s\S]*\}/);
                if (m) { try { args = JSON.parse(m[0]); } catch {} }
            }
            if (!args) throw new Error('模型没有返回 submit_plan');
            const steps = Array.isArray(args.steps) ? args.steps.slice(0, 5) : [];
            const cleaned = [];
            for (const s of steps) {
                const skill = SKILLS[s?.skill];
                if (!skill) continue;
                const errs = validateSchema(skill.schema, s.args || {});
                if (errs.length) continue;
                cleaned.push({ skill: s.skill, args: s.args || {}, expect: String(s.expect || '').slice(0, 120) });
            }
            const out = { done: Boolean(args.done), steps: cleaned, summary: String(args.summary || '').slice(0, 180) };
            this.lastPlan = out;
            trace('planner.plan', { mode: ctx.mode, goal: ctx.goal, out });
            log(`[planner] ${ctx.mode}: ${cleaned.map(s => s.skill).join(' -> ') || (out.done ? 'done' : 'empty')}`);
            return out;
        } catch (err) {
            trace('planner.error', { mode: ctx.mode, goal: ctx.goal, error: String(err?.message || err) });
            log(`[planner] error: ${err?.message || err}`);
            throw err;
        }
    }
}

// ---------------------------------------------------------------- dialogue

const DIALOGUE_TOOLS = [
    {
        type: 'function',
        function: {
            name: 'start_task',
            description: '玩家要求做一件具体事情时调用。把目标写成一句可执行的中文（例如：把背包里的32个圆石存进附近箱子）。系统会真的去执行。',
            parameters: {
                type: 'object',
                properties: { goal: { type: 'string', description: '完整、可执行的目标' } },
                required: ['goal'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'stop_task',
            description: '玩家明确要求停止、取消、别干了时调用。',
            parameters: { type: 'object', properties: {} },
        },
    },
    {
        type: 'function',
        function: {
            name: 'get_status',
            description: '玩家询问当前任务、进度、位置、血量时调用。',
            parameters: { type: 'object', properties: {} },
        },
    },
    {
        type: 'function',
        function: {
            name: 'remember_rule',
            description: '玩家纠正你的做法、让你以后按某种方式做时调用（例如“不要隔空挖”“挖完捡起来”“说话别太长”）。规则会写进长期记忆，规划任务时必须遵守。',
            parameters: {
                type: 'object',
                properties: { rule: { type: 'string', description: '一句话规则，保留玩家原意' } },
                required: ['rule'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'write_plugin',
            description: '玩家要求一个现有工具/插件做不到的新能力，或你反复失败需要新插件时调用。会派无头 Claude Code 写纯生存插件并热加载。',
            parameters: {
                type: 'object',
                properties: {
                    plugin_name: { type: 'string', description: '小写英文/下划线，如 auto_fish' },
                    requirement: { type: 'string', description: '具体行为、参数、成功标准；禁止作弊/斜杠命令' },
                },
                required: ['plugin_name', 'requirement'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'fix_self',
            description: '连续多次失败、现有任务逻辑明显卡死时调用，让无头 Claude Code 审计并最小修复 body/插件（有回滚与语法门禁）。',
            parameters: {
                type: 'object',
                properties: { symptom: { type: 'string', description: '具体症状与复现步骤' } },
                required: ['symptom'],
            },
        },
    },
];

function looksLikeAction(message) {
    const m = String(message || '').trim();
    if (!m) return false;
    // Another bot's acknowledgement is not a command: "收到，我这边没在跑任务。" 
    if (/^(收到|好的|好嘞|知道了|明白|没问题|嗯|哦|哈哈)[，,。！! ]/.test(m)) return false;
    if (/[？?]\s*$|吗\s*$|呢\s*$/.test(m)) return false;
    if (/^(别|不要|停|取消|不用|算了)/.test(m)) return false;
    // Comments/observations are not commands: "挖矿还是如此硬核" must stay chat.
    if (/(还是|如此|真的|太|好|哈哈|硬核|累|难|不错|厉害|牛|舒服|爽)/.test(m)) return false;
    if (/^(去|帮我|给我|把|先|快|麻烦|开始|继续|能不能|可以|存一下|存下|清背包|整理|开箱|丢|扔|拿|放|种|收|建|造|修|睡|过来|跟着)/.test(m)) return true;
    // "我要附魔台/给我做个箱子" is a concrete MC request even without a verb prefix.
    // Keep it object-scoped so roleplay like "我要喝茅台" stays chat.
    const mcObject = /(附魔台|工作台|熔炉|箱子|桶|床|门|火把|书架|铁镐|铁剑|钻石镐|镐|剑|斧|锹|锄|盔甲|盾|钓鱼竿|面包|熟肉|农场|房子|基地|仓库|楼梯|栅栏|玻璃|红石|活塞|钻石|黑曜石|铁锭|金锭|煤炭|木头|木板|小麦|甘蔗|纸|书)/;
    const requestPrefix = /^(大肥鱼[啊呀]?[，, ]*)?(我要|我想要|想要|想|需要|帮我|给我|做|造|建|弄|搞)/;
    if (requestPrefix.test(m) && mcObject.test(m)) return true;
    return /(帮我|给我|去把|去帮|先去|快把|麻烦).{0,10}(挖|砍|采|收|种|建|造|做|修|存|丢|扔|开箱|拿|放|打|睡|过来|跟着)/.test(m);
}

// Chat replies should read like one line from a real player, not a paragraph.
const REPLY_MAX = 30;
const SKILL_HINT = {
    goto: '走路', goto_player: '找人', collect: '挖东西', dig: '挖方块', craft: '合成',
    place: '放方块', pickup: '捡东西', chest: '开箱', store: '存东西', smelt: '烧东西',
    clear_furnace: '取炉子', eat: '吃东西', attack: '打架', flee: '跑路', surface: '上岸',
    sleep: '睡觉', terrain: '看地形', scan: '扫地形', toss: '丢东西', equip: '换装备',
};

function clipReply(text, max = REPLY_MAX) {
    const t = String(text || '').replace(/\s+/g, ' ').trim();
    if (!t) return '';
    const chars = Array.from(t);
    if (chars.length <= max) return t;
    const head = chars.slice(0, max).join('');
    const cut = Math.max(head.lastIndexOf('。'), head.lastIndexOf('！'), head.lastIndexOf('？'), head.lastIndexOf('，'), head.lastIndexOf('；'));
    if (cut >= 8) return head.slice(0, cut + 1);
    return head.slice(0, max - 1) + '…';
}

class Dialogue {
    constructor({ onGoal, onStop, onStatus }) {
        this.onGoal = onGoal;
        this.onStop = onStop;
        this.onStatus = onStatus;
        this.busy = false;
        this.queue = [];
    }

    async say(text) {
        const clean = String(text || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 160);
        if (!clean) return '';
        // Chat sending is independent of movement/digging; do not queue behind a 55s task.
        await body.rpc('tools/call', { name: 'chat', arguments: { message: clean } }, { timeoutMs: 8000 });
        return clean;
    }

    statusText(state) {
        const status = this.onStatus?.() || {};
        const p = pos(state);
        return clipReply(statusLine({
            state,
            task: status.task,
            lastStep: status.lastStep,
            skillHint: (s) => SKILL_HINT[s] || '干活',
            where: `${Math.round(p.x)},${Math.round(p.y)},${Math.round(p.z)}`,
        }));
    }

    whyText(state) {
        const status = this.onStatus?.() || {};
        return clipReply(whyLine({
            task: status.task,
            lastStep: status.lastStep,
            skillHint: (s) => SKILL_HINT[s] || '干活',
        }), 60);
    }

    async reply(sender, message, state, { fromBridge = false } = {}) {
        const msg = String(message || '').trim();
        if (!msg) return { text: '', action: 'none' };
        const intent = classifyChat(msg);
        if (intent.stop) {
            await this.onStop?.('player stop');
            return { text: '好，停了。', action: 'stop' };
        }
        // Status/why questions are answered from the runner's real state, never
        // from the LLM's imagination, and never wait behind a task step.
        if (intent.status) return { text: this.statusText(state), action: 'status' };
        if (intent.why) return { text: this.whyText(state), action: 'why' };
        if (intent.corrective && !/(改成|换成|去|继续|先)/.test(msg)) {
            const rule = correctiveRule(sender, msg);
            memory.remember({ category: 'rule', content: rule, player: sender, importance: 9 });
            trace('chat.feedback', { sender, message: msg.slice(0, 160), rule });
            return { text: '记住了，按你说的来。', action: 'rule' };
        }
        // Urgent commands bypass the dialogue queue: the player asked for it now,
        // not after the current LLM turn. Safety still preempts the body at 100.
        let urgentGoal = intent.urgent ? stripUrgency(msg) : '';
        if (urgentGoal) {
            if (/^(过来|来我|来这|跟我)/.test(urgentGoal)) urgentGoal = `走到玩家 ${sender} 身边`;
            else if (/(回来|回家)/.test(urgentGoal)) urgentGoal = '回到基地待命';
            else if (/(上来|上去|到地面|出水)/.test(urgentGoal)) urgentGoal = '回到地表';
            else if (/(吃饭|吃东西|吃点)/.test(urgentGoal)) urgentGoal = '吃点东西';
        }
        if (intent.urgent && urgentGoal && (looksLikeAction(urgentGoal) || /^(走到玩家|回到|吃点东西)/.test(urgentGoal))) {
            await this.onGoal?.(urgentGoal, sender, { urgent: true });
            return { text: '马上。', action: 'goal' };
        }
        if (intent.urgent && !looksLikeAction(urgentGoal || msg)) {
            return { text: '在，马上。', action: 'chat' };
        }
        // "好，我过来。" is someone else's plan, not an order to us.
        if (/(过来|来我|来这|跟我)/.test(msg) && !/(我|俺)(就|先|马上|这就)?(过去|过来)/.test(msg)) {
            if (fromBridge) return { text: 'QQ 里够不着，游戏里叫我。', action: 'none' };
            await this.onGoal?.(`走到玩家 ${sender} 身边`, sender);
            return { text: '好，我过来。', action: 'goal' };
        }
        const status = this.onStatus?.() || {};
        const busy = Boolean(status.task && status.task.status !== 'idle');
        const explicitReplace = /(改成|换成|先做|先别|取消|停止|别做|改目标|目标[:：]|过来|停下)/.test(msg) || intent.urgent;
        const allowStart = !busy || explicitReplace;
        if (this.busy) {
            if (this.queue.length >= 4) return { text: '', action: 'none' };
            return new Promise(resolve => this.queue.push({ sender, msg, fromBridge, state, resolve }));
        }
        this.busy = true;
        try {
            return await this.llmReply(sender, msg, state, { allowStart, busy, status });
        } finally {
            this.busy = false;
            const next = this.queue.shift();
            if (next) {
                this.reply(next.sender, next.msg, next.state, { fromBridge: next.fromBridge })
                    .then(next.resolve).catch(() => next.resolve({ text: '', action: 'none' }));
            }
        }
    }

    async llmReply(sender, message, state, { allowStart = true, busy = false, status = null } = {}) {
        const statusObj = status || this.onStatus?.() || {};
        const taskLine = statusObj.task && statusObj.task.status !== 'idle'
            ? `当前任务：${String(statusObj.task.goal || '').slice(0, 80)}（${statusObj.task.status}，第 ${(statusObj.task.cursor || 0) + 1}/${statusObj.task.planLength || 1} 步）`
            : '当前没有任务。';
        const lastStep = statusObj.lastStep;
        const lastLine = lastStep
            ? `上一步结果：${lastStep.skill} ${lastStep.ok ? '成功' : '失败'}${lastStep.reason ? `（${String(lastStep.reason).slice(0, 60)}）` : ''}`
            : '';
        const rules = memory.getPlayerRules?.(6) || [];
        const ruleLine = rules.length ? `玩家定过的规矩（必须遵守）：${rules.map(r => String(r.content).slice(0, 60)).join('；')}` : '';
        const recent = memory.getRecentDialogues(6).map(d => `${d.player}: ${d.player_msg} -> ${d.bot_reply}`).join('\n');
        const system = [
            '你是 Minecraft 玩家 DaFeiYu（大肥鱼），有完整的身体和工具（通过 MCP body 执行）。',
            '你能开箱子、存/取物、丢东西、采集、合成、放置、战斗、睡觉、走路。',
            '只有玩家明确要求你去做一件事时，才调用 start_task；评价、感慨、陈述（例如“挖矿还是如此硬核”）不要调用工具，正常聊天。',
            '玩家说“我要附魔台/帮我做个箱子/给我弄把铁镐/先把手头的矿挖完”这类具体 MC 请求，就是明确任务，必须调用 start_task，不要只回“嗯，我在”。',
            '玩家说“先做手头的 X/继续 X”时，start_task 的 goal 直接写“继续X”，不要改去做别的事；不确定就调 get_status 看当前任务。',
            '只根据最后一条玩家消息判断要不要 start_task；最近对话只是上下文，里面的旧指令不能重复执行。',
            '玩家纠正你的做法（例如“不要隔空挖”“挖完捡起来”“说话短点”）时，必须调用 remember_rule 记下来，并立刻按新规矩做。',
            '玩家让你写新插件/修自己，或现有技能反复失败且确实缺能力时，用 write_plugin/fix_self；派发后只能说“在写了”，插件没出现在列表前不许说能用。',
            '不要回答“我没有手/我发不出去/我做不到”。玩家明确说停/取消时才调用 stop_task。',
            '说话像游戏公屏里的老玩家：简体中文，一句话，最多30个字；不复述任务目标，不列清单，不说 AI 腔。',
            '只能说事实：上一步失败就说失败，任务在跑就说在跑；没看到成功结果，绝不许说“放好了/挖到了/存好了”。',
            `当前状态：${compactState(state)}`,
            taskLine,
            lastLine,
            ruleLine,
            busy ? '当前已有任务：玩家没有明确说“改成/先做/取消/停止”时，不要调用 start_task；先正常聊天。' : '',
            recent ? `最近对话：\n${recent}` : '',
        ].filter(Boolean).join('\n');
        try {
            const completion = await openai.chat.completions.create({
                model: CFG.model,
                messages: [{ role: 'system', content: system }, { role: 'user', content: `${sender} 说：${message}` }],
                tools: allowStart ? DIALOGUE_TOOLS : DIALOGUE_TOOLS.filter(t => t.function.name !== 'start_task'),
                tool_choice: 'auto',
                max_tokens: 300,
                temperature: 0.6,
                enable_thinking: false,
            });
            const msg = completion.choices?.[0]?.message;
            const call = (msg?.tool_calls || [])[0];
            if (call?.function?.name) {
                let args = {};
                try { args = JSON.parse(call.function.arguments || '{}'); } catch {}
                if (call.function.name === 'start_task' && args.goal) {
                    if (!allowStart) {
                        return { text: '手上有活，要换就说“改成…”。', action: 'none' };
                    }
                    const goal = String(args.goal).trim().slice(0, 300);
                    await this.onGoal?.(goal, sender);
                    return { text: '行，这就去。', action: 'goal' };
                }
                if (call.function.name === 'stop_task') {
                    await this.onStop?.('player stop');
                    return { text: '好，停了。', action: 'stop' };
                }
                if (call.function.name === 'get_status') {
                    return { text: this.statusText(state), action: 'status' };
                }
                if (call.function.name === 'remember_rule' && args.rule) {
                    memory.remember({ category: 'rule', content: String(args.rule).slice(0, 160), player: sender, importance: 9 });
                    return { text: '记住了。', action: 'rule' };
                }
                if (call.function.name === 'write_plugin' && args.plugin_name && args.requirement) {
                    const pluginName = String(args.plugin_name).toLowerCase().replace(/[^a-z0-9_-]/g, '_').slice(0, 32);
                    const res = await body.call('forge_plugin', {
                        plugin_name: pluginName,
                        requirement: String(args.requirement).slice(0, 500),
                    }, { timeoutMs: 20000 });
                    trace('self.forge', { pluginName, requirement: String(args.requirement).slice(0, 200), result: String(res.text || '').slice(0, 160) });
                    return { text: /已派发/.test(String(res.text || '')) ? '好，我写个插件，写完告诉你。' : '插件没派出去。', action: 'plugin' };
                }
                if (call.function.name === 'fix_self' && args.symptom) {
                    const res = await body.call('request_claude_fix', { symptom: String(args.symptom).slice(0, 300) }, { timeoutMs: 20000 });
                    trace('self.fix', { symptom: String(args.symptom).slice(0, 200), result: String(res.text || '').slice(0, 160) });
                    return { text: /已异步派发/.test(String(res.text || '')) ? '好，我让无头 Claude 查一下。' : '排障没派出去。', action: 'fix' };
                }
            }
            let text = String(msg?.content || '').trim();
            if (text.includes('</think>')) text = text.split('</think>').pop().trim();
            text = text.replace(/```[\s\S]*?```/g, '').replace(/<[^>]{0,120}>/g, '').replace(/\s+/g, ' ').trim();
            if (allowStart && looksLikeAction(message)) {
                await this.onGoal?.(message, sender);
                return { text: '行，这就去。', action: 'goal' };
            }
            if (!allowStart && looksLikeAction(message)) {
                return { text: '手上有活，要换就说“改成…”。', action: 'none' };
            }
            if (!text || /调用失败|context length|brain disconnected/i.test(text)) {
                if (allowStart && looksLikeAction(message)) {
                    await this.onGoal?.(message, sender);
                    return { text: '行，这就去。', action: 'goal' };
                }
                return { text: '刚卡了一下，再说一遍？', action: 'chat' };
            }
            return { text: clipReply(text), action: 'chat' };
        } catch (err) {
            log(`[dialogue] error: ${err?.message || err}`);
            if (allowStart && looksLikeAction(message)) {
                await this.onGoal?.(message, sender).catch(() => {});
                return { text: '行，这就去。', action: 'goal' };
            }
            return { text: '刚卡了一下，再说一遍？', action: 'chat' };
        }
    }
}

// ---------------------------------------------------------------- safety

class SafetyMonitor {
    constructor() {
        this.timer = null;
        this.last = { eat: 0, surface: 0, flee: 0, attack: 0, defend: 0 };
        this.dead = false;
        this.deadSince = 0;
        this.safetyBusy = false;
        this.lastHazard = '';
        this.eatBlockedUntil = 0;
    }

    start() {
        this.timer = setInterval(() => this.tick().catch(err => log(`[safety] tick error: ${err?.message || err}`)), 1200);
        this.timer.unref?.();
    }

    stop() {
        if (this.timer) clearInterval(this.timer);
        this.timer = null;
    }

    onDeath() {
        this.dead = true;
        this.deadSince = Date.now();
        runner.pause('death');
        trace('safety.death', {});
        log('[safety] death detected; task paused');
    }

    onSpawn() {
        if (!this.dead) return;
        this.dead = false;
        trace('safety.spawn', {});
        log('[safety] respawned; will resume task in 5s');
        setTimeout(async () => {
            if (this.dead || runner.task?.status !== 'paused' || runner.pauseReason !== 'death') return;
            let st = null;
            try { st = await body.getState({ fresh: true }); } catch {}
            if (st?.env?.inWater) {
                log('[safety] respawned in water; keeping task paused until safety clears');
                return;
            }
            runner.resume('respawn');
        }, 5000);
    }

    async tick() {
        if (this.safetyBusy) return;
        let state;
        try { state = await body.getState({ fresh: true }); } catch { return; }
        if (!state?.connected) return;
        if (this.dead) {
            if (Number(state.health || 0) > 0 && Date.now() - this.deadSince > 5000) {
                this.dead = false;
                trace('safety.auto_respawn', {});
                log('[safety] stale death flag cleared by live state');
                if (runner.task?.status === 'paused' && runner.pauseReason === 'death') runner.resume('auto respawn');
            } else {
                return;
            }
        }
        const hp = Number(state.health || 20);
        const food = Number(state.food || 20);
        const oxygen = Number(state.env?.oxygen || 20);
        const inWater = Boolean(state.env?.inWater);
        const hostile = nearestHostile(state);
        const now = Date.now();
        const recent = (state.recentEvents || []).join(' ');
        const attacker = (recent.match(/来源[:：]([A-Za-z0-9_]{3,16})/) || [])[1] || '';
        const underAttack = Boolean(attacker) && hostile && hostile.dist <= 12;
        const canSurface = inWater && oxygen < 14 && now - this.last.surface > 10000;
        const canFlee = (underAttack || (hostile && hostile.dist <= 8)) && (hp <= 16 || food <= 6) && now - this.last.flee > 10000;
        const hostilesNear = hostiles(state).filter(e => Number(e.dist) <= 6);
        const canDefend = hostile && hostile.dist <= 4 && hostile.name !== 'creeper'
            && hp >= 14 && hostilesNear.length <= 2 && now - this.last.defend > 15000;
        const canEat = food < 20 && now > this.eatBlockedUntil && (food <= 6 || hp <= 10) && now - this.last.eat > 8000;

        let hazard = '';
        if (canSurface) hazard = 'surface';
        // Hurt first: eat, then run. Fighting at low HP is how it died twice.
        else if (canEat) hazard = 'eat';
        else if (canFlee && hp <= 14) hazard = 'flee';
        else if (canDefend) hazard = 'defend';
        else if (canFlee) hazard = 'flee';

        if (hazard) {
            this.lastHazard = hazard;
            await this.act(hazard, state);
            return;
        }
        if (runner.paused && /^(safety|death)/.test(String(runner.pauseReason || ''))) {
            runner.resume('safety cleared');
        }
        this.lastHazard = '';
    }

    async act(kind, state) {
        this.safetyBusy = true;
        const wasPaused = runner.paused;
        if (!wasPaused) runner.pause(`safety:${kind}`);
        try {
            if (kind === 'eat') {
                this.last.eat = Date.now();
                const foodName = ['cooked_beef', 'cooked_porkchop', 'bread', 'apple', 'carrot', 'potato', 'beetroot', 'beef', 'mutton']
                    .find(f => inventoryCount(state, f) > 0);
                const res = await bus.run('eat_food', foodName ? { food_name: foodName } : {}, { priority: 100, timeoutMs: 30000 });
                const text = String(res.text || '');
                if (/Food is full|饱食度.*满/i.test(text)) this.eatBlockedUntil = Date.now() + 60000;
                log(`[safety] eat: ${text.slice(0, 100)}`);
                trace('safety.act', { kind, foodName, result: text.slice(0, 200) });
            } else if (kind === 'surface') {
                this.last.surface = Date.now();
                const res = await bus.run('go_to_surface', {}, { priority: 100, timeoutMs: 30000 });
                log(`[safety] surface: ${String(res.text || '').slice(0, 100)}`);
                trace('safety.act', { kind, result: String(res.text || '').slice(0, 200) });
                // If we surfaced but are still in water, go to the nearest dry land.
                // move_away(16) can swim further out to sea, so prefer the body's land search.
                const st = await body.getState({ fresh: true }).catch(() => null);
                if (st?.env?.inWater) {
                    const useLand = body.hasTool('go_to_land');
                    const mv = await bus.run(
                        useLand ? 'go_to_land' : 'move_away',
                        useLand ? { radius: 64 } : { distance: 16 },
                        { priority: 100, timeoutMs: 45000 },
                    );
                    log(`[safety] surface->land: ${String(mv.text || '').slice(0, 100)}`);
                    trace('safety.act', { kind: 'surface_land', result: String(mv.text || '').slice(0, 200) });
                }
            } else if (kind === 'flee') {
                this.last.flee = Date.now();
                let res = await bus.run('move_away', { distance: 18 }, { priority: 100, timeoutMs: 25000 });
                let text = String(res.text || '');
                if (/goal was changed|异常|失败/i.test(text)) {
                    await new Promise(r => setTimeout(r, 400));
                    res = await bus.run('move_away', { distance: 18 }, { priority: 100, timeoutMs: 20000 });
                    text = String(res.text || '');
                }
                log(`[safety] flee: ${text.slice(0, 100)}`);
                trace('safety.act', { kind, result: text.slice(0, 200) });
            } else if (kind === 'defend') {
                this.last.defend = Date.now();
                const res = await bus.run('defend_self', { range: 9 }, { priority: 100, timeoutMs: 30000 });
                log(`[safety] defend: ${String(res.text || '').slice(0, 100)}`);
                trace('safety.act', { kind, result: String(res.text || '').slice(0, 200) });
            }
        } catch (err) {
            log(`[safety] action ${kind} failed: ${err?.message || err}`);
        } finally {
            this.safetyBusy = false;
        }
    }
}

// ---------------------------------------------------------------- wiring

const pluginStats = new PluginStats(path.join(CFG.stateDir, 'plugin_stats.json'));
let pluginCatalog = [];

async function refreshPluginCatalog() {
    try {
        const res = await body.call('list_plugins', {}, { timeoutMs: 8000 });
        pluginCatalog = parsePluginList(res.text);
        log(`[plugins] catalog=${pluginCatalog.length}: ${pluginCatalog.map(p => p.name).join(', ')}`);
    } catch (err) {
        log(`[plugins] list failed: ${err?.message || err}`);
    }
}

const basePlanner = new Planner({
    pluginText: (goal) => pluginPrompt(rankPlugins(goal, pluginCatalog, pluginStats.data, 5)),
});
const claudePlanner = CFG.campaignClaude
    ? new ClaudeCodePlanner({ log, trace })
    : null;
const planner = {
    lastPlan: null,
    async next(ctx) {
        const campaignTask = String(ctx.task?.owner || '').startsWith('campaign:');
        if (claudePlanner && (CFG.claudePlannerAll || campaignTask)) {
            try {
                const out = await claudePlanner.next(ctx);
                this.lastPlan = out;
                return out;
            } catch (err) {
                log(`[claude] plan failed (${campaignTask ? 'campaign' : 'task'}), fallback: ${String(err?.message || err).slice(0, 160)}`);
                trace('claude.error', { goal: ctx.goal, error: String(err?.message || err).slice(0, 240) });
            }
        }
        const out = await basePlanner.next(ctx);
        this.lastPlan = out;
        return out;
    },
};
if (claudePlanner) log(`[brain-v7] planner=claude-code all=${CFG.claudePlannerAll}`);
const safety = new SafetyMonitor();
let chatBusy = false;
const chatQueue = [];
let lastChatReply = '';

let scheduler;
const campaign = CFG.survivalCampaign
    ? new SurvivalCampaign({ stateDir: CFG.stateDir, log, trace })
    : null;
const runner = new TaskRunner({
    body, bus, planner, memory, trace,
    stateDir: CFG.stateDir,
    log,
    onPluginResult: (name, ok, reason) => pluginStats.record(name, ok, reason),
    onTaskEnd: (info) => { scheduler?.onTaskEnd(info); campaign?.onTaskEnd(info); },
    onNotify: async (text) => {
        const state = await body.getState().catch(() => null);
        if (state?.onlineHumans?.length) {
            try { await bus.run('chat', { message: String(text).slice(0, 160) }, { priority: 40, timeoutMs: 10000 }); } catch {}
        }
        const failed = /^任务失败|失败：/.test(String(text));
        memory.remember({
            category: failed ? 'lesson' : 'task',
            content: String(text).slice(0, 200),
            importance: failed ? 8 : 6,
        });
        if (failed) trace('self.learn', { lesson: String(text).slice(0, 200) });
    },
});

const dialogue = new Dialogue({
    onGoal: async (goal, owner) => {
        await scheduler.playerGoal(goal, owner);
    },
    onStop: async (reason) => {
        await scheduler.playerStop(reason);
    },
    onStatus: () => ({ task: runner.status, lastStep: runner.lastStep, memory: memory.getStats(), schedule: scheduler.status() }),
});

scheduler = new PriorityScheduler({ runner, body, trace, log, stateDir: CFG.stateDir });

let campaignTimer = null;

/**
 * Background campaign tick. It only starts a goal when the body is idle and no
 * player task or due chore is waiting. TaskRunner does the 1-5 step planning;
 * the campaign supplies the long-horizon milestone and persists its cursor.
 */
async function campaignTick() {
    if (!campaign || !CFG.survivalCampaign) return;
    const state = body.lastState || await body.getState({ fresh: true }).catch(() => null);
    if (!state?.connected) return;
    // Observe even while a chore is running so first-night/tech milestones can
    // close from real state without waiting for the task to end.
    campaign.observe(state);
    if (scheduler.playerActive || scheduler.pausedByPlayer || scheduler.starting) return;
    // Peek first so a higher-priority chore can still run. Campaign urgency is
    // on the same scale as scheduler job priority (higher wins).
    const peek = campaign.nextGoal(state, { commit: false });
    if (!peek) return;
    if (runner.busy) {
        const owner = String(runner.task?.owner || '');
        if (owner.startsWith('campaign:')) {
            const id = owner.slice('campaign:'.length);
            // A milestone can close while its short task is still waiting
            // (e.g. first_night closes at dawn). Cancel that stale task so it
            // cannot block the next milestone for minutes.
            if (campaign.isDone(id)) {
                log(`[campaign] cancel stale task for completed milestone ${id}`);
                await runner.cancel(`campaign milestone ${id} already done`);
            }
            return;
        }
        // A background chore may have started just before this tick. If the
        // campaign has a more urgent short goal, replace it instead of waiting
        // for a chore that can run for many minutes. Player tasks and safety
        // pauses are never touched.
        if (!owner.startsWith('schedule:')) return;
        const job = CFG.scheduleEnabled
            ? scheduler.job(owner.slice('schedule:'.length))
            : null;
        if (!job || Number(job.priority || 0) >= Number(peek.urgency || 0)) return;
        log(`[campaign] preempt ${job.id} (p${job.priority}) with ${peek.id} (u${peek.urgency})`);
    } else {
        const job = CFG.scheduleEnabled ? scheduler.pick(state) : null;
        if (job && Number(job.priority || 0) > Number(peek.urgency || 0)) return;
    }
    const goal = campaign.nextGoal(state);
    if (!goal) return;
    trace('campaign.goal', { id: goal.id, goal: goal.goal.slice(0, 160) });
    log(`[campaign] start ${goal.id}: ${goal.goal.slice(0, 80)}`);
    await runner.start(goal.goal, `campaign:${goal.id}`);
}

function startCampaignLoop() {
    if (!campaign || campaignTimer) return;
    campaignTimer = setInterval(() => {
        campaignTick().catch(err => log(`[campaign] tick: ${err?.message || err}`));
    }, 10000);
    campaignTimer.unref?.();
}

async function chatState() {
    // Safety refreshes state every 1.2s; reuse it for status/urgent questions so
    // "在干嘛/马上" answers immediately instead of waiting for a fresh round trip.
    if (body.lastState && Date.now() - body.lastStateAt < 5000) return body.lastState;
    return body.getState({ fresh: true });
}

async function handleChat(sender, message, { fromBridge = false } = {}) {
    const name = String(sender || '').trim();
    const msg = String(message || '').trim();
    if (!name || !msg || IGNORED_SENDERS.has(name)) return [];
    const intent = classifyChat(msg);
    trace('chat.intent', { sender: name, message: msg.slice(0, 160), intent });
    // Urgent commands do not wait behind another player's LLM turn. Dialogue
    // still routes them through the deterministic urgent branch.
    if (intent.urgent) {
        const state = await chatState();
        if (!state?.connected) return ['（大肥鱼当前还没连上 MC 服务器）'];
        const out = await dialogue.reply(name, msg, state, { fromBridge });
        if (!out.text) return [];
        if (!fromBridge) await dialogue.say(out.text).catch(() => {});
        lastChatReply = out.text;
        memory.recordDialogue(name, msg, out.text);
        trace('chat.answer', { sender: name, intent, action: out.action, text: out.text.slice(0, 160) });
        return [out.text];
    }
    if (chatBusy) {
        if (chatQueue.length >= 4) return [];
        return new Promise(resolve => chatQueue.push({ name, msg, fromBridge, resolve }));
    }
    chatBusy = true;
    try {
        const state = await chatState();
        if (!state?.connected) return ['（大肥鱼当前还没连上 MC 服务器）'];
        const out = await dialogue.reply(name, msg, state, { fromBridge });
        if (!out.text) return [];
        if (!fromBridge) {
            await dialogue.say(out.text).catch(() => {});
        }
        lastChatReply = out.text;
        memory.recordDialogue(name, msg, out.text);
        trace('chat.answer', { sender: name, intent, action: out.action, text: out.text.slice(0, 160) });
        return [out.text];
    } catch (err) {
        log(`[chat] error: ${err?.message || err}`);
        return [];
    } finally {
        chatBusy = false;
        const next = chatQueue.shift();
        if (next) {
            handleChat(next.name, next.msg, { fromBridge: next.fromBridge })
                .then(next.resolve).catch(() => next.resolve([]));
        }
    }
}

// ---------------------------------------------------------------- HTTP

function readBody(req) {
    return new Promise((resolve, reject) => {
        let data = '';
        req.on('data', c => { data += c; if (data.length > 65536) { reject(new Error('too large')); req.destroy(); } });
        req.on('end', () => resolve(data));
        req.on('error', reject);
    });
}

const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const send = (code, obj) => {
        res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(obj));
    };
    try {
        if (req.method === 'GET' && url.pathname === '/health') {
            return send(200, { ok: true, body: CFG.bodyUrl, model: CFG.model });
        }
        if (req.method === 'GET' && url.pathname === '/status') {
            return send(200, {
                ok: true,
                busy: runner.busy,
                chatBusy,
                task: runner.status,
                safety: { dead: safety.dead, lastHazard: safety.lastHazard },
                schedule: scheduler.status(),
                campaign: campaign?.status(body.lastState || null) || null,
                model: CFG.model,
                lastChatReply,
                memory: memory.getStats(),
                tools: body.tools.length,
            });
        }
        if (req.method === 'GET' && url.pathname === '/dashboard') {
            let state = null;
            try { state = await body.getState({ fresh: true }); } catch {}
            return send(200, {
                ok: true,
                serverTime: new Date().toISOString(),
                model: CFG.model,
                task: runner.status,
                safety: { dead: safety.dead, lastHazard: safety.lastHazard },
                schedule: scheduler.status(),
                campaign: campaign?.status(state || body.lastState || null) || null,
                planner: planner.lastPlan,
                state: state || {},
                memory: memory.getStats(),
                recentDialogues: memory.getRecentDialogues(8),
            });
        }
        if (req.method === 'GET' && url.pathname === '/schedule') {
            return send(200, { ok: true, ...scheduler.status() });
        }
        if (req.method === 'GET' && url.pathname === '/campaign') {
            return send(200, {
                ok: true,
                enabled: Boolean(campaign),
                ...(campaign ? campaign.status(body.lastState || null) : {}),
            });
        }
        if (req.method === 'POST' && url.pathname === '/campaign/ensure') {
            await campaignTick();
            return send(200, {
                ok: true,
                busy: runner.busy,
                task: runner.task ? { owner: runner.task.owner, goal: runner.task.goal, status: runner.task.status } : null,
                campaign: campaign ? campaign.status(body.lastState || null) : null,
            });
        }
        if (req.method === 'GET' && url.pathname === '/trace') {
            const n = Math.max(1, Math.min(200, Number(url.searchParams.get('n') || 50)));
            try {
                const lines = fs.readFileSync(CFG.logFile, 'utf8').trim().split('\n').slice(-n);
                return send(200, { ok: true, lines: lines.map(l => { try { return JSON.parse(l); } catch { return l; } }) });
            } catch {
                return send(200, { ok: true, lines: [] });
            }
        }
        if (req.method === 'POST' && url.pathname === '/say') {
            const bodyJson = JSON.parse((await readBody(req)) || '{}');
            const replies = await handleChat(bodyJson.from || '玩家', bodyJson.message || '', { fromBridge: true });
            return send(200, { ok: true, replies });
        }
        if (req.method === 'POST' && url.pathname === '/goal') {
            const bodyJson = JSON.parse((await readBody(req)) || '{}');
            const goal = String(bodyJson.goal || '').trim();
            if (!goal) return send(400, { ok: false, error: 'goal required' });
            const task = await scheduler.playerGoal(goal, bodyJson.owner || 'player');
            return send(200, { ok: true, task: task && { id: task.id, goal: task.goal } });
        }
        if (req.method === 'POST' && url.pathname === '/stop') {
            await scheduler.playerStop('player stop');
            return send(200, { ok: true });
        }
        return send(404, { ok: false, error: 'not found' });
    } catch (err) {
        return send(500, { ok: false, error: String(err?.message || err) });
    }
});

server.on('error', (err) => {
    log(`[brain-v7] http error: ${err?.message || err}`);
});

// ---------------------------------------------------------------- events & boot

async function subscribeEvents() {
    await body.events((event, data) => {
        if (event === 'chat') {
            const sender = String(data.sender || '').trim();
            const message = String(data.message || '').trim();
            if (!sender || !message || sender === CFG.username) return;
            trace('event.chat', { sender, message: message.slice(0, 160) });
            handleChat(sender, message, { fromBridge: false }).catch(() => {});
        } else if (event === 'death') {
            safety.onDeath();
            campaign?.onDeath();
            memory.remember({ category: 'death', content: `死亡于 ${JSON.stringify(data.pos || {})}`, importance: 6 });
        } else if (event === 'spawn' || event === 'hello') {
            safety.onSpawn();
        } else if (event === 'hurt') {
            trace('event.hurt', { data });
        } else if (event === 'plugin_ready') {
            trace('event.plugin_ready', { name: data.name, version: data.version });
        }
    });
}

async function boot() {
    log(`[brain-v7] boot model=${CFG.model} body=${CFG.bodyUrl} port=${CFG.port}`);
    await body.init();
    await refreshPluginCatalog();
    const required = ['get_state', 'chat', 'stop_action', 'eat_food', 'go_to_surface', 'go_to_position',
        'collect_blocks', 'craft_item', 'place_block', 'dig_block', 'chest_action', 'sleep_in_bed', 'move_away',
        'list_plugins', 'use_plugin'];
    const missing = required.filter(t => !body.hasTool(t));
    if (missing.length) log(`[brain-v7] WARNING missing body tools: ${missing.join(', ')}`);
    log(`[brain-v7] body tools=${body.tools.length}; memory=${JSON.stringify(memory.getStats())}`);

    const loaded = runner.load();
    if (loaded && ['running', 'paused', 'blocked'].includes(loaded.status)) {
        log(`[brain-v7] resume checkpoint ${loaded.id}: ${loaded.goal.slice(0, 80)}`);
        runner.task = loaded;
        runner.paused = false;
        runner.task.status = 'running';
        runner.run().catch(err => log(`[brain-v7] resume error: ${err?.message || err}`));
    } else {
        const goal = memory.getActiveGoal();
        if (CFG.autoResume && goal?.goal) {
            log(`[brain-v7] auto-resume active goal: ${String(goal.goal).slice(0, 80)}`);
            setTimeout(() => runner.start(goal.goal, goal.owner || 'autonomous').catch(err => log(`[brain-v7] auto start error: ${err?.message || err}`)), 2000);
        }
    }

    safety.start();
    if (CFG.scheduleEnabled) scheduler.start();
    startCampaignLoop();
    server.listen(CFG.port, '127.0.0.1', () => log(`[brain-v7] HTTP on 127.0.0.1:${CFG.port}`));
    subscribeEvents().catch(err => log(`[brain-v7] events error: ${err?.message || err}`));
}

process.on('SIGTERM', () => {
    log('[brain-v7] SIGTERM');
    try { runner.save(); } catch {}
    safety.stop();
    scheduler.stop();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
});

boot().catch(err => {
    console.error('[brain-v7] fatal:', err);
    process.exit(1);
});
