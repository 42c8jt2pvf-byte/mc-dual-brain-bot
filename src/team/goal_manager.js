// Dynamic Goal Manager:
// 1. Explicit player new-goal / switch-goal directives -> sets new self_prompter goal.
// 2. Explicit player course-correction / refinement while a goal is active -> updates current goal.
// 3. Repeated player emphasis (>= 2 mentions of the same topic within window, or strong priority cues)
//    -> autonomously promotes to a new goal or injects as high-priority update to current goal.
// 4. Casual chat never triggers goal mutation or interrupts active goals.

const EXPLICIT_CLEAR = /(取消目标|清除目标|停止目标|别干了|别建了|停下来休息|不用做目标了|放弃当前目标)/;
const EXPLICIT_SET = /(把目标改成|目标改成|新目标是|现在的目标是|你的目标是|设为目标|设置目标|改去|先别建.*去|别做这个了.*去|先去帮我|帮我建|帮我盖|帮我挖|帮我做一个|去建一个|去盖一个|去挖点|去收集)/;
const EXPLICIT_MODIFY = /(顺便|还要|加上|改成|换成|优先|先把|先补|记得|别忘了|补充|修改一下|调整一下|多加|再放|再装|不要用.*用)/;
const STRONG_EMPHASIS = /(一定要|必须|千万|务必|重点|最优先|赶紧把|快点把|一直强调|说了好几次)/;
const CASUAL_ONLY = /^(你好|您好|在吗|你是谁|你叫什么|你在哪|你在干什么|你在做什么|在干嘛|你怎么样|谢谢|谢了|晚安|早安|早上好|中午好|晚上好|哈哈|厉害|爱你|喜欢你|吃了吗|几岁|大肥鱼好|不错|挺好|加油)[。！!？?~～\s]*$/;

const TOPIC_PATTERNS = [
    { key: '挖铁/矿石', re: /(铁矿|挖铁|挖矿|矿洞|煤炭|挖煤|钻石|金矿|圆石|石头)/ },
    { key: '木屋/建家', re: /(木屋|小木屋|房子|小屋|建家|盖房|基地|墙体|屋顶|封顶|窗户|门框)/ },
    { key: '照明/安全', re: /(火把|照明|插火把|点灯|围墙|防怪|清怪)/ },
    { key: '家具/收纳', re: /(箱子|储物|床|熔炉|工作台|附魔台|装修|室内)/ },
    { key: '农田/食物', re: /(农场|种地|种田|小麦|种菜|食物|面包|打猎|烤肉|养殖)/ },
    { key: '工具/装备', re: /(铁镐|石镐|铁剑|铁甲|装备|升级工具|做工具|盾牌)/ },
    { key: '砍树/木材', re: /(砍树|原木|木头|木板|橡木|云杉|白桦)/ },
    { key: '探索/修路', re: /(探索|探险|修路|搭桥|铺路|找村庄|找矿)/ },
    { key: '跟随/护航', re: /(跟着我|跟我走|陪我|保护我|来我这|过来找我)/ },
];

const MAX_GOAL_LEN = 460;
const WINDOW_MS = 10 * 60 * 1000;

function cleanText(text) {
    return String(text || '').replace(/\s+/g, ' ').trim();
}

export class GoalManager {
    constructor(agent) {
        this.agent = agent;
        this.mentions = []; // { source, text, topics, at }
        this.lastMutationAt = 0;
        this.stats = { set: 0, modified: 0, promoted: 0, cleared: 0 };
    }

    extractTopics(text) {
        const hits = [];
        for (const t of TOPIC_PATTERNS) {
            if (t.re.test(text)) hits.push(t.key);
        }
        return hits;
    }

    pruneMentions(now = Date.now()) {
        this.mentions = this.mentions.filter(m => now - m.at <= WINDOW_MS).slice(-16);
    }

    /**
     * Evaluate a player message and decide whether to set, modify, promote, or clear the goal.
     * Returns { action: 'none'|'set'|'modify'|'promote'|'clear', goal?: string, reason?: string }.
     */
    evaluatePlayerMessage(source, rawMessage) {
        const text = cleanText(rawMessage);
        if (!text || text.length < 2 || CASUAL_ONLY.test(text)) {
            return { action: 'none' };
        }
        // Ignore raw legacy commands (already handled by agent.runUserCommand)
        if (text.startsWith('!')) {
            return { action: 'none' };
        }

        const now = Date.now();
        this.pruneMentions(now);

        const sp = this.agent?.self_prompter;
        const hasActiveGoal = Boolean(sp?.isActive?.() && sp?.prompt);
        const currentGoal = cleanText(sp?.prompt || '');

        // 1. Explicit clear/stop
        if (EXPLICIT_CLEAR.test(text)) {
            if (hasActiveGoal) {
                this.stats.cleared++;
                this.lastMutationAt = now;
                return { action: 'clear', reason: `玩家 ${source} 要求停止当前目标` };
            }
            return { action: 'none' };
        }

        const topics = this.extractTopics(text);
        if (topics.length > 0) {
            this.mentions.push({ source, text, topics, at: now });
        }

        // 2. Explicit new goal / switch goal
        if (EXPLICIT_SET.test(text)) {
            const nextGoal = this._buildGoalText(source, text);
            this.stats.set++;
            this.lastMutationAt = now;
            return { action: 'set', goal: nextGoal, reason: `玩家 ${source} 明确设定新目标` };
        }

        // 3. Explicit refinement / modification while a goal is active
        if (hasActiveGoal && EXPLICIT_MODIFY.test(text) && (topics.length > 0 || text.length >= 6)) {
            const merged = this._mergeGoal(currentGoal, `${source}补充:${text}`);
            this.stats.modified++;
            this.lastMutationAt = now;
            return { action: 'modify', goal: merged, reason: `玩家 ${source} 调整当前目标` };
        }

        // 4. Strong emphasis or repeated topic mention (>= 2 times in window)
        if (topics.length > 0) {
            let repeatedTopic = null;
            for (const topic of topics) {
                const count = this.mentions.filter(m => m.topics.includes(topic)).length;
                if (count >= 2) {
                    repeatedTopic = topic;
                    break;
                }
            }
            if (repeatedTopic || STRONG_EMPHASIS.test(text)) {
                const cue = repeatedTopic ? `玩家反复强调[${repeatedTopic}]` : `玩家重点强调`;
                if (hasActiveGoal) {
                    const merged = this._mergeGoal(currentGoal, `优先(${source}):${text}`);
                    this.stats.promoted++;
                    this.lastMutationAt = now;
                    return { action: 'promote', goal: merged, reason: `${cue}，已更新当前目标` };
                } else {
                    const nextGoal = this._buildGoalText(source, text);
                    this.stats.promoted++;
                    this.lastMutationAt = now;
                    return { action: 'promote', goal: nextGoal, reason: `${cue}，已自动设为新目标` };
                }
            }
        }

        return { action: 'none' };
    }

    /**
     * Apply a goal decision to self_prompter & reset dual-system state cleanly.
     */
    async applyDecision(decision) {
        if (!decision || decision.action === 'none') return false;
        const sp = this.agent?.self_prompter;
        if (!sp) return false;

        if (decision.action === 'clear') {
            await sp.stop(true);
            this.agent?.actionQueue?.bumpVersion('goal_clear');
            this.agent?.coordinator?.stateDelta?.reset?.();
            console.log(`[goal-mgr] cleared goal: ${decision.reason}`);
            return true;
        }

        if (decision.goal) {
            const wasActive = sp.isActive();
            if (wasActive && decision.action === 'modify') {
                // Smooth in-place goal refinement without tearing down the loop
                sp.prompt = decision.goal;
            } else {
                sp.start(decision.goal);
            }
            this.agent?.actionQueue?.bumpVersion(`goal_${decision.action}`);
            this.agent?.coordinator?.stateDelta?.reset?.();
            console.log(`[goal-mgr] ${decision.action}: ${decision.reason} -> ${decision.goal.slice(0, 120)}`);
            return true;
        }
        return false;
    }

    _buildGoalText(source, text) {
        return `响应玩家 ${source} 的要求并持续完成：${text}。按需自主准备工具与材料，遇险优先自保，完成后保持整洁。`.slice(0, MAX_GOAL_LEN);
    }

    _mergeGoal(currentGoal, addition) {
        const cleanAdd = cleanText(addition).slice(0, 120);
        if (currentGoal.includes(cleanAdd)) return currentGoal;
        const base = currentGoal.split('；补充调整：')[0].slice(0, 260);
        const existingMods = currentGoal.includes('；补充调整：')
            ? currentGoal.split('；补充调整：').slice(1).join('；').split(' | ').filter(Boolean)
            : [];
        const mods = [...existingMods.slice(-2), cleanAdd];
        return `${base}；补充调整：${mods.join(' | ')}`.slice(0, MAX_GOAL_LEN);
    }
}
