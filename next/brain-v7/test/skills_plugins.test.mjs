// 契约测试：热加载插件的目录解析、目标排序与执行前实时校验。
//
// 不碰 Minecraft：fake ctx 的 bus.run 记录调用顺序，重点验证
// 「未知插件不会被转发给 body」和「假成功不能被 verify 放过」。

import test from 'node:test';
import assert from 'node:assert/strict';
import {
    parsePluginList, rankPlugins, pluginPrompt, pluginSkills,
} from '../skills/plugins.mjs';

const LIST = `已注册热加载插件（3个）：
- lure_and_breed (v1): 确定性赶牛/赶羊/赶猪/赶鸡并繁殖插件，支持 {animal, target}
- chest_organizer (v1): 自动整理附近箱子，把多余杂物批量存入附近箱子
- wheat_bread_auto (v1): 自动收割成熟小麦、原地补种、合成面包并存入箱子`;

function makeCtx(responses = {}) {
    const calls = [];
    return {
        calls,
        body: { async getState() { return {}; } },
        bus: {
            async run(name, args, opts = {}) {
                calls.push({ name, args, opts });
                const res = responses[name];
                if (res === undefined) throw new Error(`unexpected tool ${name}`);
                return { text: typeof res === 'function' ? res(args) : res };
            },
        },
        log() {},
    };
}

test('parsePluginList 解析实时目录的 3 个插件', () => {
    const plugins = parsePluginList(LIST);
    assert.equal(plugins.length, 3);
    assert.deepEqual(plugins.map(p => p.name), ['lure_and_breed', 'chest_organizer', 'wheat_bread_auto']);
    assert.equal(plugins[1].version, '1');
    assert.match(plugins[2].description, /小麦/);
    assert.deepEqual(parsePluginList('暂无自定义插件。'), []);
});

test('rankPlugins 按目标排序，不靠关键词路由', () => {
    const plugins = parsePluginList(LIST);
    assert.equal(rankPlugins('整理背包', plugins, {}, 3)[0].name, 'chest_organizer');
    assert.equal(rankPlugins('收小麦做面包', plugins, {}, 3)[0].name, 'wheat_bread_auto');
    // 成功率先验可以把相邻候选顶上去，但不会凭空高于完全不相关的插件。
    const stats = { chest_organizer: { ok: 3, fail: 0 } };
    const ranked = rankPlugins('整理背包', plugins, stats, 3);
    assert.equal(ranked[0].name, 'chest_organizer');
    assert.match(pluginPrompt(ranked), /chest_organizer/);
    assert.equal(pluginPrompt([]), '');
});

test('use_plugin 遇到未知插件先列目录、不调用 use_plugin', async () => {
    const ctx = makeCtx({ list_plugins: LIST });
    const out = await pluginSkills.use_plugin.run(ctx, { plugin_name: 'auto_fish' }, {});
    assert.match(out.text, /没有这个插件/);
    assert.match(out.text, /chest_organizer/, '失败文本要给出真实可用目录');
    assert.deepEqual(ctx.calls.map(c => c.name), ['list_plugins'], '未知插件不能被转发给 body');
});

test('use_plugin 正常路径调用 body 且 verify 通过', async () => {
    const ctx = makeCtx({ list_plugins: LIST, use_plugin: '插件 chest_organizer 完成：已存入 12 件杂物' });
    const args = { plugin_name: 'chest_organizer', params: { mode: 'deposit' } };
    const res = await pluginSkills.use_plugin.run(ctx, args, {});
    assert.deepEqual(ctx.calls.map(c => c.name), ['list_plugins', 'use_plugin']);
    assert.deepEqual(ctx.calls[1].args, args);
    const verdict = pluginSkills.use_plugin.verify({}, {}, args, res);
    assert.equal(verdict.ok, true, verdict.reason);
});

test('use_plugin verify 拒绝「未找到热加载插件」与空返回', () => {
    const notFound = pluginSkills.use_plugin.verify({}, {}, { plugin_name: 'auto_fish' }, {
        text: '未找到热加载插件 auto_fish（可用：chest_organizer）。',
    });
    assert.equal(notFound.ok, false);
    const empty = pluginSkills.use_plugin.verify({}, {}, { plugin_name: 'auto_fish' }, { text: '' });
    assert.equal(empty.ok, false);
});

test('plugin_for 只读推荐返回插件文本', async () => {
    const ctx = makeCtx({ list_plugins: LIST });
    const out = await pluginSkills.plugin_for.run(ctx, { goal: '整理背包', k: 2 }, {});
    assert.deepEqual(ctx.calls.map(c => c.name), ['list_plugins']);
    assert.match(out.text, /chest_organizer/);
    assert.equal(out.plugins.length, 2);
    assert.equal(out.plugins[0].name, 'chest_organizer');
    const verdict = pluginSkills.plugin_for.verify({}, {}, { goal: '整理背包' }, out);
    assert.equal(verdict.ok, true, verdict.reason);
});
