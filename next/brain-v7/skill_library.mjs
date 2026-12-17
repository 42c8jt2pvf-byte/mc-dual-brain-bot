// Voyager 风格技能库：goal -> 已验证技能序列，按相似度检索、按成功率先验排序。
//
// 零依赖：embedder 是确定性的 hashed bag-of-words（FNV-1a + L2），同一文本永远
// 得到同一向量，整库可 JSON 序列化。构造参数可注入 embedder，日后换 OpenAI /
// 本地向量模型时调用方不用动。
//
// 检索分数 = 向量余弦 + 标签命中 + 成功率，三项分别可解释，便于在 trace 里说清
// 「为什么推荐这条」。

import fs from 'node:fs';
import path from 'node:path';

const CJK_RUN_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/g;
const CJK_CHAR_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/u;

// 只去真正的功能词，动词/名词（挖、收、放、给……）必须保留，否则检索语义会塌。
const EN_STOP = new Set([
    'a', 'an', 'the', 'and', 'or', 'of', 'to', 'for', 'with', 'in', 'on', 'at',
    'is', 'are', 'be', 'it', 'its', 'this', 'that', 'these', 'those', 'then',
    'so', 'do', 'does', 'did', 'not', 'no', 'can', 'will', 'would', 'should',
    'we', 'i', 'you', 'he', 'she', 'they', 'my', 'me', 'your', 'our', 'as',
    'by', 'from', 'if', 'but', 'all', 'any', 'some', 'please',
]);
const ZH_STOP = new Set([
    '的', '了', '吗', '呢', '吧', '啊', '呀', '哦', '嗯', '和', '与', '及', '或',
    '在', '是', '有', '个', '这', '那', '我', '你', '他', '她', '它', '们',
    '就', '还', '也', '都', '很', '要', '会', '把', '被',
]);

export function isCjk(ch) {
    return CJK_CHAR_RE.test(String(ch || ''));
}

/**
 * 英文小写分词 + 中文 2-gram，去停用词。
 * 中文连续段先去掉功能字再切 bigram（「把多余杂物」-> 多余/余杂/杂物），单字段保留单字。
 */
export function tokenize(text) {
    const s = String(text ?? '').toLowerCase();
    const tokens = [];
    for (const word of s.match(/[a-z][a-z0-9_]*/g) || []) {
        if (!EN_STOP.has(word)) tokens.push(word);
        // iron_ore / chest_organizer：整词与拆分都给，英文目标也能命中。
        if (word.includes('_')) {
            for (const part of word.split('_')) {
                if (part.length > 1 && !EN_STOP.has(part)) tokens.push(part);
            }
        }
    }
    for (const run of s.match(CJK_RUN_RE) || []) {
        const chars = [...run].filter(ch => !ZH_STOP.has(ch));
        if (!chars.length) continue;
        if (chars.length === 1) {
            tokens.push(chars[0]);
            continue;
        }
        for (let i = 0; i < chars.length - 1; i++) tokens.push(chars[i] + chars[i + 1]);
    }
    return tokens;
}

/** FNV-1a 32 位；seed 用来给同一个词取第二个独立哈希（定符号）。 */
export function fnv1a(str, seed = 0x811c9dc5) {
    let h = seed >>> 0;
    const s = String(str);
    for (let i = 0; i < s.length; i++) {
        h ^= s.charCodeAt(i);
        h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h >>> 0;
}

/**
 * 确定性 hashed bag-of-words，L2 归一化。
 * 每个 token 落到 dim 槽位，符号由第二哈希决定（碰撞时互相抵消，噪声不累积）；
 * 词频用 1 + log(n) 抑制重复词。
 */
export function embed(text, dim = 256) {
    const size = Math.max(1, Math.floor(Number(dim) || 256));
    const vec = new Array(size).fill(0);
    const counts = new Map();
    for (const token of tokenize(text)) counts.set(token, (counts.get(token) || 0) + 1);
    for (const [token, n] of counts) {
        const h = fnv1a(token);
        const idx = h % size;
        const sign = (fnv1a(token, 0x9e3779b9) & 1) ? 1 : -1;
        vec[idx] += sign * (1 + Math.log(n));
    }
    let sq = 0;
    for (const v of vec) sq += v * v;
    const norm = Math.sqrt(sq);
    if (norm > 1e-12) {
        for (let i = 0; i < size; i++) vec[i] /= norm;
    }
    return vec;
}

export function cosine(a, b) {
    if (!Array.isArray(a) && !ArrayBuffer.isView(a)) return 0;
    if (!Array.isArray(b) && !ArrayBuffer.isView(b)) return 0;
    if (!a.length || !b.length) return 0;
    const n = Math.min(a.length, b.length);
    let dot = 0;
    for (let i = 0; i < n; i++) dot += a[i] * b[i];
    let na = 0;
    let nb = 0;
    for (let i = 0; i < a.length; i++) na += a[i] * a[i];
    for (let i = 0; i < b.length; i++) nb += b[i] * b[i];
    const denom = Math.sqrt(na) * Math.sqrt(nb);
    return denom > 1e-12 ? dot / denom : 0;
}

/** Laplace 成功率先验：(ok+1)/(ok+fail+2)，没跑过的技能落在 0.5。 */
export function successPrior(stats) {
    const ok = Number(stats?.ok || 0);
    const fail = Number(stats?.fail || 0);
    return (ok + 1) / (ok + fail + 2);
}

function round4(x) {
    return Math.round(Number(x || 0) * 1e4) / 1e4;
}

function normalizeTags(tags) {
    if (Array.isArray(tags)) return tags.map(t => String(t ?? '').trim()).filter(Boolean);
    if (typeof tags === 'string' && tags.trim()) return [tags.trim()];
    return [];
}

function normalizeSteps(id, steps) {
    if (steps === undefined || steps === null) return [];
    if (!Array.isArray(steps)) throw new Error(`skill ${id}: steps must be an array`);
    return steps.map((step, i) => {
        const skill = String(step?.skill ?? step?.id ?? '').trim();
        if (!skill) throw new Error(`skill ${id}: step ${i} needs skill`);
        return { skill, args: (step?.args && typeof step.args === 'object') ? { ...step.args } : {} };
    });
}

/** 对外视图：不让调用方直接改内部记录。 */
function view(rec) {
    return {
        id: rec.id,
        goal: rec.goal,
        tags: [...rec.tags],
        steps: rec.steps.map(s => ({ skill: s.skill, args: { ...s.args } })),
        source: rec.source,
        verified: rec.verified,
        stats: { ...rec.stats },
    };
}

export class SkillLibrary {
    constructor({ file = null, embedder = null, dim = 256 } = {}) {
        this.file = file || null;
        this.dim = Math.max(1, Math.floor(Number(dim) || 256));
        this.embedder = typeof embedder === 'function'
            ? (text) => embedder(String(text ?? ''))
            : (text) => embed(text, this.dim);
        this.skills = new Map();
    }

    /** 需要检索的文本：目标在前、标签在后，标签仍参与向量。 */
    static searchText(goal, tags = []) {
        return `${goal || ''} ${normalizeTags(tags).join(' ')}`.trim();
    }

    add({ id, goal, tags, steps, source, verified } = {}) {
        const key = String(id ?? '').trim();
        if (!key) throw new Error('skill id is required');
        const prev = this.skills.get(key);
        const goalText = String(goal ?? '').trim();
        const tagList = normalizeTags(tags);
        const text = SkillLibrary.searchText(goalText, tagList);
        const rec = {
            id: key,
            goal: goalText,
            tags: tagList,
            steps: normalizeSteps(key, steps),
            source: String(source || 'learned'),
            verified: Boolean(verified),
            // 覆盖同 id 时保留历史战绩，学习信号不丢。
            stats: prev?.stats || { ok: 0, fail: 0 },
            updatedAt: new Date().toISOString(),
            text,
            vec: this.embedder(text),
        };
        this.skills.set(key, rec);
        return view(rec);
    }

    get(id) {
        const rec = this.skills.get(String(id ?? '').trim());
        return rec ? view(rec) : null;
    }

    list() {
        return [...this.skills.values()].map(view);
    }

    /**
     * 返回 [{id, goal, steps, score, stats, verified}] 降序。
     * score = 0.65 * 余弦 + 0.20 * 标签命中 + 0.15 * 成功率。
     */
    search(query, { k = 5, minScore = 0.15, verifiedOnly = false } = {}) {
        const text = String(query ?? '');
        const qVec = this.embedder(text);
        const qTokens = new Set(tokenize(text));
        const hits = [];
        for (const rec of this.skills.values()) {
            if (verifiedOnly && !rec.verified) continue;
            const sim = cosine(qVec, rec.vec);
            const tagHit = this.tagOverlap(qTokens, rec.tags);
            const prior = successPrior(rec.stats);
            const score = 0.65 * sim + 0.20 * tagHit + 0.15 * prior;
            if (score < Number(minScore ?? 0)) continue;
            hits.push({ ...view(rec), score: round4(score), components: { sim: round4(sim), tagHit, prior: round4(prior) } });
        }
        hits.sort((a, b) => (b.score - a.score) || a.id.localeCompare(b.id));
        return hits.slice(0, Math.max(1, Math.floor(Number(k) || 5)));
    }

    /** 标签命中比例，上限 1：命中一半以上标签就算满分。 */
    tagOverlap(qTokens, tags) {
        if (!qTokens.size || !tags.length) return 0;
        let matched = 0;
        for (const tag of tags) {
            const tagTokens = tokenize(tag);
            if (tagTokens.some(t => qTokens.has(t))) matched++;
        }
        return matched ? Math.min(1, matched / Math.min(tags.length, 2)) : 0;
    }

    recordOutcome(id, ok, reason = '') {
        const key = String(id ?? '').trim();
        const rec = this.skills.get(key);
        if (!rec) return null;
        if (ok) rec.stats.ok = Number(rec.stats.ok || 0) + 1;
        else rec.stats.fail = Number(rec.stats.fail || 0) + 1;
        rec.stats.lastReason = String(reason || '').slice(0, 160);
        rec.stats.updatedAt = new Date().toISOString();
        rec.updatedAt = rec.stats.updatedAt;
        // 给了文件就落盘；失败不吞掉学习结果，只记在 stats 之外不破坏内存状态。
        if (this.file) {
            try { this.save(); } catch { /* 下次显式 save 再试 */ }
        }
        return { ...rec.stats };
    }

    /** 原子写：先写 <file>.tmp 再 rename，进程中途死掉不会留下半个 JSON。 */
    save() {
        if (!this.file) throw new Error('SkillLibrary.save requires a file path');
        const dir = path.dirname(this.file);
        if (dir && dir !== '.') fs.mkdirSync(dir, { recursive: true });
        const payload = {
            version: 1,
            savedAt: new Date().toISOString(),
            skills: [...this.skills.values()].map(rec => ({
                id: rec.id,
                goal: rec.goal,
                tags: rec.tags,
                steps: rec.steps,
                source: rec.source,
                verified: rec.verified,
                stats: rec.stats,
                updatedAt: rec.updatedAt,
            })),
        };
        const tmp = `${this.file}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(payload, null, 4), 'utf8');
        fs.renameSync(tmp, this.file);
        return this.file;
    }

    /**
     * 从文件重建；向量按当前 embedder 重算，所以换模型后老库仍可用。
     * 文件不存在/损坏时返回空库（不抛，首次运行即空）。
     */
    static load(file, { embedder = null, dim = 256 } = {}) {
        const lib = new SkillLibrary({ file, embedder, dim });
        let raw = null;
        try {
            raw = JSON.parse(fs.readFileSync(file, 'utf8'));
        } catch {
            return lib;
        }
        const entries = Array.isArray(raw) ? raw : raw?.skills;
        for (const entry of entries || []) {
            if (!entry?.id) continue;
            const rec = lib.add(entry);
            // add() 会把 stats 重置为 0；载入要恢复战绩。
            const stored = lib.skills.get(rec.id);
            if (stored) {
                stored.stats = {
                    ok: Number(entry?.stats?.ok || 0),
                    fail: Number(entry?.stats?.fail || 0),
                    ...(entry?.stats?.lastReason ? { lastReason: String(entry.stats.lastReason) } : {}),
                    ...(entry?.stats?.updatedAt ? { updatedAt: String(entry.stats.updatedAt) } : {}),
                };
            }
        }
        return lib;
    }
}

/** 给 planner 的候选文本：每行 id + 目标 + 分数，最多 5 行。 */
export function skillPromptCandidates(results, maxLines = 5) {
    const limit = Math.max(0, Math.min(5, Math.floor(Number(maxLines) || 5)));
    return (results || []).slice(0, limit)
        .map(r => {
            const goal = String(r?.goal ?? '').replace(/\s+/g, ' ').slice(0, 40);
            return `- ${r?.id}: ${goal} (${Number(r?.score || 0).toFixed(2)})`;
        })
        .join('\n');
}
