import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

function send(res, value, code = 200) {
  res.writeHead(code, { 'content-type': 'application/json' });
  res.end(JSON.stringify(value));
}
async function read(req) {
  let body = '';
  for await (const chunk of req) body += chunk;
  return JSON.parse(body);
}
async function server(handler) {
  const srv = http.createServer(handler);
  srv.listen(0, '127.0.0.1');
  await once(srv, 'listening');
  return { srv, url: `http://127.0.0.1:${srv.address().port}` };
}
async function until(fn, label, timeout = 4000) {
  for (const end = Date.now() + timeout; Date.now() < end;) {
    if (await fn()) return;
    await sleep(20);
  }
  throw Error(`Timed out: ${label}`);
}

test('native entrypoint: addressed SSE chat -> queued Paper intents, not execution', { timeout: 8000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'feiyu-test-'));
  let stream;
  const posts = [], prompts = [];
  let unpause;
  const pause = new Promise((resolve) => { unpause = resolve; });
  const body = await server(async (req, res) => {
    if (req.url === '/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.flushHeaders();
      stream = res;
    } else if (req.url === '/state') {
      send(res, { queueSize: posts.length, position: { x: 0, y: 64, z: 0 }, recentChat: ['unrelated-message-marker'] });
    } else if (req.url === '/exec' && req.method === 'POST') {
      posts.push(await read(req));
      send(res, { ok: true, status: 'queued', batchId: `smoke-${posts.length}`, queueSize: posts.length }, 202);
    } else send(res, {}, 404);
  });
  const model = await server(async (req, res) => {
    if (req.url !== '/v1/chat/completions') return send(res, {}, 404);
    const user = (await read(req)).messages.at(-1).content;
    prompts.push(user);
    if (prompts.length === 1) await pause;
    send(res, { choices: [{ message: { content: JSON.stringify({ intents: [{ op: 'emote', type: 'wave' }] }) } }] });
  });
  const child = spawn(process.execPath, [fileURLToPath(new URL('../brain_native.mjs', import.meta.url))], {
    env: { ...process.env, NATIVE_BODY_URL: body.url, NATIVE_MODEL_BASE_URL: `${model.url}/v1`, NATIVE_MODEL_API_KEY: '', NATIVE_BRAIN_PORT: '0', NATIVE_MEMORY_DIR: dir, NATIVE_AUTONOMY: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = once(child, 'exit');
  let stdout = '', stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  t.after(async () => {
    unpause();
    child.kill();
    stream?.end();
    for (const { srv } of [model, body]) { srv.close(); srv.closeAllConnections(); }
    await exited;
    await rm(dir, { recursive: true, force: true });
  });
  await until(() => stream && stdout.includes('listening'), 'start + subscribe');
  const port = stdout.match(/listening on 127\.0\.0\.1:(\d+)/)?.[1];
  assert.ok(port, stderr);
  const emit = obj => stream.write(`data: ${JSON.stringify(obj)}\n\n`);
  emit({ type: 'chat', sender: 'Steve', message: 'unrelated-message-marker' });
  emit({ type: 'chat', sender: 'Steve', message: '大肥鱼，先挥手' });
  await until(() => prompts.length === 1, 'first plan begins');
  emit({ type: 'chat', sender: 'Alex', message: '大肥鱼，再看这里' });
  emit({ type: 'queue_empty' });
  const get = path => fetch(`http://127.0.0.1:${port}/${path}`).then(r => r.json());
  await until(async () => (await get('health')).pendingPlayers === 1, 'second player waits');
  unpause();
  await until(async () => (await get('dashboard')).recentDecisions.length === 2, 'two queue receipts');
  assert.equal(prompts.length, 2);
  assert.match(prompts[0], /先挥手/);
  assert.match(prompts[1], /再看这里/);
  assert.ok(prompts.every(p => !p.includes('unrelated-message-marker')));
  assert.equal(posts.length, 2);
  assert.ok(posts.every(p => p.replace === false && p.intents[0].op === 'emote'));
  const dashboard = await get('dashboard');
  assert.ok(dashboard.recentDecisions.every(d => d.queueAccepted && !d.executionVerified));
  assert.deepEqual(dashboard.recentDecisions.map(d => d.batchId), ['smoke-2', 'smoke-1']);
  emit({ type: 'action_result', batchId: 'smoke-1', index: 0, op: 'emote', result: 'wave', tick: 20 });
  await until(async () => (await get('dashboard')).recentActionResults.length === 1, 'separate action result');
  assert.equal((await get('dashboard')).recentActionResults[0].batchId, 'smoke-1');
});
