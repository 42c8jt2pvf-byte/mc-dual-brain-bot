// Local HTTP Bridge between MindServer (Socket.IO) and QQ/IM platforms (AstrBot / OneBot v11).
// Exposes: GET /status, POST /say, POST /goal, POST /stop, POST /command.
import http from 'node:http';
import fs from 'node:fs';
import { io } from 'socket.io-client';

const PORT = Number(process.env.BRIDGE_PORT || 8777);
const MIND = process.env.MINDSERVER_URL || 'http://127.0.0.1:8080';
const AGENT = process.env.AGENT_NAME || 'CompanionBot';
const MEMORY_PATH = process.env.MEMORY_PATH || `./bots/${AGENT}/memory.json`;

let connected = false;
let agentState = null;
let lastOutputAt = 0;
const outputs = [];
let nextId = 1;

const socket = io(MIND, { reconnection: true, reconnectionDelay: 2000, timeout: 5000 });
socket.on('connect', () => { connected = true; socket.emit('listen-to-agents'); console.log(`[bridge] connected ${MIND}`); });
socket.on('disconnect', () => { connected = false; });
socket.on('state-update', (states) => { if (states && states[AGENT]) agentState = states[AGENT]; });
socket.on('bot-output', (name, text) => {
    if (name !== AGENT) return;
    outputs.push({ id: nextId++, t: Date.now(), text: String(text) });
    while (outputs.length > 400) outputs.shift();
    lastOutputAt = Date.now();
});

function readGoal() {
    try {
        const j = JSON.parse(fs.readFileSync(MEMORY_PATH, 'utf8'));
        return j.self_prompt || j.goal || null;
    } catch { return null; }
}

function waitForReplies(sinceId, waitMs = 15000, quietMs = 2200) {
    const started = Date.now();
    return new Promise((resolve) => {
        const timer = setInterval(() => {
            const fresh = outputs.filter((o) => o.id >= sinceId);
            const now = Date.now();
            if ((fresh.length && now - lastOutputAt > quietMs) || now - started > waitMs) {
                clearInterval(timer);
                resolve(fresh.map((r) => r.text));
            }
        }, 300);
    });
}

function runCommand(name, params = {}, timeoutMs = 8000) {
    if (!connected) return Promise.reject(new Error('mindserver not connected'));
    return new Promise((resolve) => {
        let done = false;
        const timer = setTimeout(() => { if (!done) { done = true; resolve({ error: 'timeout' }); } }, timeoutMs);
        socket.emit('run-command', AGENT, { name, params, from: 'qq-bridge' }, (res) => {
            if (!done) { done = true; clearTimeout(timer); resolve(res || {}); }
        });
    });
}

function readJson(req) {
    return new Promise((resolve, reject) => {
        let body = '';
        req.on('data', (c) => { body += c; if (body.length > 65536) { reject(new Error('too large')); req.destroy(); } });
        req.on('end', () => { try { resolve(body ? JSON.parse(body) : {}); } catch (e) { reject(e); } });
        req.on('error', reject);
    });
}

const server = http.createServer(async (req, res) => {
    const send = (code, obj) => {
        res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(obj));
    };
    try {
        if (req.method === 'GET' && req.url === '/status') {
            return send(200, { ok: true, connected, agent: AGENT, goal: readGoal(), lastOutputAt, state: agentState, recent: outputs.slice(-12) });
        }
        if (req.method === 'POST' && req.url === '/say') {
            const { message = '', from = 'QQ', waitMs = 15000 } = await readJson(req);
            if (!connected) return send(503, { ok: false, error: 'not connected' });
            const sinceId = nextId;
            socket.emit('send-message', AGENT, { from, message });
            const replies = await waitForReplies(sinceId, waitMs);
            return send(200, { ok: true, replies });
        }
        if (req.method === 'POST' && req.url === '/goal') {
            const { goal = '' } = await readJson(req);
            const result = await runCommand('!goal', { prompt: goal });
            return send(200, { ok: true, result });
        }
        if (req.method === 'POST' && req.url === '/stop') {
            const result = await runCommand('!stop', {});
            return send(200, { ok: true, result });
        }
        if (req.method === 'POST' && req.url === '/command') {
            const { name = '', params = {} } = await readJson(req);
            const result = await runCommand(name, params);
            return send(200, { ok: true, result });
        }
        send(404, { ok: false, error: 'not found' });
    } catch (err) {
        send(500, { ok: false, error: err?.message || String(err) });
    }
});

server.listen(PORT, '127.0.0.1', () => {
    console.log(`[bridge] listening on http://127.0.0.1:${PORT} -> ${MIND} (${AGENT})`);
});
