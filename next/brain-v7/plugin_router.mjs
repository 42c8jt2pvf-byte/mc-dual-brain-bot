// Autonomic plugin routing (brain-side only).
//
// The body exposes hot-loaded survival plugins through list_plugins/use_plugin.
// The brain should not hard-code "keyword X means plugin Y": it ranks the live
// plugin catalog against the current goal and lets the planner choose from the
// top candidates. No body code is changed here.

import fs from 'node:fs';

const CJK = /[\u3400-\u9fff]/;

function grams(text) {
    const clean = String(text || '').toLowerCase().replace(/[^\p{Script=Han}a-z0-9]+/gu, '');
    const chars = [...clean];
    if (!chars.length) return [];
    if (chars.length === 1) return chars;
    return chars.slice(0, -1).map((c, i) => c + chars[i + 1]);
}

/** Parse the body's list_plugins text into [{name, version, description}]. */
export function parsePluginList(text) {
    const out = [];
    for (const line of String(text || '').split(/\r?\n/)) {
        const m = line.match(/^\s*-\s*([a-z0-9_]+)\s*\(v([^)]+)\)\s*:\s*(.+)$/i);
        if (m) out.push({ name: m[1], version: m[2], description: m[3].trim() });
    }
    return out;
}

/** Lexical similarity plus a small learned-success prior. */
export function scorePlugin(goal, plugin, stats = {}) {
    const g = new Set(grams(goal));
    const p = new Set(grams(`${plugin.name} ${plugin.description}`));
    let hit = 0;
    for (const gram of g) if (p.has(gram)) hit++;
    const recall = g.size ? hit / g.size : 0;
    const s = stats[plugin.name] || { ok: 0, fail: 0 };
    const prior = (Number(s.ok || 0) + 1) / (Number(s.ok || 0) + Number(s.fail || 0) + 2);
    // Exact Chinese keyword overlap is noisy for 2-gram CJK; cap its contribution.
    const lexical = CJK.test(goal) ? Math.min(recall * 6, 6) : recall * 10;
    return lexical + prior * 2 + Math.min(1, Number(s.ok || 0) * 0.1);
}

export function rankPlugins(goal, plugins, stats = {}, limit = 5) {
    return (plugins || [])
        .map(p => ({ ...p, score: scorePlugin(goal, p, stats) }))
        .sort((a, b) => b.score - a.score)
        .slice(0, Math.max(1, limit));
}

export function pluginPrompt(ranked) {
    if (!ranked?.length) return '';
    return [
        '可用热加载插件（需要时用 plugin 技能，plugin_name 只能从下面选）：',
        ...ranked.map(p => `- ${p.name}: ${String(p.description).slice(0, 120)}`),
    ].join('\n');
}

/** Tiny JSON-backed outcome store for the success prior. */
export class PluginStats {
    constructor(file) {
        this.file = file;
        this.data = {};
        try { this.data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
    }

    get(name) {
        return this.data[name] || { ok: 0, fail: 0 };
    }

    record(name, ok, reason = '') {
        const key = String(name || '').trim();
        if (!key) return;
        const s = this.get(key);
        if (ok) s.ok = Number(s.ok || 0) + 1;
        else s.fail = Number(s.fail || 0) + 1;
        s.lastReason = String(reason || '').slice(0, 160);
        s.updatedAt = new Date().toISOString();
        this.data[key] = s;
        try { fs.writeFileSync(this.file, JSON.stringify(this.data, null, 2), 'utf8'); } catch {}
    }
}
