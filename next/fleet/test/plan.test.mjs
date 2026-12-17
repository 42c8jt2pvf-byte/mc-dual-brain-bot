import test from 'node:test';
import assert from 'node:assert/strict';
import { planFleet } from '../plan.mjs';

function base(instances) {
    return { root: './instances', instances };
}

test('accepts isolated instances on different servers', () => {
    const plan = planFleet(base([
        { id: 'dfy-01', username: 'DaFeiYu01', server: { host: 'a.example.com', port: 25565 } },
        { id: 'dfy-02', username: 'DaFeiYu02', server: { host: 'b.example.com', port: 25565 } },
    ]), { baseDir: '/srv/fleet' });
    assert.equal(plan.ok, true, plan.errors.join('; '));
    assert.equal(plan.instances.length, 2);
    assert.notEqual(plan.instances[0].bodyPort, plan.instances[1].bodyPort);
    assert.notEqual(plan.instances[0].brainPort, plan.instances[1].brainPort);
    assert.match(plan.instances[0].env.BRAIN_STATE_DIR, /dfy-01/);
});

test('rejects duplicate id, duplicate username, and same server+username', () => {
    const plan = planFleet(base([
        { id: 'dfy-01', username: 'DaFeiYu', server: { host: 'a', port: 25565 } },
        { id: 'dfy-01', username: 'DaFeiYu', server: { host: 'a', port: 25565 } },
    ]));
    assert.equal(plan.ok, false);
    assert.ok(plan.errors.some(e => /duplicate/.test(e)));
    assert.ok(plan.errors.some(e => /same username/.test(e)));
});

test('rejects port collisions', () => {
    const plan = planFleet(base([
        { id: 'a-01', username: 'BotA', server: { host: 'a', port: 25565 }, bodyPort: 39000, brainPort: 40000 },
        { id: 'b-01', username: 'BotB', server: { host: 'b', port: 25565 }, bodyPort: 39000, brainPort: 40001 },
    ]));
    assert.equal(plan.ok, false);
    assert.ok(plan.errors.some(e => /collides/.test(e)));
});

test('rejects ids that escape the root', () => {
    const plan = planFleet(base([
        { id: '../evil', username: 'BotA', server: { host: 'a', port: 25565 } },
    ]), { baseDir: '/srv/fleet' });
    assert.equal(plan.ok, false);
    assert.ok(plan.errors.some(e => /id must match/.test(e)));
});
