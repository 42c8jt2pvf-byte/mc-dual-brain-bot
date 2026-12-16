// The "team" layer: one orchestrator, several specialists.
//
// This is deliberately not a second process. The dialogue, vision, planning and execution
// specialists are model calls made through the existing gateway inside the bot process. The
// orchestrator only spends a specialist call when the turn needs it:
//   - chat-only message      -> dialogue model only
//   - simple action          -> executor model only (with the local hand scan)
//   - complex build/explore  -> planner + optional vision + executor
//   - self-prompting         -> executor each step, planner every N steps, vision every M steps

import { scanSurroundings, formatSurroundings } from '../vision/lightweight_view.js';

const TASK_VERB = /(砍|挖|采|收集|捡|建|搭|盖|造|跟|追|攻击|杀|打|合成|种|收|喂|钓|烧|炼|修|补|装|拆|移|清|铺|填|探索|睡|起床|使用|停|别动|站住|继续|开始|过来|回家|回去|回来|出来|出去|上来|挖开|给我|帮我|别|不要|不用|放弃|取消|算了|拿|丢|扔|穿|戴|装备|吃|喝|跑|逃|找|去|走|来|跳|干活|行动|执行)/;
const TASK_NOUN = /(木头|原木|石头|圆石|矿|铁|煤|钻石|房子|小屋|家|基地|农场|田|小麦|箱子|工作台|熔炉|床|门|火把|工具|剑|镐|斧|铲|盔甲|食物|面包|肉|树|草|花|水|岩浆|怪|僵尸|骷髅|苦力怕)/;
const BUILD = /(建|搭|盖|造|房子|小屋|家|基地|农场|田|墙|屋顶|门|窗|地板|楼梯|桥|装修|布局)/;
const PLAN = /(规划|计划|路线|步骤|怎么建|如何建|方案|长期|远征|探索|矿洞)/;
const VISION = /(看|看见|前面|前方|周围|附近|水下|水里|岩浆|悬崖|卡住|地形|障碍|怪物|敌对|危险)/;
const CHAT_ONLY = /^(你好|您好|在吗|你是谁|你叫什么|你在哪|你在干什么|你在做什么|你怎么样|谢谢|谢了|晚安|早安|早上好|中午好|晚上好|哈哈|厉害|爱你|喜欢你|吃了吗|几岁|大肥鱼好)/;

function normalize(text) {
    return String(text || '').replace(/\s+/g, ' ').trim().slice(0, 500);
}

function stripCommandBlocks(text) {
    return String(text || '')
        .replace(/```command[\s\S]*?```/gi, ' ')
        .replace(/```[\s\S]*?```/g, ' ')
        .replace(/<[^>]{0,200}>/g, ' ')
        .replace(/<｜｜DSML｜｜>/gi, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

export class Coordinator {
    constructor(agent) {
        this.agent = agent;
        this.directive = '';
        this.useExecutor = false;
        this.step = 0;
        this.turn = 0;
        this.plan = '';
        this.planAt = 0;
        this.planKey = '';
        this.lastVision = '';
        this.lastVisionAt = 0;
        this.lastIntent = 'idle';
        this.stats = { turns: 0, chats: 0, actions: 0, plans: 0, visions: 0, errors: 0, ms: 0 };
    }

    endTurn() {
        this.directive = '';
        this.useExecutor = false;
    }

    async beforeTurn({ source, message, selfPrompt = false }) {
        const started = Date.now();
        this.turn++;
        this.step++;
        this.directive = '';
        this.useExecutor = false;

        try {
            const text = normalize(message);
            const task = TASK_VERB.test(text) || TASK_NOUN.test(text);
            const visionQuestion = VISION.test(text) && !CHAT_ONLY.test(text);
            const chatOnly = !selfPrompt && !task && !visionQuestion;

            if (chatOnly) {
                this.lastIntent = 'chat';
                this.stats.chats++;
                const reply = await this.chat(source, text);
                return { kind: 'chat', reply: reply || '嗯，我在。' };
            }

            this.lastIntent = 'action';
            this.stats.actions++;
            this.useExecutor = true;
            await this.action({ source, message: text, selfPrompt });
            return { kind: 'action', directive: this.directive, useExecutor: true };
        } catch (err) {
            this.stats.errors++;
            console.warn('Team coordinator failed, falling back to single-agent turn:', err?.message || err);
            return { kind: 'action', directive: '' };
        } finally {
            this.stats.turns++;
            this.stats.ms += Date.now() - started;
            console.log(`[team] intent=${this.lastIntent} step=${this.step} calls=${this.stats.plans + this.stats.visions} total=${this.stats.turns}`);
        }
    }

    async chat(source, message) {
        const history = this.agent.history?.getHistory?.() || [];
        const recent = history.slice(-6, -1)
            .map(m => `${m.role}: ${String(m.content).slice(0, 180)}`)
            .join('\n');
        const memory = String(this.agent.history?.memory || '').slice(0, 500);
        const prompt = [
            '你是 Minecraft 玩家 DaFeiYu 的“对话脑”，只负责聊天，不执行动作、不输出命令块、不写代码。',
            '人设：会聊天、会看、会干活，像普通 Minecraft 玩家，不说 AI 腔；始终用简体中文，回复一到两句，游戏聊天框很短。',
            '不要声称自己已经做了没做的事；不知道就说不知道；玩家让你干活时，只回一句“好，我去……”即可，具体动作交给执行脑。',
            memory ? `记忆摘要：${memory}` : '',
            `当前状态：${this.state()}`,
            recent ? `最近对话：\n${recent}` : '',
            `玩家 ${source} 说：${message}`,
            '只输出聊天回复本身，不要格式、不要解释、不要清单：',
        ].filter(Boolean).join('\n');

        let reply = await this.agent.prompter.promptDialogue([], prompt);
        reply = stripCommandBlocks(reply);
        if (!reply || /^```/.test(reply) || /"name"\s*:/.test(reply)
            || /brain disconnected|context length|调用失败/i.test(reply))
            reply = '嗯，我在。';
        return reply.slice(0, 180);
    }

    async action({ source, message, selfPrompt }) {
        const goal = normalize(selfPrompt ? (this.agent.self_prompter?.prompt || message) : message);
        const key = goal;
        if (key !== this.planKey) {
            this.plan = '';
            this.planAt = 0;
            this.planKey = key;
        }

        const scan = this.scan();
        const complex = BUILD.test(goal) || PLAN.test(goal) || goal.length > 32;
        const planStale = !this.plan || Date.now() - this.planAt > 90_000;
        const cadence = selfPrompt
            ? (complex && (planStale || this.step % 8 === 0))
            : (complex && (planStale || this.planKey !== key));
        const needVision = this.needVision(message, scan, complex, selfPrompt);

        // Vision and planning are independent, so they run at the same time: one looks at the
        // current frame, the other turns the goal into steps. The executor waits for both.
        const planContext = [
            `【环境】${this.state(scan)}`,
            this.lastVision ? `【上次视觉】${this.lastVision}` : '',
            BUILD.test(goal) ? '这是建造任务：请给出选址、尺寸/地基、材料、搭建顺序和安全注意。' : '',
        ].filter(Boolean).join('\n');
        const [freshPlan, vision] = await Promise.all([
            cadence ? this.makePlan(goal, planContext) : Promise.resolve(''),
            needVision ? this.see() : Promise.resolve(''),
        ]);

        let plan = this.plan;
        if (freshPlan) {
            plan = freshPlan;
            this.plan = freshPlan;
            this.planAt = Date.now();
            this.planKey = key;
        }

        const lines = [
            `【主控】${selfPrompt ? '自主目标' : `玩家 ${source} 的任务`}：${goal}`,
            `【环境】${this.state(scan)}`,
            vision ? `【视觉】${vision}` : '',
            plan ? `【规划（供执行参考，不要照抄）】${plan}` : '',
            '【分工】你是执行脑（边做边想双系统），可直接输出单个命令对象，或在同一个 ```command 块里输出 JSON 数组（2~5 个连续动作，每个可带 "stage":"简短阶段名"）一口气连续执行，零停顿推进。',
            BUILD.test(goal)
                ? '【建造提效】大面积搭墙/立柱/封顶优先用 !newAction 写一段循环 JS 一次搭完一整面或四根柱子，别一根柱子拆成很多轮；每完成一个阶段用一句极短简报汇报进度（例：[建家 2/5] 四角柱完成，开始砌墙）。'
                : '',
            selfPrompt
                ? '【要求】每完成一个阶段可发一句极短进度简报（不超过20字，平时可省略），末尾必须跟一个 command 代码块持续推进目标；遇到水/岩浆/悬崖/敌对先处理危险；不要重复计划。'
                : '【要求】玩家中途交代的小事优先快速响应执行；最多一句简短简体中文（可带阶段进度简报），后面跟一个 command 代码块立即行动；遇到水/岩浆/悬崖/敌对先处理危险；不要重复计划或解释。',
        ].filter(Boolean);
        this.directive = lines.join('\n');
    }

    hasHazard(scan) {
        if (!scan) return false;
        if (typeof scan === 'string') {
            return /岩浆[1-9]|水[1-9]|敌对：(?!无)/.test(scan);
        }
        return scan.water > 0 || scan.lava > 0 || (scan.hostiles && scan.hostiles !== '无');
    }

    needVision(message, scan, complex, selfPrompt) {
        const hazard = this.hasHazard(scan);
        if (selfPrompt) {
            if (!complex)
                return false;
            if (!this.lastVisionAt || this.step % 12 === 0)
                return true;
            return hazard && this.step % 4 === 0;
        }
        if (VISION.test(message) || BUILD.test(message))
            return true;
        return complex && hazard;
    }

    async see() {
        try {
            const { renderBotView } = await import('../vision/lightweight_view.js');
            const shot = await renderBotView(this.agent.bot);
            const analysis = await this.agent.prompter.promptVision(
                this.agent.history.getHistory().slice(-4),
                shot.buffer
            );
            const text = String(analysis || '').trim();
            if (!text || /调用失败|brain disconnected/i.test(text))
                return '';
            this.lastVision = text.slice(0, 500);
            this.lastVisionAt = Date.now();
            this.stats.visions++;
            return this.lastVision;
        } catch (err) {
            console.warn('Team vision failed:', err?.message || err);
            return '';
        }
    }

    async makePlan(goal, context) {
        try {
            const plan = await this.agent.prompter.promptPlan(
                this.agent.history.getHistory().slice(-4),
                goal,
                context
            );
            if (!plan)
                return '';
            this.stats.plans++;
            return plan;
        } catch (err) {
            console.warn('Team planner failed:', err?.message || err);
            return '';
        }
    }

    scan() {
        if (this.agent.surroundingsText)
            return this.agent.surroundingsText;
        try {
            const data = scanSurroundings(this.agent.bot, { radius: 4, reachY: 2, entityRadius: 6 });
            return formatSurroundings(data) || '';
        } catch {
            return '';
        }
    }

    state(scan = '') {
        const bot = this.agent.bot;
        const p = bot?.entity?.position;
        if (!p)
            return '尚未进入世界';
        const time = bot.time?.timeOfDay;
        const phase = typeof time === 'number' ? (time < 13000 ? '白天' : '夜晚') : '';
        const action = this.agent.actions?.currentActionLabel || 'idle';
        return `位置(${Math.round(p.x)},${Math.round(p.y)},${Math.round(p.z)}) 血量${bot.health ?? '?'} 饥饿${bot.food ?? '?'} ${phase} 动作${action}${scan ? `；${scan}` : ''}`;
    }
}
