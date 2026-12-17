// Long-horizon survival campaign.
//
// This is deliberately NOT another LLM loop. It is a deterministic milestone
// table that sits above TaskRunner:
//
//   campaign milestone -> short, verifiable goal -> TaskRunner (LLM plans 1-5
//   typed skill steps) -> world-state verification -> campaign re-evaluates.
//
// It persists its cursor in stateDir/survival_campaign.json, so a brain restart
// continues from the first unfinished milestone. A player command always wins:
// the brain only asks the campaign for a goal when no player task/background
// chore is running.
//
// M1 scope: early survival (food, wood, first night, stone, iron, diamonds,
// nether prep) is executable. Stronghold/End milestones are kept in the plan as
// explicitly blocked, because the current body has no eye-throw/stronghold
// locator and no complete dragon fight. We never mark them done by text.

import fs from 'node:fs';
import path from 'node:path';

export const CAMPAIGN_VERSION = 1;

const FOOD_ITEMS = new Set([
    'apple', 'bread', 'baked_potato', 'beetroot', 'beetroot_soup', 'carrot',
    'chicken', 'cod', 'cooked_chicken', 'cooked_cod', 'cooked_mutton',
    'cooked_porkchop', 'cooked_rabbit', 'cooked_salmon', 'cookie',
    'dried_kelp', 'golden_apple', 'golden_carrot', 'melon_slice',
    'mushroom_stew', 'mutton', 'porkchop', 'potato', 'pumpkin_pie',
    'rabbit', 'rabbit_stew', 'salmon', 'sweet_berries', 'beef',
    'cooked_beef', 'suspicious_stew', 'honey_bottle',
]);

const LOG_RE = /(_log|_wood|_stem|_hyphae)$/;
const TIER_ORDER = ['wooden', 'golden', 'stone', 'iron', 'diamond', 'netherite'];

function count(state, id) {
    return Number(state?.inventory?.[id] || 0);
}

function sumWhere(state, predicate) {
    let total = 0;
    for (const [id, n] of Object.entries(state?.inventory || {})) {
        if (predicate(id)) total += Number(n) || 0;
    }
    return total;
}

function foodCount(state) {
    return sumWhere(state, (id) => FOOD_ITEMS.has(id.replace(/^minecraft:/, '')));
}

function logCount(state) {
    return sumWhere(state, (id) => LOG_RE.test(id.replace(/^minecraft:/, '')));
}

function bestTier(state, tool) {
    let best = -1;
    for (const id of Object.keys(state?.inventory || {})) {
        const clean = id.replace(/^minecraft:/, '');
        const match = /^(wooden|golden|stone|iron|diamond|netherite)_(.+)$/.exec(clean);
        if (!match || match[2] !== tool) continue;
        const tier = TIER_ORDER.indexOf(match[1]);
        if (tier > best) best = tier;
    }
    return best;
}

function hasTier(state, tool, minimum) {
    return bestTier(state, tool) >= TIER_ORDER.indexOf(minimum);
}

function dimension(state) {
    return String(state?.env?.dimension ?? state?.dimension ?? '').toLowerCase();
}

function timeOfDay(state) {
    const t = Number(state?.timeOfDay);
    return Number.isFinite(t) ? t : null;
}

function isNight(state) {
    if (state?.isDay === false) return true;
    const t = timeOfDay(state);
    return t !== null && t >= 13000;
}

function isDusk(state) {
    const t = timeOfDay(state);
    return t !== null && t >= 10000 && t < 13000;
}

/**
 * The roadmap is ordered by priority: emergency night shelter first, then the
 * survival tech tree. `goal` may be a function of state and return null when
 * the milestone is not actionable right now (e.g. build shelter at noon).
 */
export const MILESTONES = Object.freeze([
    {
        id: 'first_night',
        title: '活过第一晚',
        priority: 5,
        urgency: 9,
        done: (state, memory) => Boolean(memory.sawNight) && state?.isDay === true && Number(state?.health ?? 20) > 0,
        goal: (state) => {
            if (isNight(state)) {
                return '天黑了：立刻在脚下挖 3 格并把入口封住，或进入最近的封闭避难所，等到天亮；不要在外面打怪。';
            }
            if (isDusk(state)) {
                return '天快黑了：在安全位置用圆石/泥土搭一个 3x3 封闭小屋，留门并插火把，准备过夜。';
            }
            return null;
        },
    },
    {
        id: 'food',
        title: '稳定食物',
        priority: 10,
        urgency: 8,
        done: (state) => foodCount(state) >= 8,
        goal: () => '收集至少 8 个食物（打猎、钓鱼或收作物），烤熟；饥饿低于 16 时先吃。不要空腹去危险区域。',
    },
    {
        id: 'wood',
        title: '木头与工作台',
        priority: 20,
        urgency: 5,
        done: (state) => logCount(state) >= 8,
        goal: (state) => {
            // Do not wander into the dark looking for trees. Survive the night
            // first; the campaign resumes this goal at dawn.
            if (state?.isDay === false || isNight(state)) return null;
            return '先检查基地附近的箱子，列出并取出原木/木板；如果在水里/海洋，先用 go_to_land 半径 64 上岸；箱子不够时，用 scan 半径 32 找任意原木（oak/birch/spruce/acacia/jungle/dark_oak），没有就朝一个方向走 64-96 格再 scan，重复直到找到；凑够 8 个原木，合成工作台、木镐、木斧和木剑，把工作台放在安全位置。';
        },
    },
    {
        id: 'stone',
        title: '石器与圆石',
        priority: 30,
        urgency: 4,
        prereqs: ['wood'],
        done: (state) => count(state, 'cobblestone') >= 32
            && hasTier(state, 'pickaxe', 'stone')
            && hasTier(state, 'sword', 'stone'),
        goal: () => '挖 32 个圆石，做石镐、石斧、石剑和石锹；沿途捡掉落，带回工作台。',
    },
    {
        id: 'iron',
        title: '铁器与盾牌',
        priority: 40,
        urgency: 3,
        prereqs: ['stone'],
        done: (state) => count(state, 'iron_ingot') >= 9
            && hasTier(state, 'pickaxe', 'iron')
            && (count(state, 'shield') >= 1 || count(state, 'iron_sword') >= 1),
        goal: () => '挖铁矿并用熔炉烧成至少 9 个铁锭，做铁镐、铁剑、盾牌和铁盔甲；带食物和火把。',
    },
    {
        id: 'diamond',
        title: '钻石与钻石镐',
        priority: 50,
        urgency: 3,
        prereqs: ['iron'],
        done: (state) => count(state, 'diamond') >= 3 && hasTier(state, 'pickaxe', 'diamond'),
        goal: () => '在 Y=-58 附近分支挖矿，挖到 3 个钻石并做钻石镐；带水桶、火把、方块，遇到岩浆先封路。',
    },
    {
        id: 'nether_ready',
        title: '下界门准备',
        priority: 60,
        urgency: 2,
        prereqs: ['diamond'],
        done: (state) => count(state, 'obsidian') >= 10 && count(state, 'flint_and_steel') >= 1,
        goal: () => '用钻石镐挖 10 个黑曜石，准备打火石，搭建下界门；带方块、食物、弓和盾。',
    },
    {
        id: 'nether',
        title: '进入下界',
        priority: 70,
        prereqs: ['nether_ready'],
        blocked: 'body 的 /state 没有可信的 dimension 字段；nether_portal 只能在已知坐标进门，无法验收“已到下界”',
    },
    {
        id: 'blaze_rods',
        title: '烈焰棒',
        priority: 80,
        prereqs: ['nether'],
        blocked: '缺少“找下界要塞/刷怪笼并安全刷烈焰人”的导航与循环技能；blaze_fight 只打附近的烈焰人',
    },
    {
        id: 'ender_pearls',
        title: '末影珍珠',
        priority: 90,
        prereqs: ['nether'],
        blocked: '缺少末影人定位与安全狩猎循环；直接开战风险不可控',
    },
    {
        id: 'eyes',
        title: '末影之眼',
        priority: 100,
        prereqs: ['blaze_rods', 'ender_pearls'],
        blocked: '依赖烈焰棒与末影珍珠，且当前没有稳定的合成/验收链路',
    },
    {
        id: 'stronghold',
        title: '找到要塞',
        priority: 110,
        prereqs: ['eyes'],
        blocked: '缺少投掷末影之眼、要塞定位和填框架技能',
    },
    {
        id: 'end',
        title: '末地与末影龙',
        priority: 120,
        prereqs: ['stronghold'],
        blocked: '缺少末地水晶/末影龙完整战斗流程；boss_prepare 只是只读清单',
    },
]);

function nowMs() {
    return Date.now();
}

export class SurvivalCampaign {
    constructor({ stateDir, log = console.log, trace = () => {}, now = nowMs } = {}) {
        this.stateDir = stateDir;
        this.log = log;
        this.trace = trace;
        this.now = now;
        this.file = path.join(stateDir, 'survival_campaign.json');
        this.data = this.load();
    }

    load() {
        const base = {
            version: CAMPAIGN_VERSION,
            milestones: {},
            currentId: null,
            sawNight: false,
            updatedAt: new Date(this.now()).toISOString(),
        };
        try {
            const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
            if (!raw || raw.version !== CAMPAIGN_VERSION || typeof raw.milestones !== 'object') return base;
            return {
                ...base,
                ...raw,
                milestones: { ...raw.milestones },
            };
        } catch {
            return base;
        }
    }

    save() {
        try {
            fs.mkdirSync(path.dirname(this.file), { recursive: true });
            this.data.updatedAt = new Date(this.now()).toISOString();
            const tmp = `${this.file}.tmp`;
            fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8');
            fs.renameSync(tmp, this.file);
        } catch (err) {
            this.log(`[campaign] save failed: ${err?.message || err}`);
        }
    }

    entry(id) {
        if (!this.data.milestones[id]) {
            this.data.milestones[id] = {
                status: 'pending', attempts: 0, starts: 0, nextDue: 0,
                lastStatus: '', lastResult: '', reason: '',
            };
        }
        return this.data.milestones[id];
    }

    milestone(id) {
        return MILESTONES.find((m) => m.id === id) || null;
    }

    /** Track the first-night event; called on every campaign tick. */
    observe(state) {
        if (state?.isDay === false || isNight(state)) {
            if (!this.data.sawNight) {
                this.data.sawNight = true;
                this.trace('campaign.night', { timeOfDay: state?.timeOfDay ?? null });
                this.save();
            }
        }
        for (const m of MILESTONES) {
            if (m.blocked) continue;
            const e = this.entry(m.id);
            if (e.status === 'done') continue;
            try {
                if (m.done(state, this.data)) {
                    e.status = 'done';
                    e.reason = 'world state satisfied';
                    e.updatedAt = new Date(this.now()).toISOString();
                    if (this.data.currentId === m.id) this.data.currentId = null;
                    this.trace('campaign.done', { id: m.id });
                    this.log(`[campaign] done: ${m.title}`);
                    // A new day after a survived night closes the event.
                    if (m.id === 'first_night') this.data.sawNight = false;
                    this.save();
                }
            } catch {
                // A malformed state must not crash the campaign loop.
            }
        }
    }

    /** Called from the brain death event. A death during the night invalidates it. */
    onDeath() {
        if (this.data.sawNight) {
            this.data.sawNight = false;
            this.save();
        }
    }

    /** Called by the brain when a campaign-owned task ends. */
    onTaskEnd({ status, task, summary, reason } = {}) {
        const owner = String(task?.owner || '');
        if (!owner.startsWith('campaign:')) return;
        const id = owner.slice('campaign:'.length);
        const m = this.milestone(id);
        if (!m) return;
        const e = this.entry(id);
        if (e.status === 'done') return;
        e.lastStatus = String(status || '');
        e.lastResult = String(summary || reason || '').slice(0, 240);
        if (status === 'done') {
            e.attempts = 0;
            e.nextDue = this.now() + 5000;
        } else {
            e.attempts = (e.attempts || 0) + 1;
            const backoff = Math.min(300000, 30000 * e.attempts);
            e.nextDue = this.now() + backoff;
            if (e.attempts >= 3) {
                e.status = 'blocked';
                e.reason = `连续 ${e.attempts} 次未完成：${e.lastResult || '没有原因'}`;
                this.log(`[campaign] blocked ${id}: ${e.reason}`);
            }
        }
        this.save();
        this.trace('campaign.task.end', { id, status, reason: e.lastResult });
    }

    isDone(id) {
        const e = this.data.milestones[id];
        return e?.status === 'done';
    }

    prereqsDone(m) {
        return (m.prereqs || []).every((id) => this.isDone(id));
    }

    /** Return the next short goal, or null when nothing is actionable/all blocked. */
    nextGoal(state, { commit = true } = {}) {
        if (!state?.connected) return null;
        this.observe(state);
        const now = this.now();
        for (const m of MILESTONES) {
            if (m.blocked) continue;
            if (!this.prereqsDone(m)) continue;
            const e = this.entry(m.id);
            if (e.status === 'done' || e.status === 'blocked') continue;
            if (Number(e.nextDue || 0) > now) continue;
            if (Number(e.starts || 0) >= 4) {
                e.status = 'blocked';
                e.reason = `执行 ${e.starts} 次后仍未达成目标：${e.lastResult || '未回读'}`;
                this.save();
                this.log(`[campaign] blocked ${m.id}: ${e.reason}`);
                continue;
            }
            let goal = null;
            try {
                goal = typeof m.goal === 'function' ? m.goal(state) : m.goal;
            } catch {
                goal = null;
            }
            if (!goal) continue;
            if (commit) {
                e.starts = (e.starts || 0) + 1;
                e.lastStatus = 'starting';
                this.data.currentId = m.id;
                this.save();
                this.trace('campaign.start', { id: m.id, starts: e.starts, goal: String(goal).slice(0, 120) });
            }
            return { id: m.id, title: m.title, goal, urgency: m.urgency ?? 0 };
        }
        // Keep the campaign from silently pretending the plan is complete when
        // only blocked milestones remain.
        this.data.currentId = null;
        this.save();
        return null;
    }

    status(state = null) {
        if (state) this.observe(state);
        return {
            currentId: this.data.currentId,
            sawNight: this.data.sawNight,
            milestones: MILESTONES.map((m) => {
                const e = this.entry(m.id);
                return {
                    id: m.id,
                    title: m.title,
                    priority: m.priority,
                    status: m.blocked ? 'blocked' : e.status,
                    reason: m.blocked || e.reason || '',
                    attempts: e.attempts || 0,
                    starts: e.starts || 0,
                    lastStatus: e.lastStatus || '',
                    lastResult: e.lastResult || '',
                };
            }),
            blocked: MILESTONES.filter((m) => m.blocked || this.entry(m.id).status === 'blocked')
                .map((m) => ({ id: m.id, title: m.title, reason: m.blocked || this.entry(m.id).reason })),
            updatedAt: this.data.updatedAt,
        };
    }
}

export function createSurvivalCampaign(options = {}) {
    return new SurvivalCampaign(options);
}
