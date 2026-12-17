// Local chat-command conformance harness for brain-v7.
//
// It boots a fake Minecraft body (MCP + SSE), a fake OpenAI-compatible model,
// and the real brain process. Then it sends the kind of messages players type
// in the in-game chat box and scores the whole chain: intent routing, task
// start/stop, latency, isolation from chatter, and trace audit.
//
// Run: node tools/chat_conformance.mjs
// No Minecraft server, API key, or network access required.

import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BRAIN_DIR = path.join(ROOT, 'next', 'brain-v7');
const results = [];

function json(res, code, obj) {
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(obj));
}

function listen(server, port = 0) {
    return new Promise(resolve => server.listen(port, '127.0.0.1', () => resolve(server.address().port)));
}

async function freePort() {
    const s = http.createServer();
    const p = await listen(s);
    await new Promise(r => s.close(r));
    return p;
}

function makeFakeBody() {
    const state = {
        connected: true, username: 'DaFeiYu',
        position: { x: 0, y: 64, z: 0 }, health: 20, food: 20,
        inventory: { cobblestone: 10, apple: 2 }, freeSlots: 30,
        nearbyEntities: [], env: { inWater: false, oxygen: 20 }, timeOfDay: 1000, isDay: true, timeHint: '白天',
        onlineHumans: ['Steve', 'Alex'], knownChestsSummary: ['chest(1,64,2)'], droppedItems: [], recentEvents: [],
        toolDurability: [], heldItem: 'air', armor: [],
    };
    const calls = [];
    const chats = [];
    const tools = ['get_state', 'scan_area', 'get_terrain_map', 'go_to_position', 'go_to_player', 'stop_action',
        'collect_blocks', 'craft_item', 'equip_item', 'give_to_player', 'attack_entity', 'sleep_in_bed', 'chat',
        'place_block', 'dig_block', 'use_on_block', 'interact_entity', 'chest_action', 'smelt_item', 'eat_food',
        'toss_item', 'clear_furnace', 'pickup_nearby_items', 'till_and_sow', 'place_torch_here', 'move_away',
        'follow_player', 'defend_self', 'go_to_surface', 'go_to_land', 'dig_down', 'villager_trade',
        'list_plugins', 'use_plugin', 'forge_plugin', 'request_claude_fix'];
    const server = http.createServer(async (req, res) => {
        if (req.method === 'GET' && req.url === '/events') {
            res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
            res.write('event: hello\ndata: {"connected":true}\n\n');
            const timer = setInterval(() => res.write(': ping\n\n'), 1000);
            req.on('close', () => clearInterval(timer));
            return;
        }
        if (req.method !== 'POST' || req.url !== '/mcp') return json(res, 404, {});
        let raw = '';
        for await (const chunk of req) raw += chunk;
        let msg;
        try { msg = JSON.parse(raw); } catch { return json(res, 400, {}); }
        const reply = result => json(res, 200, { jsonrpc: '2.0', id: msg.id, result });
        if (msg.method === 'initialize') return reply({ protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'fake-body', version: '1' } });
        if (msg.method === 'tools/list') return reply({ tools: tools.map(name => ({ name, description: name, inputSchema: { type: 'object' } })) });
        if (msg.method !== 'tools/call') return json(res, 200, { jsonrpc: '2.0', id: msg.id, error: { message: 'unknown method' } });
        const name = msg.params?.name;
        const args = msg.params?.arguments || {};
        calls.push({ name, args });
        if (name === 'get_state') return reply({ content: [{ type: 'text', text: JSON.stringify(state) }] });
        if (name === 'chat') {
            chats.push(args.message);
            return reply({ content: [{ type: 'text', text: `已发送公屏消息：${args.message}` }] });
        }
        if (name === 'go_to_position') {
            if (Number(args.x) === 9999) await new Promise(r => setTimeout(r, 3500));
            state.position = { x: Number(args.x), y: Number(args.y), z: Number(args.z) };
            return reply({ content: [{ type: 'text', text: `已到达 (${args.x}, ${args.y}, ${args.z})。` }] });
        }
        if (name === 'go_to_player') {
            return reply({ content: [{ type: 'text', text: `已走到玩家 ${args.player_name} 身边。` }] });
        }
        if (name === 'go_to_surface') {
            return reply({ content: [{ type: 'text', text: '已上行至 (0, 64, 0)。' }] });
        }
        if (name === 'eat_food') {
            state.food = 20; state.health = 20;
            return reply({ content: [{ type: 'text', text: `已吃下 ${args.food_name || 'apple'}（当前饱食度 20/20，血量 20/20）。` }] });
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
        if (name === 'list_plugins') {
            return reply({ content: [{ type: 'text', text: '已注册热加载插件（3个）：\n- lure_and_breed (v1): 赶动物繁殖\n- chest_organizer (v1): 整理箱子\n- wheat_bread_auto (v1): 收麦做面包' }] });
        }
        if (name === 'stop_action') return reply({ content: [{ type: 'text', text: '已立即停止当前动作。' }] });
        if (name === 'forge_plugin') return reply({ content: [{ type: 'text', text: '已派发 Claude Code 在后台异步编写插件。' }] });
        if (name === 'request_claude_fix') return reply({ content: [{ type: 'text', text: '已异步派发 Claude Code 后台排障。' }] });
        return reply({ content: [{ type: 'text', text: 'ok' }] });
    });
    return { server, state, calls, chats };
}

function makeFakeModel() {
    const server = http.createServer(async (req, res) => {
        if (req.method !== 'POST' || req.url !== '/v1/chat/completions') return json(res, 404, {});
        let raw = '';
        for await (const chunk of req) raw += chunk;
        let body = {};
        try { body = JSON.parse(raw); } catch {}
        const toolNames = (body.tools || []).map(t => t?.function?.name);
        const now = Math.floor(Date.now() / 1000);
        const messages = body.messages || [];
        const lastUser = messages.filter(m => m.role === 'user').pop()?.content || '';

        if (toolNames.includes('start_task')) {
            if (/存一下|存进/.test(lastUser)) {
                return json(res, 200, {
                    id: 'c', object: 'chat.completion', created: now, model: body.model,
                    choices: [{ index: 0, finish_reason: 'tool_calls', message: {
                        role: 'assistant', content: null,
                        tool_calls: [{ id: 't', type: 'function', function: { name: 'start_task', arguments: JSON.stringify({ goal: '把背包里的圆石存进附近箱子' }) } }],
                    } }],
                });
            }
            return json(res, 200, {
                id: 'c', object: 'chat.completion', created: now, model: body.model,
                choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: '在，说。' } }],
            });
        }

        if (toolNames.includes('submit_plan')) {
            const afterStep = lastUser.includes('已执行步骤');
            const goalLine = (lastUser.match(/目标：(.+)/) || [])[1] || lastUser;
            let plan;
            if (/测试长任务/.test(goalLine)) {
                plan = afterStep ? { done: true, steps: [], summary: '到了' } : { steps: [{ skill: 'goto', args: { x: 9999, y: 64, z: 0 }, expect: '走到远处' }] };
            } else if (/走到玩家/.test(goalLine)) {
                plan = afterStep ? { done: true, steps: [], summary: '到了' } : { steps: [{ skill: 'goto_player', args: { player_name: 'Steve', distance: 3 }, expect: '到玩家身边' }] };
            } else if (/回到基地/.test(goalLine)) {
                plan = afterStep ? { done: true, steps: [], summary: '到了' } : { steps: [{ skill: 'goto', args: { x: 0, y: 64, z: 0 }, expect: '回基地' }] };
            } else if (/回到地表/.test(goalLine)) {
                plan = afterStep ? { done: true, steps: [], summary: '上来了' } : { steps: [{ skill: 'surface', args: {}, expect: '到地表' }] };
            } else if (/吃点东西/.test(goalLine)) {
                plan = afterStep ? { done: true, steps: [], summary: '吃好了' } : { steps: [{ skill: 'eat', args: {}, expect: '吃饱' }] };
            } else if (/存/.test(goalLine)) {
                plan = afterStep ? { done: true, steps: [], summary: '存好了' } : { steps: [{ skill: 'chest', args: { action: 'deposit', item_name: 'cobblestone', count: 10 }, expect: '圆石进箱子' }] };
            } else {
                plan = { done: true, steps: [], summary: '完成' };
            }
            return json(res, 200, {
                id: 'p', object: 'chat.completion', created: now, model: body.model,
                choices: [{ index: 0, finish_reason: 'tool_calls', message: {
                    role: 'assistant', content: null,
                    tool_calls: [{ id: 'p', type: 'function', function: { name: 'submit_plan', arguments: JSON.stringify(plan) } }],
                } }],
            });
        }
        return json(res, 200, {
            id: 'x', object: 'chat.completion', created: now, model: body.model,
            choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: '在，说。' } }],
        });
    });
    return { server };
}

async function waitFor(fn, timeoutMs = 10000, label = 'condition') {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
        try { const v = await fn(); if (v) return v; } catch {}
        await new Promise(r => setTimeout(r, 100));
    }
    throw new Error(`timeout: ${label}`);
}

async function post(base, route, body) {
    const res = await fetch(`${base}${route}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body || {}),
    });
    return res.json();
}

async function get(base, route) {
    return fetch(`${base}${route}`).then(r => r.json());
}

async function main() {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-chat-conformance-'));
    const fakeBody = makeFakeBody();
    const fakeModel = makeFakeModel();
    const bodyPort = await listen(fakeBody.server);
    const aiPort = await listen(fakeModel.server);
    const brainPort = await freePort();
    const traceFile = path.join(tmp, 'trace.jsonl');
    const child = spawn(process.execPath, ['--experimental-sqlite', path.join(BRAIN_DIR, 'brain_v7.mjs')], {
        cwd: BRAIN_DIR,
        env: {
            ...process.env,
            BODY_MCP_URL: `http://127.0.0.1:${bodyPort}`,
            OPENAI_BASE_URL: `http://127.0.0.1:${aiPort}/v1`,
            BRAIN_HTTP_PORT: String(brainPort),
            BRAIN_STATE_DIR: path.join(tmp, 'state'),
            BRAIN_LOG: traceFile,
            MC_MEMORY_DIR: path.join(tmp, 'memory'),
            AUTO_RESUME: '0',
            BRAIN_SCHEDULE: '0',
            BODY_WRITER_TOKEN: '',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    let logs = '';
    child.stdout.on('data', d => { logs += d; });
    child.stderr.on('data', d => { logs += d; });
    const base = `http://127.0.0.1:${brainPort}`;

    const cleanup = async () => {
        try { child.kill(); } catch {}
        fakeBody.server.close();
        fakeModel.server.close();
        await new Promise(r => setTimeout(r, 200));
        try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
    };

    const record = async (name, fn) => {
        const started = Date.now();
        try {
            await fn();
            results.push({ name, ok: true, ms: Date.now() - started });
            console.log(`PASS  ${name}  (${Date.now() - started}ms)`);
        } catch (err) {
            const tail = fs.existsSync(traceFile) ? fs.readFileSync(traceFile, 'utf8').trim().split('\n').slice(-8).join(' | ') : '';
            results.push({ name, ok: false, ms: Date.now() - started, error: String(err?.message || err) });
            console.log(`FAIL  ${name}  (${Date.now() - started}ms)  ${String(err?.message || err).slice(0, 160)}`);
            if (tail) console.log(`      trace: ${tail.slice(0, 500)}`);
        }
    };

    try {
        await waitFor(async () => (await fetch(`${base}/health`)).ok, 15000, 'brain health');
        const trace = () => fs.existsSync(traceFile) ? fs.readFileSync(traceFile, 'utf8') : '';
        const idle = async () => (await get(base, '/status')).task?.status === 'idle';

        await record('chat: greeting stays chat, no task', async () => {
            const r = await post(base, '/say', { from: 'Steve', message: '你好' });
            if (!r.replies?.[0]) throw new Error('empty reply');
            if (!(await idle())) throw new Error('greeting created a task');
        });

        await record('status: "在干嘛" answers fast, no task', async () => {
            const started = Date.now();
            const r = await post(base, '/say', { from: 'Steve', message: '在干嘛？' });
            const ms = Date.now() - started;
            if (!/血|任务/.test(r.replies?.[0] || '')) throw new Error(`reply=${r.replies?.[0]}`);
            if (ms > 1500) throw new Error(`too slow: ${ms}ms`);
            if (!(await idle())) throw new Error('status created a task');
        });

        await record('why: answers from last real step, no task', async () => {
            const r = await post(base, '/say', { from: 'Steve', message: '为什么用铁镐？' });
            if (!/上一步|还没/.test(r.replies?.[0] || '')) throw new Error(`reply=${r.replies?.[0]}`);
            if (!(await idle())) throw new Error('why created a task');
        });

        await record('chatter: "挖矿还是如此硬核" is not a task', async () => {
            await post(base, '/say', { from: 'Steve', message: '挖矿还是如此硬核' });
            if (!(await idle())) throw new Error('chatter created a task');
        });

        await record('correction: stores a rule, no task', async () => {
            const r = await post(base, '/say', { from: 'Steve', message: '不要隔空挖，挖完捡起来' });
            if (!/记住/.test(r.replies?.[0] || '')) throw new Error(`reply=${r.replies?.[0]}`);
            if (!trace().includes('chat.feedback')) throw new Error('no chat.feedback trace');
            if (!(await idle())) throw new Error('correction created a task');
        });

        await record('action: "去把圆石存一下" starts and completes', async () => {
            const r = await post(base, '/say', { from: 'Steve', message: '去把背包里的圆石存一下' });
            if (!r.replies?.[0]) throw new Error('empty reply');
            await waitFor(async () => await idle(), 15000, 'task idle after store');
            if ((fakeBody.state.inventory.cobblestone || 0) !== 0) throw new Error(`cobblestone=${fakeBody.state.inventory.cobblestone}`);
        });

        await record('urgent: "现在马上把圆石存一下" acts immediately', async () => {
            fakeBody.state.inventory.cobblestone = 10;
            const r = await post(base, '/say', { from: 'Alex', message: '现在马上把背包里的圆石存一下' });
            if (!/马上|这就/.test(r.replies?.[0] || '')) throw new Error(`reply=${r.replies?.[0]}`);
            await waitFor(async () => await idle(), 15000, 'urgent task idle');
            if ((fakeBody.state.inventory.cobblestone || 0) !== 0) throw new Error('urgent task did not store');
        });

        await record('urgent: "现在马上过来" maps to the sender, not a bare goal', async () => {
            const before = fakeBody.calls.filter(c => c.name === 'go_to_player').length;
            const r = await post(base, '/say', { from: 'Alex', message: '现在马上过来' });
            if (!/马上/.test(r.replies?.[0] || '')) throw new Error(`reply=${r.replies?.[0]}`);
            await waitFor(async () => await idle(), 10000, 'come task idle');
            const after = fakeBody.calls.filter(c => c.name === 'go_to_player').length;
            if (after <= before) throw new Error('did not call go_to_player');
        });

        await record('urgent: "现在马上回来" maps to base', async () => {
            fakeBody.state.position = { x: -10, y: 64, z: 0 };
            const before = fakeBody.calls.filter(c => c.name === 'go_to_position').length;
            const r = await post(base, '/say', { from: 'Steve', message: '现在马上回来' });
            if (!/马上/.test(r.replies?.[0] || '')) throw new Error(`reply=${r.replies?.[0]}`);
            await waitFor(async () => await idle(), 10000, 'home task idle');
            if (fakeBody.calls.filter(c => c.name === 'go_to_position').length <= before) throw new Error('did not call go_to_position');
        });

        await record('urgent: "赶紧吃饭" starts eat', async () => {
            fakeBody.state.food = 8;
            const before = fakeBody.calls.filter(c => c.name === 'eat_food').length;
            const r = await post(base, '/say', { from: 'Steve', message: '赶紧吃饭' });
            if (!/马上/.test(r.replies?.[0] || '')) throw new Error(`reply=${r.replies?.[0]}`);
            await waitFor(async () => await idle(), 10000, 'eat task idle');
            if (fakeBody.calls.filter(c => c.name === 'eat_food').length <= before) throw new Error('did not call eat_food');
            if (fakeBody.state.food !== 20) throw new Error(`food=${fakeBody.state.food}`);
        });

        await record('stop: "停下" cancels a running task', async () => {
            await post(base, '/goal', { goal: '测试长任务', owner: 'Steve' });
            await waitFor(async () => (await get(base, '/status')).task?.status === 'running', 5000, 'long task running');
            const r = await post(base, '/say', { from: 'Steve', message: '停下' });
            if (!/停/.test(r.replies?.[0] || '')) throw new Error(`reply=${r.replies?.[0]}`);
            await waitFor(async () => await idle(), 8000, 'task idle after stop');
        });

        await record('isolation: chat during a task does not replace it', async () => {
            await post(base, '/goal', { goal: '测试长任务', owner: 'Steve' });
            await waitFor(async () => (await get(base, '/status')).task?.status === 'running', 5000, 'long task running');
            await post(base, '/say', { from: 'Steve', message: '你好' });
            const st = await get(base, '/status');
            if (st.task?.status !== 'running' || !/测试长任务/.test(st.task?.goal || '')) throw new Error(`task replaced: ${JSON.stringify(st.task)}`);
            await post(base, '/stop', {});
            await waitFor(async () => await idle(), 8000, 'cleanup idle');
        });

        await record('concurrency: two players get separate replies', async () => {
            const [a, b] = await Promise.all([
                post(base, '/say', { from: 'Steve', message: '在干嘛？' }),
                post(base, '/say', { from: 'Alex', message: '你好呀' }),
            ]);
            if (!a.replies?.[0] || !b.replies?.[0]) throw new Error(`a=${JSON.stringify(a)} b=${JSON.stringify(b)}`);
            if (!(await idle())) throw new Error('concurrent chat created a task');
        });

        await record('audit: every chat decision is traced', async () => {
            const t = trace();
            for (const key of ['chat.intent', 'chat.answer']) {
                if (!t.includes(key)) throw new Error(`missing ${key}`);
            }
        });
    } finally {
        await cleanup();
    }

    const passed = results.filter(r => r.ok).length;
    console.log(`\n${passed}/${results.length} chat conformance cases passed`);
    if (passed !== results.length) process.exitCode = 1;
}

main().catch(err => {
    console.error(`harness failed: ${err?.stack || err}`);
    process.exitCode = 1;
});
