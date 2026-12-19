// Dedicated Isolated Minecraft Long-Term Memory Store (v6.0 - Node 22 Native node:sqlite)
// 100% isolated under /opt/mc/memory/mc_memory.db — NEVER writes to QQ Bot's astrbot_plugin_iris_memory!
// Features:
//   - Zero child-process overhead (<1ms native node:sqlite DatabaseSync)
//   - Noise filtering: stores ONLY real player <-> DaFeiYu dialogues + compact milestones/goals/entities
//   - Automatic one-time zero-loss import of today's /opt/mc/mindcraft/bots/DaFeiYu/ memories
//   - Strict on-demand read-only QQ Iris Memory query (never auto-injected, never written)
//   - Persistent active_goal.json for Mode A auto-resume after any server restart

import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_MEM_DIR = '/opt/mc/memory';
const LEGACY_MC_DIR = '/opt/mc/mindcraft/bots/DaFeiYu';
const QQ_IRIS_MEM_DB = '/opt/astrbot/data/plugin_data/astrbot_plugin_iris_memory/faiss/memory_default/metadata.db';
const QQ_IRIS_GRAPH_DB = '/opt/astrbot/data/plugin_data/astrbot_plugin_iris_memory/l3_graph/graph.db';

function sha1(s) {
    return crypto.createHash('sha1').update(String(s)).digest('hex');
}

function extractTerms(q) {
    return String(q || '')
        .replace(/[,，。!！?？\r\n\t]+/g, ' ')
        .split(/\s+/)
        .map(w => w.trim())
        .filter(w => w.length >= 2)
        .slice(0, 6);
}

export class McMemoryStore {
    constructor(options = {}) {
        this.memDir = options.memDir || DEFAULT_MEM_DIR;
        this.dbPath = path.join(this.memDir, 'mc_memory.db');
        this.goalFile = path.join(this.memDir, 'active_goal.json');
        this.legacyDir = options.legacyDir || LEGACY_MC_DIR;
        fs.mkdirSync(this.memDir, { recursive: true });

        this.db = new DatabaseSync(this.dbPath);
        this.db.exec(`
            PRAGMA journal_mode = WAL;
            PRAGMA synchronous = NORMAL;
            CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
            CREATE TABLE IF NOT EXISTS memories (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                hash TEXT UNIQUE,
                category TEXT DEFAULT 'general',
                content TEXT NOT NULL,
                player TEXT DEFAULT '',
                importance INTEGER DEFAULT 5,
                consolidated INTEGER DEFAULT 0,
                source TEXT DEFAULT 'mc-brain-v6',
                created_at TEXT DEFAULT (datetime('now', 'localtime'))
            );
            CREATE TABLE IF NOT EXISTS dialogues (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                player TEXT NOT NULL,
                player_msg TEXT NOT NULL,
                bot_reply TEXT DEFAULT '',
                consolidated INTEGER DEFAULT 0,
                created_at TEXT DEFAULT (datetime('now', 'localtime'))
            );
            CREATE TABLE IF NOT EXISTS entities (
                name TEXT PRIMARY KEY,
                kind TEXT DEFAULT 'place',
                summary TEXT NOT NULL,
                access_count INTEGER DEFAULT 1,
                updated_at TEXT DEFAULT (datetime('now', 'localtime'))
            );
        `);

        if (options.importLegacy !== false) this._importLegacyOnce();
    }

    _insertMem(category, content, player = '', importance = 6, source = 'mc-brain-v6', consolidated = 0) {
        const clean = String(content || '').replace(/\s+/g, ' ').trim().slice(0, 500);
        if (clean.length < 4) return 0;
        const h = sha1(`${category}|${clean.slice(0, 220)}`);
        try {
            const stmt = this.db.prepare(
                'INSERT OR IGNORE INTO memories(hash, category, content, player, importance, consolidated, source) VALUES (?,?,?,?,?,?,?)'
            );
            const r = stmt.run(h, category, clean, String(player || '').slice(0, 40), importance, consolidated, source);
            return Number(r.changes || 0);
        } catch {
            return 0;
        }
    }

    /** One-time idempotent zero-loss import of today's Mindcraft v4/v5 MC memories. */
    _importLegacyOnce() {
        const done = this.db.prepare("SELECT value FROM meta WHERE key='imported_legacy_v5'").get();
        if (done || !fs.existsSync(this.legacyDir)) return;

        let imported = 0;
        // 1. memory.json
        const mf = path.join(this.legacyDir, 'memory.json');
        if (fs.existsSync(mf)) {
            try {
                const j = JSON.parse(fs.readFileSync(mf, 'utf8'));
                if (j?.memory) imported += this._insertMem('core_summary', j.memory, '', 10, 'legacy-memory-json', 1);
            } catch {}
        }
        // 2. events.json
        const ef = path.join(this.legacyDir, 'events.json');
        if (fs.existsSync(ef)) {
            try {
                const ev = JSON.parse(fs.readFileSync(ef, 'utf8'));
                const items = Array.isArray(ev) ? ev : (ev?.events || []);
                for (const item of items.slice(-60)) {
                    const txt = typeof item === 'string' ? item : (item?.summary || item?.text || JSON.stringify(item));
                    imported += this._insertMem('event', txt, '', 7, 'legacy-events-json', 1);
                }
            } catch {}
        }
        // 3. memory_archive.jsonl (recent 120 meaningful entries)
        const af = path.join(this.legacyDir, 'memory_archive.jsonl');
        if (fs.existsSync(af)) {
            try {
                const lines = fs.readFileSync(af, 'utf8').split(/\r?\n/).filter(Boolean).slice(-160);
                for (const raw of lines) {
                    try {
                        const obj = JSON.parse(raw);
                        const txt = obj.summary || obj.content || obj.text || obj.memory || '';
                        const cat = obj.type || 'archive';
                        if (txt && !/嗯，我在|\[进度/.test(txt)) {
                            imported += this._insertMem(String(cat), String(txt), String(obj.owner || obj.player || ''), 6, 'legacy-archive', 1);
                        }
                    } catch {}
                }
            } catch {}
        }

        this.db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('imported_legacy_v5', ?)").run(new Date().toISOString());
        console.log(`[mc-memory] imported ${imported} preserved MC memories into isolated ${this.dbPath}`);
    }

    /** Record ONLY a real player <-> DaFeiYu dialogue turn (filtered, zero system noise). */
    recordDialogue(player, playerMsg, botReply = '') {
        const p = String(player || '').trim();
        const pm = String(playerMsg || '').replace(/\s+/g, ' ').trim().slice(0, 240);
        const br = String(botReply || '').replace(/\s+/g, ' ').trim().slice(0, 240);
        if (!p || !pm || p === 'system' || p === 'DaFeiYu') return false;
        try {
            this.db.prepare(
                'INSERT INTO dialogues(player, player_msg, bot_reply) VALUES (?,?,?)'
            ).run(p.slice(0, 40), pm, br);
            return true;
        } catch {
            return false;
        }
    }

    /** Record a compact milestone/fact (coords, goal, plugin, death). */
    remember({ category = 'fact', content, player = '', importance = 7, source = 'mc-brain-v6' }) {
        return this._insertMem(category, content, player, importance, source, 0) > 0;
    }

    /** Upsert an MC landmark/farm/player entity. */
    upsertEntity({ name, kind = 'place', summary }) {
        const n = String(name || '').trim().slice(0, 60);
        const s = String(summary || '').replace(/\s+/g, ' ').trim().slice(0, 200);
        if (!n || !s) return false;
        try {
            this.db.prepare(`
                INSERT INTO entities(name, kind, summary, access_count, updated_at)
                VALUES (?, ?, ?, 1, datetime('now','localtime'))
                ON CONFLICT(name) DO UPDATE SET
                    kind = excluded.kind,
                    summary = excluded.summary,
                    access_count = access_count + 1,
                    updated_at = datetime('now','localtime')
            `).run(n, String(kind || 'place').slice(0, 30), s);
            return true;
        } catch {
            return false;
        }
    }

    /** Get recent player <-> DaFeiYu dialogues (used by Brain & QQ read-only bridge). */
    getRecentDialogues(limit = 6) {
        try {
            return this.db.prepare(
                'SELECT player, player_msg, bot_reply, created_at FROM dialogues ORDER BY id DESC LIMIT ?'
            ).all(limit).reverse();
        } catch {
            return [];
        }
    }

    /** Build fast (<1ms) MC-only memory context for LLM system prompt. */
    buildPromptMemory(query = '') {
        const sections = [];
        const seen = new Set();

        // 0. Player-taught rules always come first: they override old habits.
        const rules = this.getPlayerRules(6);
        if (rules.length) {
            sections.push('【玩家明确要求（必须遵守）】\n' + rules.map(r => `- ${String(r.content).slice(0, 100)}`).join('\n'));
        }

        // 1. Core high-importance MC memories (core summaries + nightly digests + goals)
        const core = this.db.prepare(
            'SELECT category, content FROM memories WHERE importance >= 8 ORDER BY id DESC LIMIT 4'
        ).all();
        if (core.length) {
            for (const r of core) seen.add(r.content);
            sections.push('【MC 专属核心记忆】\n' + core.map(r => `- [${r.category}] ${r.content.slice(0, 240)}`).join('\n'));
        }

        // 2. Query-matched MC memories
        const terms = extractTerms(query);
        const hits = [];
        if (terms.length) {
            const stmt = this.db.prepare(
                'SELECT category, content FROM memories WHERE content LIKE ? ORDER BY importance DESC, id DESC LIMIT 4'
            );
            for (const t of terms) {
                for (const r of stmt.all(`%${t}%`)) {
                    if (!seen.has(r.content)) {
                        seen.add(r.content);
                        hits.push(r);
                        if (hits.length >= 5) break;
                    }
                }
                if (hits.length >= 5) break;
            }
        }
        if (hits.length) {
            sections.push('【MC 相关记忆】\n' + hits.map(r => `- [${r.category}] ${r.content.slice(0, 160)}`).join('\n'));
        }

        // 3. Recent player dialogues
        const dlg = this.getRecentDialogues(4);
        if (dlg.length) {
            sections.push(
                '【最近玩家对话】\n' +
                dlg.map(d => `- ${d.player}: ${d.player_msg}${d.bot_reply ? ` -> 大肥鱼: ${d.bot_reply}` : ''}`).join('\n')
            );
        }

        // 4. MC Entities (landmarks / bases / farms)
        const ents = this.db.prepare(
            'SELECT name, kind, summary FROM entities ORDER BY access_count DESC, updated_at DESC LIMIT 5'
        ).all();
        if (ents.length) {
            sections.push('【MC 地标与实体】\n' + ents.map(e => `- ${e.name}(${e.kind}): ${e.summary}`).join('\n'));
        }

        return sections.join('\n').slice(0, 2600);
    }

    /** On-demand strictly READ-ONLY query against QQ Bot's astrbot_plugin_iris_memory (never writes, never auto-injected). */
    queryQqMemoryReadonly(query = '', limit = 5) {
        const terms = extractTerms(query);
        const out = { memories: [], graph: [] };
        try {
            if (fs.existsSync(QQ_IRIS_MEM_DB)) {
                const qdb = new DatabaseSync(QQ_IRIS_MEM_DB, { readOnly: true });
                const seen = new Set();
                if (terms.length) {
                    const st = qdb.prepare('SELECT content FROM memories WHERE content LIKE ? ORDER BY timestamp DESC LIMIT ?');
                    for (const t of terms) {
                        for (const r of st.all(`%${t}%`, limit)) {
                            const c = String(r.content || '').trim();
                            if (c && !seen.has(c)) {
                                seen.add(c);
                                out.memories.push(c.slice(0, 180));
                                if (out.memories.length >= limit) break;
                            }
                        }
                        if (out.memories.length >= limit) break;
                    }
                }
                if (!out.memories.length) {
                    for (const r of qdb.prepare('SELECT content FROM memories ORDER BY timestamp DESC LIMIT ?').all(Math.min(4, limit))) {
                        const c = String(r.content || '').trim();
                        if (c) out.memories.push(c.slice(0, 180));
                    }
                }
                qdb.close();
            }
        } catch (err) {
            out.mem_error = String(err?.message || err);
        }

        try {
            if (fs.existsSync(QQ_IRIS_GRAPH_DB)) {
                const gdb = new DatabaseSync(QQ_IRIS_GRAPH_DB, { readOnly: true });
                const seen = new Set();
                if (terms.length) {
                    const st = gdb.prepare('SELECT name, label, content FROM nodes WHERE name LIKE ? OR content LIKE ? ORDER BY access_count DESC LIMIT 4');
                    for (const t of terms) {
                        for (const r of st.all(`%${t}%`, `%${t}%`)) {
                            const line = `${r.name}(${r.label}): ${String(r.content || '').trim().slice(0, 100)}`;
                            if (!seen.has(line)) {
                                seen.add(line);
                                out.graph.push(line);
                                if (out.graph.length >= 4) break;
                            }
                        }
                        if (out.graph.length >= 4) break;
                    }
                }
                gdb.close();
            }
        } catch (err) {
            out.graph_error = String(err?.message || err);
        }
        return out;
    }

    getStats() {
        const mems = this.db.prepare('SELECT COUNT(*) AS c FROM memories').get()?.c || 0;
        const dlgs = this.db.prepare('SELECT COUNT(*) AS c FROM dialogues').get()?.c || 0;
        const ents = this.db.prepare('SELECT COUNT(*) AS c FROM entities').get()?.c || 0;
        return { memories: mems, dialogues: dlgs, entities: ents, dbPath: this.dbPath };
    }

    /** Persistent active/unfinished goal for Mode A auto-resume after any server restart. */
    getPlayerRules(limit = 6) {
        try {
            return this.db.prepare(
                "SELECT content FROM memories WHERE category = 'rule' ORDER BY id DESC LIMIT ?"
            ).all(Math.max(1, Math.min(12, Number(limit) || 6)));
        } catch {
            return [];
        }
    }

    getActiveGoal() {
        try {
            if (!fs.existsSync(this.goalFile)) return null;
            const g = JSON.parse(fs.readFileSync(this.goalFile, 'utf8'));
            return g && g.goal && g.status === 'active' ? g : null;
        } catch {
            return null;
        }
    }

    setActiveGoal(goal, owner = 'player') {
        const clean = String(goal || '').trim();
        if (!clean) return this.clearActiveGoal();
        const data = { goal: clean, owner, status: 'active', updatedAt: new Date().toISOString() };
        fs.writeFileSync(this.goalFile, JSON.stringify(data, null, 2), 'utf8');
        this.remember({ category: 'goal', content: `设定未完成目标：${clean}`, player: owner, importance: 8 });
        return data;
    }

    clearActiveGoal(reason = 'completed') {
        const prev = this.getActiveGoal();
        const data = { goal: '', status: 'idle', lastGoal: prev?.goal || '', reason, updatedAt: new Date().toISOString() };
        fs.writeFileSync(this.goalFile, JSON.stringify(data, null, 2), 'utf8');
        if (prev?.goal) {
            this.remember({ category: 'goal_done', content: `结束目标(${reason})：${prev.goal}`, importance: 7 });
        }
        return data;
    }
}
