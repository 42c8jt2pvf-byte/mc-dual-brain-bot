import test from 'node:test';
import assert from 'node:assert/strict';
import { parsePluginList, rankPlugins, pluginPrompt } from '../plugin_router.mjs';

const LIST = `已注册热加载插件（3个）：
- lure_and_breed (v1): 确定性赶牛/赶羊/赶猪/赶鸡并繁殖插件，支持 {animal, target}
- chest_organizer (v1): 自动整理附近箱子，把多余杂物批量存入附近箱子
- wheat_bread_auto (v1): 自动收割成熟小麦、原地补种、合成面包并存入箱子`;

test('parses the live plugin catalog', () => {
    const plugins = parsePluginList(LIST);
    assert.equal(plugins.length, 3);
    assert.equal(plugins[1].name, 'chest_organizer');
    assert.match(plugins[2].description, /小麦/);
});

test('routes a chest goal to the organizer without keyword rules', () => {
    const ranked = rankPlugins('把背包里的杂物整理进箱子', parsePluginList(LIST), {}, 3);
    assert.equal(ranked[0].name, 'chest_organizer');
});

test('learned success breaks ties and prompt lists real names', () => {
    const plugins = parsePluginList(LIST);
    const ranked = rankPlugins('繁殖牛羊', plugins, { lure_and_breed: { ok: 4, fail: 0 } }, 3);
    assert.equal(ranked[0].name, 'lure_and_breed');
    assert.match(pluginPrompt(ranked), /lure_and_breed/);
});
