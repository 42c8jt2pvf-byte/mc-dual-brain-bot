import test from 'node:test';
import assert from 'node:assert/strict';
import { SKILLS } from '../skills.mjs';

test('terrain verify rejects a body-not-ready placeholder', () => {
    const verdict = SKILLS.terrain.verify({}, {}, { radius: 8 }, { text: '地形图长度不足，可能 body 未就绪' });
    assert.equal(verdict.ok, false);
});

test('terrain verify accepts a real top-down map', () => {
    const verdict = SKILLS.terrain.verify({}, {}, { radius: 8 }, {
        text: '北(-Z) 俯视图 中心(0,64,0) 半径8 | X: -8..8, Z: -8..8\n图例: @自己 W水 =麦田 B箱',
    });
    assert.equal(verdict.ok, true);
});
