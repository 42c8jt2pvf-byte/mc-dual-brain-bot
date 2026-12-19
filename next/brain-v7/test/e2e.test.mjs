import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

function listen(server) {
    return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function json(res, code, obj) {
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(obj));
}

function makeFakeBody() {
    const state = {
        connected: true, username: 'DaFeiYu',
        position: { x: 0, y: 64, z: 0 }, health: 20, food: 10,
        inventory: { apple: 1 }, freeSlots: 20,
        nearbyEntities: [], env: { inWater: false, oxygen: 20 },
        timeOfDay: 1000, isDay: true, timeHint: '白天',
        onlineHumans: ['Steve'], knownChestsSummary: [], droppedItems: [], recentEvents: [],
        toolDurability: [], heldItem: 'air', armor: [],
    };
    const calls = [];
    const tools = ['get_state', 'scan_area', 'get_terrain_map', 'go_to_position', 'go_to_player', 'stop_action',
        'collect_blocks', 'craft_item', 'equip_item', 'give_to_player', 'attack_entity', 'sleep_in_bed', 'chat',
        'place_block', 'dig_block', 'use_on_block', 'interact_entity', 'chest_action', 'smelt_item', 'eat_food',
        'toss_item', 'clear_furnace', 'pickup_nearby_items', 'till_and_sow', 'place_torch_here', 'move_away',
        'follow_player', 'defend_self', 'go_to_surface', 'dig_down', 'villager_trade', 'list_plugins', 'use_plugin'];
    const server = http.createServer(async (req, res) => {
        if (req.method === 'GET' && req.url === '/events') {
            res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
            res.write('event: hello\ndata: {"connected":true}\n\n');
            const timer = setInterval(() => res.write(': ping\n\n'), 1000);
            req.on('close', () => clearInterval(timer));
            return;
        }
        if (req.method !== 'POST' || req.url !== '/mcp') return json(res, 404, {});
        let data = '';
        for await (const chunk of req) data += chunk;
        let msg;
        try { msg = JSON.parse(data); } catch { return json(res, 400, {}); }
        const reply = (result) => json(res, 200, { jsonrpc: '2.0', id: msg.id, result });
        if (msg.method === 'initialize') {
            return reply({ protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'fake-body', version: '1' } });
        }
        if (msg.method === 'tools/list') {
            return reply({ tools: tools.map(name => ({ name, description: name, inputSchema: { type: 'object' } })) });
        }
        if (msg.method === 'tools/call') {
            const name = msg.params?.name;
            const args = msg.params?.arguments || {};
            calls.push({ name, args });
            if (name === 'get_state') {
                return reply({ content: [{ type: 'text', text: JSON.stringify(state) }] });
            }
            if (name === 'eat_food') {
                state.food = 20; state.health = 20;
                return reply({ content: [{ type: 'text', text: `已吃下 ${args.food_name || 'apple'}（当前饱食度 20/20，血量 20/20）。` }] });
            }
            if (name === 'go_to_position') {
                state.position = { x: args.x, y: args.y, z: args.z };
                return reply({ content: [{ type: 'text', text: `已到达 (${args.x}, ${args.y}, ${args.z})。` }] });
            }
            if (name === 'chat') {
                return reply({ content: [{ type: 'text', text: `已发送公屏消息：${args.message}` }] });
            }
            if (name === 'chest_action') {
                if (args.action === 'deposit' && args.item_name) {
                    const have = state.inventory[args.item_name] || 0;
                    const put = Math.min(have, Number(args.count) || have);
                    state.inventory[args.item_name] = have - put;
                    return reply({ content: [{ type: 'text', text: `已存入 ${put} 个 ${args.item_name} 到箱子。` }] });
                }
                return reply({ content: [{ type: 'text', text: '箱子内容：空' }] });
            }
            if (name === 'stop_action') {
                return reply({ content: [{ type: 'text', text: '已立即停止当前动作。' }] });
            }
            return reply({ content: [{ type: 'text', text: 'ok' }] });
        }
        return json(res, 200, { jsonrpc: '2.0', id: msg.id, error: { message: 'unknown method' } });
    });
    return { server, state, calls };
}

function makeFakeOpenAI() {
    const server = http.createServer(async (req, res) => {
        if (req.method !== 'POST' || req.url !== '/v1/chat/completions') return json(res, 404, {});
        let data = '';
        for await (const chunk of req) data += chunk;
        let body = {};
        try { body = JSON.parse(data); } catch {}
        const hasTaskTool = (body.tools || []).some(t => t?.function?.name === 'start_task');
        const hasPlanTool = (body.tools || []).some(t => t?.function?.name === 'submit_plan');
        const now = Math.floor(Date.now() / 1000);
        if (hasTaskTool) {
            const text = JSON.stringify(body.messages || []);
            if (text.includes('存一下') || text.includes('存进')) {
                return json(res, 200, {
                    id: 'chatcmpl-task', object: 'chat.completion', created: now, model: body.model,
                    choices: [{
                        index: 0, finish_reason: 'tool_calls',
                        message: {
                            role: 'assistant', content: null,
                            tool_calls: [{ id: 'call_task', type: 'function', function: { name: 'start_task', arguments: JSON.stringify({ goal: '把背包里的圆石存进附近箱子' }) } }],
                        },
                    }],
                });
            }
            return json(res, 200, {
                id: 'chatcmpl-chat', object: 'chat.completion', created: now, model: body.model,
                choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: '你好呀，我在。' } }],
            });
        }
        if (hasPlanTool) {
            const lastUser = (body.messages || []).filter(m => m.role === 'user').pop()?.content || '';
            const already = lastUser.includes('已执行步骤');
            const isStore = lastUser.includes('圆石') || lastUser.includes('存进');
            const args = already
                ? { done: true, steps: [], summary: isStore ? '存好了' : '吃好了' }
                : isStore
                    ? { steps: [{ skill: 'chest', args: { action: 'deposit', item_name: 'cobblestone', count: 4 }, expect: '圆石进箱子' }] }
                    : { steps: [{ skill: 'eat', args: {}, expect: '吃饱' }] };
            return json(res, 200, {
                id: 'chatcmpl-plan', object: 'chat.completion', created: now, model: body.model,
                choices: [{
                    index: 0, finish_reason: 'tool_calls',
                    message: {
                        role: 'assistant', content: null,
                        tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'submit_plan', arguments: JSON.stringify(args) } }],
                    },
                }],
            });
        }
        return json(res, 200, {
            id: 'chatcmpl-chat', object: 'chat.completion', created: now, model: body.model,
            choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: '你好呀，我在。' } }],
        });
    });
    return { server };
}

async function waitFor(fn, timeoutMs = 8000) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
        try { const v = await fn(); if (v) return v; } catch {}
        await new Promise(r => setTimeout(r, 100));
    }
    throw new Error('timeout waiting for condition');
}

test('brain v7 end-to-end over a fake body and fake model', async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-v7-e2e-'));
    const fakeBody = makeFakeBody();
    const fakeOpenAI = makeFakeOpenAI();
    const bodyPort = await listen(fakeBody.server);
    const aiPort = await listen(fakeOpenAI.server);
    const brainPort = bodyPort + 2;
    const brainDir = fileURLToPath(new URL('../', import.meta.url));
    const child = spawn(process.execPath, ['--experimental-sqlite', path.join(brainDir, 'brain_v7.mjs')], {
        cwd: brainDir,
        env: {
            ...process.env,
            BODY_MCP_URL: `http://127.0.0.1:${bodyPort}`,
            OPENAI_BASE_URL: `http://127.0.0.1:${aiPort}/v1`,
            BRAIN_HTTP_PORT: String(brainPort),
            BRAIN_STATE_DIR: path.join(tmp, 'state'),
            BRAIN_LOG: path.join(tmp, 'trace.jsonl'),
            MC_MEMORY_DIR: path.join(tmp, 'memory'),
            AUTO_RESUME: '0',
            BRAIN_SCHEDULE: '0',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    let logs = '';
    child.stdout.on('data', d => { logs += d; });
    child.stderr.on('data', d => { logs += d; });
    t.after(async () => {
        child.kill();
        fakeBody.server.close();
        fakeOpenAI.server.close();
        await new Promise(r => setTimeout(r, 200));
        try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
    });

    const base = `http://127.0.0.1:${brainPort}`;
    try {
        await waitFor(async () => (await fetch(`${base}/health`)).ok, 10000);
    } catch (err) {
        throw new Error(`brain did not start: ${logs}`);
    }
    const say = await fetch(`${base}/say`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: 'Steve', message: '你好' }),
    }).then(r => r.json());
    assert.ok(say.replies[0].includes('你好呀'), `chat reply: ${JSON.stringify(say)}`);

    const goal = await fetch(`${base}/goal`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ goal: '吃点东西', owner: 'Steve' }),
    }).then(r => r.json());
    assert.equal(goal.ok, true, JSON.stringify(goal));

    try {
        await waitFor(async () => {
            const st = await fetch(`${base}/status`).then(r => r.json());
            return st.task?.status === 'idle' && fakeBody.state.food === 20;
        }, 10000);
    } catch (err) {
        const st = await fetch(`${base}/status`).then(r => r.json()).catch(() => null);
        throw new Error(`goal wait failed: status=${JSON.stringify(st)} calls=${JSON.stringify(fakeBody.calls)} logs=${logs}`);
    }
    assert.ok(fakeBody.calls.some(c => c.name === 'eat_food'), `calls: ${JSON.stringify(fakeBody.calls)}`);

    const store = await fetch(`${base}/say`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: 'Steve', message: '去把背包里的圆石存一下' }),
    }).then(r => r.json());
    assert.ok(store.replies[0].includes('去') && [...store.replies[0]].length <= 30, `chat-to-task reply: ${JSON.stringify(store)}`);
    await waitFor(async () => {
        const st = await fetch(`${base}/status`).then(r => r.json());
        return st.task?.status === 'idle' && (fakeBody.state.inventory.cobblestone || 0) < 4;
    }, 10000);
    assert.ok(fakeBody.calls.some(c => c.name === 'chest_action'), `calls: ${JSON.stringify(fakeBody.calls)}`);

    const stop = await fetch(`${base}/stop`, { method: 'POST' }).then(r => r.json());
    assert.equal(stop.ok, true);
    if (!child.killed && logs.includes('fatal')) assert.fail(logs);
});
