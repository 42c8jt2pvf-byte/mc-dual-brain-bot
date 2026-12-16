// Incremental Minecraft state diff tracker (inspired by NeuroBridge `since=$rev`).
// Sends a compact full baseline on rev=1 / periodic refresh / goal reset, and only
// changed fields on intermediate turns to cut prompt tokens and avoid context bloat.

const KEY_ITEMS = [
    'oak_log', 'spruce_log', 'birch_log', 'oak_planks', 'cobblestone', 'stone',
    'coal', 'iron_ingot', 'raw_iron', 'diamond', 'stick', 'torch',
    'glass', 'glass_pane', 'oak_door', 'oak_stairs', 'cobblestone_stairs',
    'crafting_table', 'furnace', 'chest', 'white_bed', 'bed',
    'wooden_pickaxe', 'stone_pickaxe', 'iron_pickaxe', 'stone_axe', 'iron_axe',
    'wooden_sword', 'stone_sword', 'iron_sword', 'bread', 'cooked_beef',
];

function collectKeyInventory(bot) {
    const out = {};
    const items = bot?.inventory?.items?.() || [];
    for (const it of items) {
        if (!it?.name) continue;
        if (KEY_ITEMS.includes(it.name) || it.name.endsWith('_bed') || it.name.endsWith('_pickaxe') || it.name.endsWith('_planks') || it.name.endsWith('_log')) {
            out[it.name] = (out[it.name] || 0) + (it.count || 0);
        }
    }
    return out;
}

export class StateDeltaTracker {
    constructor(fullInterval = 8) {
        this.rev = 0;
        this.fullInterval = fullInterval;
        this.prev = null;
    }

    reset() {
        this.prev = null;
    }

    snapshot(agent, scan = '') {
        const bot = agent?.bot;
        const p = bot?.entity?.position;
        if (!p) return null;
        const time = bot.time?.timeOfDay;
        const phase = typeof time === 'number' ? (time < 13000 ? '白天' : '夜晚') : '';
        return {
            pos: `${Math.round(p.x)},${Math.round(p.y)},${Math.round(p.z)}`,
            hp: Math.round(bot.health ?? 0),
            food: Math.round(bot.food ?? 0),
            phase,
            action: agent?.actions?.currentActionLabel || 'idle',
            scan: String(scan || '').trim(),
            inv: collectKeyInventory(bot),
        };
    }

    formatDelta(agent, scan = '', forceFull = false) {
        const cur = this.snapshot(agent, scan);
        if (!cur) return '尚未进入世界';
        this.rev++;

        const needFull = forceFull || !this.prev || (this.rev % this.fullInterval === 1);
        const prev = this.prev;
        this.prev = cur;

        if (needFull) {
            const invStr = Object.entries(cur.inv)
                .sort((a, b) => b[1] - a[1])
                .slice(0, 10)
                .map(([k, v]) => `${k}:${v}`)
                .join(',');
            const parts = [
                `[rev=${this.rev} 全量]`,
                `位置(${cur.pos})`,
                `血量${cur.hp}`,
                `饥饿${cur.food}`,
                cur.phase,
                `动作${cur.action}`,
                invStr ? `物资[${invStr}]` : '',
                cur.scan ? `周边:${cur.scan}` : '',
            ].filter(Boolean);
            return parts.join(' ');
        }

        const changes = [];
        if (cur.pos !== prev.pos) changes.push(`位置(${cur.pos})`);
        if (cur.hp !== prev.hp) changes.push(`血量${prev.hp}->${cur.hp}`);
        if (cur.food !== prev.food) changes.push(`饥饿${prev.food}->${cur.food}`);
        if (cur.phase !== prev.phase) changes.push(cur.phase);
        if (cur.action !== prev.action) changes.push(`动作${cur.action}`);

        const invDiffs = [];
        const allKeys = new Set([...Object.keys(prev.inv), ...Object.keys(cur.inv)]);
        for (const k of allKeys) {
            const a = prev.inv[k] || 0;
            const b = cur.inv[k] || 0;
            if (a !== b) invDiffs.push(`${k}:${a}->${b}`);
        }
        if (invDiffs.length > 0) changes.push(`物资[${invDiffs.slice(0, 8).join(',')}]`);
        if (cur.scan && cur.scan !== prev.scan) changes.push(`周边:${cur.scan}`);

        if (changes.length === 0) {
            return `[rev=${this.rev} 无变化] 位置(${cur.pos}) 血量${cur.hp} 动作${cur.action}`;
        }
        return `[rev=${this.rev} 变更] ` + changes.join(' ');
    }
}
