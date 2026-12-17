import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyChat, stripUrgency, statusLine, whyLine } from '../chat_control.mjs';

test('urgent command is recognized and stripped to a goal', () => {
    const intent = classifyChat('现在马上把矿挖完');
    assert.equal(intent.urgent, true);
    assert.equal(stripUrgency('现在马上把矿挖完'), '把矿挖完');
});

test('status and why questions are separate intents', () => {
    assert.equal(classifyChat('在干嘛呢').status, true);
    assert.equal(classifyChat('为什么用铁镐挖').why, true);
    assert.equal(classifyChat('为什么用铁镐挖').status, false);
});

test('correction becomes a rule, but pure chat and stop do not', () => {
    assert.equal(classifyChat('不要隔空挖，挖完捡起来').corrective, true);
    assert.equal(classifyChat('挖矿还是如此硬核').corrective, false);
    assert.equal(classifyChat('停下').stop, true);
    assert.equal(classifyChat('停下').corrective, false);
});

test('status line reports the real running step and last failure', () => {
    const text = statusLine({
        state: { health: 14, food: 12 },
        task: { status: 'running', cursor: 1, planLength: 3, current: { skill: 'collect' }, paused: false },
        lastStep: { skill: 'goto', ok: false, reason: '寻路超时' },
        skillHint: () => '挖矿',
        where: '-317,63,130',
    });
    assert.match(text, /正在挖矿，第2\/3步/);
    assert.match(text, /上一步goto失败/);
});

test('why line explains the last step from real arguments', () => {
    const text = whyLine({
        task: { status: 'running', cursor: 0, planLength: 2, current: { skill: 'smelt' } },
        lastStep: { skill: 'goto', args: { x: -321, y: 63, z: 129 }, ok: true, reason: '已到达' },
        skillHint: (s) => s === 'goto' ? '走路' : '烧炼',
    });
    assert.match(text, /上一步走路/);
    assert.match(text, /成功了/);
    assert.match(text, /现在做烧炼/);
});
