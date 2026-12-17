// 热加载插件技能：目录解析、目标排序、只读推荐、带实时校验的执行。
//
// body 通过 list_plugins / use_plugin 暴露 plugins/library/ 里的纯生存插件。
// 这一层不做关键词路由：先 embedding 相似度 + 成功率先验排序，由 planner 在候选
// 里自己选；执行前再用 list_plugins 的实时目录校验 plugin_name，避免调用一个
// 已经不存在的插件（插件会被热加载、也会被下线）。
//
// 注意：与 plugin_router.mjs 保持独立（那边还没并入主线），这里只复用
// skill_library.mjs 的 embed/cosine。

import {
    defineSkill, notFailed, textOf,
} from './_core.mjs';
import { embed, cosine, successPrior } from '../skill_library.mjs';

const LIST_TIMEOUT_MS = 8_000;
// 插件是整段确定性行为（收一片麦、整理一箱杂物），给足时间，由 signal 负责中止。
const USE_TIMEOUT_MS = 300_000;

/** 解析 body `list_plugins` 输出：`- name (v1): desc`。 */
export function parsePluginList(text) {
    const out = [];
    for (const line of String(text ?? '').split(/\r?\n/)) {
        const m = line.match(/^\s*-\s*([a-z0-9_]+)\s*\(v([^)]+)\)\s*:\s*(.+)$/i);
        if (m) out.push({ name: m[1], version: String(m[2]).trim(), description: m[3].trim() });
    }
    return out;
}

/** 单插件打分：0.8 * 目标相关性（余弦）+ 0.2 * 成功率。 */
export function scorePlugin(goal, plugin, stats = {}) {
    const sim = cosine(embed(String(goal ?? '')), embed(`${plugin?.name || ''} ${plugin?.description || ''}`));
    const prior = successPrior(stats?.[plugin?.name]);
    return 0.8 * sim + 0.2 * prior;
}

/** 按目标给实时插件目录排序，返回 [{name, version, description, score}]。 */
export function rankPlugins(goal, plugins, stats = {}, limit = 5) {
    const k = Math.max(1, Math.min(5, Math.floor(Number(limit) || 5)));
    return (plugins || [])
        .filter(p => p?.name)
        .map(p => ({
            name: p.name,
            version: p.version || '',
            description: p.description || '',
            score: Math.round(scorePlugin(goal, p, stats) * 1e4) / 1e4,
        }))
        .sort((a, b) => (b.score - a.score) || a.name.localeCompare(b.name))
        .slice(0, k);
}

/** 给 planner 的「可用热加载插件」提示；没有插件就返回空串。 */
export function pluginPrompt(ranked) {
    if (!ranked?.length) return '';
    return [
        '可用热加载插件（按当前目标排序；要调用时用 use_plugin 并传 plugin_name）：',
        ...ranked.slice(0, 5).map(p => `- ${p.name}: ${String(p.description || '').slice(0, 120)}`),
    ].join('\n');
}

function clampInt(value, min, max, fallback) {
    const n = Math.round(Number(value));
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, n));
}

/** 拉实时目录；失败时抛出，由调用方决定怎么报错。 */
async function fetchCatalog(ctx, { signal } = {}) {
    const res = await ctx.bus.run('list_plugins', {}, { priority: 50, timeoutMs: LIST_TIMEOUT_MS, signal });
    return parsePluginList(textOf(res));
}

export const pluginSkills = {
    plugin_list: defineSkill({
        id: 'plugin_list',
        tool: 'list_plugins',
        description: '列出 body 当前注册的热加载插件（名称/版本/说明），用于确认能调用什么。',
        tags: ['plugin', 'plugins', '插件', '热加载', '目录'],
        risk: 'low',
        schema: { type: 'object', properties: {}, additionalProperties: false },
        verify(before, after, args, result) {
            const text = textOf(result);
            const hasCatalog = text.includes('插件') || text.includes('暂无');
            return {
                ok: hasCatalog && notFailed(text),
                reason: text.slice(0, 160) || '没有返回插件目录',
            };
        },
    }),

    use_plugin: defineSkill({
        id: 'use_plugin',
        description: '运行一个已注册的热加载插件；plugin_name 必须先由 plugin_list 的实时目录确认。',
        tags: ['plugin', 'plugins', '插件', '热加载', '执行'],
        risk: 'medium',
        // 不再用 enum 限制：插件会被热加载，写死名单会立刻过期。
        schema: {
            type: 'object',
            properties: {
                plugin_name: { type: 'string', description: '插件名，来自 plugin_list / plugin_for 的实时目录' },
                params: { type: 'object', description: '插件参数，按插件说明传（可选）' },
            },
            required: ['plugin_name'],
            additionalProperties: false,
        },
        async run(ctx, args, { signal } = {}) {
            const name = String(args?.plugin_name ?? '').trim();
            let plugins = [];
            try {
                plugins = await fetchCatalog(ctx, { signal });
            } catch (err) {
                return { text: `没有拿到热加载插件目录：${err?.message || err}` };
            }
            const available = plugins.map(p => p.name);
            // 不存在的名字不发给 body：body 那边的报错更含糊，这里直接给出目录。
            if (!name || !available.includes(name)) {
                return { text: `没有这个插件：${name || '(空)'}。可用：${available.join(', ') || '暂无'}` };
            }
            const payload = args?.params ? { plugin_name: name, params: args.params } : { plugin_name: name };
            const res = await ctx.bus.run('use_plugin', payload, {
                priority: 50, timeoutMs: USE_TIMEOUT_MS, signal,
            });
            return { text: textOf(res) };
        },
        verify(before, after, args, result) {
            const text = textOf(result);
            // body 的「未找到热加载插件」不含 FAIL_RE 里的词，必须单独挡掉。
            const ok = text.trim().length > 0 && notFailed(text) && !/未找到|失败|异常/.test(text);
            return { ok, reason: text.slice(0, 160) || `插件 ${args?.plugin_name} 没有返回内容` };
        },
    }),

    plugin_for: defineSkill({
        id: 'plugin_for',
        description: '只读推荐：按当前目标对实时插件目录排序，给出最值得用的插件，不执行任何插件。',
        tags: ['plugin', 'plugins', '插件', '推荐', '选择'],
        risk: 'low',
        schema: {
            type: 'object',
            properties: {
                goal: { type: 'string', description: '当前目标（越具体越好，例如「把背包杂物整理进箱子」）' },
                k: { type: 'integer', minimum: 1, maximum: 5, description: '返回几个候选，默认 3' },
            },
            required: ['goal'],
            additionalProperties: false,
        },
        async run(ctx, args, { signal } = {}) {
            const goal = String(args?.goal ?? '').trim();
            let plugins = [];
            try {
                plugins = await fetchCatalog(ctx, { signal });
            } catch (err) {
                return { text: `没有拿到热加载插件目录：${err?.message || err}` };
            }
            if (!plugins.length) return { text: '暂无热加载插件可用。' };
            const k = clampInt(args?.k, 1, 5, 3);
            const ranked = rankPlugins(goal, plugins, {}, k);
            return {
                text: [
                    `按目标「${goal}」推荐的插件：`,
                    ...ranked.map(p => `- ${p.name} (${p.score.toFixed(2)}): ${String(p.description).slice(0, 100)}`),
                ].join('\n'),
                plugins: ranked,
            };
        },
        verify(before, after, args, result) {
            const text = textOf(result);
            return { ok: text.trim().length > 0, reason: text.slice(0, 160) || '没有给出插件推荐' };
        },
    }),
};
