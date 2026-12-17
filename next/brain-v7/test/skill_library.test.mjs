// 契约测试：Voyager 风格技能库的检索、学习与持久化。
//
// 不碰 Minecraft：只验证「同一文本同一向量」「相关目标排前」「成功率会推高分
// 数」「落盘往返一致」这些可证伪的性质。

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
    tokenize, embed, cosine, SkillLibrary, skillPromptCandidates, successPrior,
} from '../skill_library.mjs';

const MINE_IRON = {
    id: 'mine_iron',
    goal: '挖 8 个铁矿石',
    tags: ['mining', 'iron', '挖矿'],
    steps: [{ skill: 'mine', args: { block_name: 'iron_ore', count: 8 } }],
    source: 'handwritten',
    verified: true,
};

const ORGANIZE_CHEST = {
    id: 'organize_chest',
    goal: '整理箱子里的杂物',
    tags: ['storage', '整理'],
    steps: [{ skill: 'organize', args: {} }],
    source: 'handwritten',
    verified: true,
};

function makeLibrary() {
    const lib = new SkillLibrary();
    lib.add(MINE_IRON);
    lib.add(ORGANIZE_CHEST);
    return lib;
}

test('tokenize 切中文 2-gram、英文小写分词并去停用词', () => {
    assert.deepEqual(tokenize('挖铁矿'), ['挖铁', '铁矿']);
    const mixed = tokenize('Mine 8 iron_ore 铁矿石');
    assert.ok(mixed.includes('mine'));
    assert.ok(mixed.includes('iron_ore'));
    assert.ok(mixed.includes('iron'), 'underscore 词要拆开给英文目标命中');
    assert.ok(mixed.includes('ore'));
    assert.deepEqual(mixed.slice(-2), ['铁矿', '矿石']);
    assert.deepEqual(tokenize('the iron and 的'), ['iron'], '停用词与纯数字不进词表');
});

test('embed 确定性且 L2 归一化', () => {
    const a = embed('挖 8 个铁矿石');
    const b = embed('挖 8 个铁矿石');
    assert.deepEqual(a, b, '相同文本必须得到相同向量');
    assert.equal(a.length, 256);
    const norm = Math.sqrt(a.reduce((s, x) => s + x * x, 0));
    assert.ok(Math.abs(norm - 1) < 1e-9, `模长应约等于 1，实际 ${norm}`);
    assert.equal(embed('挖铁矿', 64).length, 64);
    assert.ok(Math.abs(cosine(a, b) - 1) < 1e-9);
    assert.ok(cosine(a, embed('整理箱子里的杂物')) < 0.5, '无关文本余弦明显低于相关文本');
});

test('search 用相似度找回相关技能，不相关技能分数更低', () => {
    const lib = makeLibrary();
    const results = lib.search('挖铁矿');
    assert.equal(results[0].id, 'mine_iron');
    assert.deepEqual(results[0].steps, MINE_IRON.steps);
    assert.equal(results[0].verified, true);
    assert.ok(results[0].score >= 0.15, `相关技能分数应过阈值，实际 ${results[0].score}`);

    // 用 minScore=0 把全部候选摊开，验证排序而不是过滤。
    const all = lib.search('挖铁矿', { k: 5, minScore: 0 });
    const mine = all.find(r => r.id === 'mine_iron');
    const other = all.find(r => r.id === 'organize_chest');
    assert.ok(other && other.score < mine.score, '不相关技能分数必须更低');
    assert.ok(lib.search('挖铁矿').every(r => r.id !== 'organize_chest'), '默认阈值下不相关技能被滤掉');
});

test('recordOutcome 两次成功后同一 query 分数上升', () => {
    const lib = makeLibrary();
    const before = lib.search('挖铁矿').find(r => r.id === 'mine_iron').score;
    assert.ok(Math.abs(successPrior({ ok: 0, fail: 0 }) - 0.5) < 1e-9);
    const stats = lib.recordOutcome('mine_iron', true, '背包多了 8 个 iron_ore');
    assert.equal(stats.ok, 1);
    assert.equal(stats.fail, 0);
    assert.equal(stats.lastReason, '背包多了 8 个 iron_ore');
    lib.recordOutcome('mine_iron', true, '再次成功');
    const after = lib.search('挖铁矿').find(r => r.id === 'mine_iron').score;
    assert.ok(after > before, `成功率提高后分数应上升：${before} -> ${after}`);
    assert.equal(lib.get('mine_iron').stats.ok, 2);
    assert.equal(lib.recordOutcome('no_such_skill', true), null);
});

test('save/load 往返一致且不留 .tmp', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-library-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'skills.json');

    const lib = new SkillLibrary({ file });
    lib.add(MINE_IRON);
    lib.add(ORGANIZE_CHEST);
    lib.recordOutcome('mine_iron', true, '成功');
    lib.recordOutcome('mine_iron', false, '工具超时');
    lib.save();
    assert.equal(fs.existsSync(`${file}.tmp`), false, '原子写完成后不能残留 .tmp');

    const loaded = SkillLibrary.load(file);
    assert.deepEqual(loaded.list(), lib.list(), 'save/load 后技能与战绩一致');
    const before = lib.search('挖铁矿')[0];
    const after = loaded.search('挖铁矿')[0];
    assert.equal(after.id, before.id);
    assert.equal(after.score, before.score);
    assert.deepEqual(after.steps, before.steps);
});

test('verifiedOnly 只返回已验证技能', () => {
    const lib = makeLibrary();
    lib.add({ ...MINE_IRON, id: 'mine_iron_guess', verified: false });
    const ids = lib.search('挖铁矿', { verifiedOnly: true }).map(r => r.id);
    assert.deepEqual(ids, ['mine_iron']);
    const loose = lib.search('挖铁矿', { verifiedOnly: false }).map(r => r.id);
    assert.ok(loose.includes('mine_iron_guess'));
});

test('skillPromptCandidates 最多 5 行且含 id、目标与分数', () => {
    const results = Array.from({ length: 7 }, (_, i) => ({
        id: `skill_${i}`, goal: `目标 ${i}`, score: 0.9 - i * 0.1, stats: {}, verified: true,
    }));
    const text = skillPromptCandidates(results);
    const lines = text.split('\n');
    assert.equal(lines.length, 5);
    assert.match(lines[0], /skill_0/);
    assert.match(lines[0], /目标 0/);
    assert.match(lines[0], /0\.90/);
    assert.equal(skillPromptCandidates([]), '');
});
