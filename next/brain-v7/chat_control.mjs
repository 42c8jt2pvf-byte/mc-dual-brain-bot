// Chat control plane for the v7 brain.
//
// The dialogue LLM is good at phrasing, but it is the wrong place to decide
// whether "现在/马上" is urgent, whether "在干嘛" is a status query, or whether
// "为什么用铁镐" needs the last step's real result. Those are deterministic
// routing decisions; this module keeps them out of the model loop so chat stays
// responsive while a task is running.

const STOP_RE = /(停下|停止|别动|别干|取消|先休息|不用做了|算了)/;
const STATUS_RE = /(在干嘛|干嘛呢|在做什么|做什么呢|忙什么|干啥呢|干啥|进度|怎么样了|到哪了|状态|好了没|完成没|还活着|在不在)/;
const WHY_RE = /(为什么|为啥|凭什么|咋|怎么)/;
const ACTION_RE = /(用|做|选|挖|砍|跑|去|打|存|烧|拿|放|走|停|建|造|捡|吃|睡|回来|过来)/;
const URGENT_RE = /(现在|立刻|马上|赶紧|快点|快点儿|速度|抓紧|别磨蹭|搞快点|急用|急)/;
const CORRECT_RE = /(不对|错了|不是这样|应该|以后|记住|下次|说过|别|不要|不能|改成)/;
const MC_ACTION_RE = /(挖|砍|采|收|种|建|造|放|存|取|烧|打|走|跑|捡|丢|吃|睡|装备|用|拿|开箱|箱子|熔炉|矿)/;
const PRAISE_RE = /(厉害|牛|不错|可以啊|干得好|漂亮|谢谢|太好了|真棒)/;

export function classifyChat(message) {
    const text = String(message || '').trim();
    const stop = STOP_RE.test(text);
    const status = STATUS_RE.test(text);
    const why = WHY_RE.test(text) && ACTION_RE.test(text);
    const urgent = URGENT_RE.test(text);
    const corrective = !stop && CORRECT_RE.test(text) && MC_ACTION_RE.test(text) && !PRAISE_RE.test(text);
    return { stop, status, why, urgent, corrective };
}

/** Remove urgency fillers so the goal reads normally to the planner. */
export function stripUrgency(message) {
    return String(message || '')
        .replace(/(现在|立刻|立即|马上|赶紧|快点|快点儿|速度|抓紧|别磨蹭|搞快点|急用|急)/g, '')
        .replace(/^[，,。！!、\s]+|[，,。！!、\s]+$/g, '')
        .trim();
}

export function statusLine({ state, task, lastStep, skillHint = () => '干活', where = '' }) {
    const hp = state?.health ?? '?';
    const food = state?.food ?? '?';
    const place = where || '未知位置';
    if (!task || task.status === 'idle') return `没任务，血${hp}饿${food}，在${place}。`;
    const step = task.current || {};
    const hint = skillHint(step.skill);
    const total = task.planLength || 1;
    const cur = Math.min((task.cursor || 0) + 1, total);
    const paused = task.paused ? `，暂停中（${task.pauseReason || '安全'}）` : '';
    const fail = lastStep && lastStep.ok === false
        ? `；上一步${lastStep.skill}失败：${String(lastStep.reason || '').slice(0, 40)}`
        : '';
    return `正在${hint}，第${cur}/${total}步${paused}，血${hp}饿${food}${fail}。`;
}

function formatArgs(skill, args = {}) {
    const a = args || {};
    switch (skill) {
    case 'goto': return `去(${a.x},${a.y},${a.z})`;
    case 'goto_player': return `找玩家${a.player_name || ''}`;
    case 'collect': return `采${a.block_name || '方块'}×${a.count || 1}`;
    case 'store': return `存${Object.keys(a.items || {}).slice(0, 2).join('/') || '物品'}`;
    case 'chest': return `${a.action || '开箱'}${a.item_name ? ` ${a.item_name}×${a.count || ''}` : ''}`;
    case 'smelt': return `烧${a.item_name || '原料'}×${a.count || 1}`;
    case 'use_plugin': return `插件${a.plugin_name || ''}`;
    case 'place': return `放${a.block_name || '方块'}`;
    case 'dig': return `挖(${a.x},${a.y},${a.z})`;
    default: {
        const keys = Object.keys(a);
        return keys.length ? keys.slice(0, 3).map(k => `${k}=${String(a[k]).slice(0, 12)}`).join(' ') : '';
    }
    }
}

export function whyLine({ task, lastStep, skillHint = () => '干活' }) {
    if (!lastStep) {
        if (!task || task.status === 'idle') return '还没干活，没得解释。';
        return `还没执行到能解释的步骤，当前是${skillHint(task.current?.skill)}。`;
    }
    const args = formatArgs(lastStep.skill, lastStep.args);
    const verdict = lastStep.ok ? '成功了' : '失败了';
    const reason = lastStep.reason ? `：${String(lastStep.reason).slice(0, 50)}` : '';
    const now = task && task.status !== 'idle'
        ? `；现在做${skillHint(task.current?.skill)}（第${(task.cursor || 0) + 1}/${task.planLength || 1}步）`
        : '';
    return `上一步${skillHint(lastStep.skill)}${args ? ` ${args}` : ''}${verdict}${reason}${now}。`;
}

export function correctiveRule(sender, message) {
    const clean = String(message || '').replace(/\s+/g, ' ').trim().slice(0, 120);
    return `玩家${sender || '玩家'}纠正：${clean}`;
}
