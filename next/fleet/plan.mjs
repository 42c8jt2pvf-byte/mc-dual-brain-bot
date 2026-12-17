#!/usr/bin/env node
// Validate a fleet manifest and emit per-instance env files.
// This is a planner, not a supervisor: it never starts a body/brain or writes
// credentials. It exists to catch cross-server/cross-instance collisions before
// dozens of bots are started.

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ID_RE = /^[a-z0-9][a-z0-9-]{1,31}$/;
const USER_RE = /^[A-Za-z0-9_]{3,16}$/;

function fail(errors, msg) {
    errors.push(msg);
}

export function planFleet(manifest, { baseDir = process.cwd() } = {}) {
    const errors = [];
    if (!manifest || typeof manifest !== 'object') return { ok: false, errors: ['manifest must be an object'] };
    const root = path.resolve(baseDir, String(manifest.root || ''));
    if (!manifest.root) fail(errors, 'root is required');
    if (!Array.isArray(manifest.instances) || manifest.instances.length === 0) {
        fail(errors, 'instances must be a non-empty array');
        return { ok: false, errors };
    }
    if (manifest.instances.length > 100) fail(errors, 'more than 100 instances is not supported by this planner');

    const bodyBase = Number(manifest.bodyBasePort || 39000);
    const brainBase = Number(manifest.brainBasePort || 40000);
    const seenIds = new Set();
    const seenUsers = new Set();
    const seenPorts = new Map();
    const seenLogins = new Set();
    const instances = [];

    manifest.instances.forEach((inst, index) => {
        const prefix = `instances[${index}]`;
        const id = String(inst?.id || '');
        if (!ID_RE.test(id)) fail(errors, `${prefix}.id must match ${ID_RE}`);
        if (seenIds.has(id)) fail(errors, `${prefix}.id duplicate: ${id}`);
        seenIds.add(id);

        const username = String(inst?.username || '');
        if (!USER_RE.test(username)) fail(errors, `${prefix}.username must match ${USER_RE}`);
        if (seenUsers.has(username)) fail(errors, `${prefix}.username duplicate: ${username}`);
        seenUsers.add(username);

        const host = String(inst?.server?.host || '').trim();
        const port = Number(inst?.server?.port || 25565);
        const version = String(inst?.server?.version || '1.21.6');
        if (!host) fail(errors, `${prefix}.server.host is required`);
        if (!Number.isInteger(port) || port < 1 || port > 65535) fail(errors, `${prefix}.server.port invalid`);
        const loginKey = `${host.toLowerCase()}:${port}:${username.toLowerCase()}`;
        if (seenLogins.has(loginKey)) fail(errors, `${prefix} would log the same username into the same server twice: ${loginKey}`);
        seenLogins.add(loginKey);

        const bodyPort = Number(inst?.bodyPort || bodyBase + index * 2);
        const brainPort = Number(inst?.brainPort || brainBase + index * 2);
        for (const [label, value] of [['bodyPort', bodyPort], ['brainPort', brainPort]]) {
            if (!Number.isInteger(value) || value < 1024 || value > 65535) {
                fail(errors, `${prefix}.${label} must be 1024-65535`);
            } else if (seenPorts.has(value)) {
                fail(errors, `${prefix}.${label} ${value} collides with ${seenPorts.get(value)}`);
            } else {
                seenPorts.set(value, `${id}.${label}`);
            }
        }

        const stateDir = path.resolve(root, id);
        if (!stateDir.startsWith(root + path.sep)) fail(errors, `${prefix} state dir escapes root: ${stateDir}`);

        instances.push({
            id, username,
            server: { host, port, version },
            bodyPort, brainPort,
            stateDir,
            env: {
                MC_HOST: host,
                MC_PORT: String(port),
                MC_VERSION: version,
                MC_USERNAME: username,
                MCP_HTTP_PORT: String(bodyPort),
                BODY_MCP_URL: `http://127.0.0.1:${bodyPort}`,
                BRAIN_HTTP_PORT: String(brainPort),
                BRAIN_STATE_DIR: path.join(stateDir, 'state'),
                MC_MEMORY_DIR: path.join(stateDir, 'memory'),
                BRAIN_LOG: path.join(stateDir, 'logs', 'brain-v7.jsonl'),
                BODY_WRITER_TOKEN: '',
            },
        });
    });

    return { ok: errors.length === 0, errors, root, instances };
}

export function writePlan(plan, outDir) {
    if (!plan.ok) throw new Error('cannot write an invalid plan');
    fs.mkdirSync(outDir, { recursive: true });
    for (const inst of plan.instances) {
        const dir = path.join(outDir, inst.id);
        fs.mkdirSync(dir, { recursive: true });
        const lines = [
            `# ${inst.id} -> ${inst.server.host}:${inst.server.port} as ${inst.username}`,
            '# BODY_WRITER_TOKEN is intentionally not generated here. Fill it from your secret store.',
            ...Object.entries(inst.env).map(([k, v]) => `${k}=${v}`),
            '',
        ];
        fs.writeFileSync(path.join(dir, 'instance.env'), lines.join('\n'), 'utf8');
    }
    fs.writeFileSync(path.join(outDir, 'plan.json'), JSON.stringify({
        root: plan.root,
        count: plan.instances.length,
        instances: plan.instances.map(i => ({
            id: i.id, username: i.username, server: i.server,
            bodyPort: i.bodyPort, brainPort: i.brainPort, stateDir: i.stateDir,
        })),
    }, null, 2), 'utf8');
}

function main() {
    const args = process.argv.slice(2);
    const manifestPath = args.find(a => !a.startsWith('--') && a !== '--emit');
    const emitIndex = args.indexOf('--emit');
    const emitDir = emitIndex >= 0 ? args[emitIndex + 1] : '';
    if (!manifestPath) {
        console.error('usage: node next/fleet/plan.mjs <fleet.json> [--check] [--emit <dir>]');
        process.exit(2);
    }
    let manifest;
    try {
        manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    } catch (err) {
        console.error(`cannot read manifest: ${err?.message || err}`);
        process.exit(2);
    }
    const plan = planFleet(manifest, { baseDir: path.dirname(path.resolve(manifestPath)) });
    if (!plan.ok) {
        console.error(`fleet plan INVALID (${plan.errors.length} errors)`);
        for (const e of plan.errors) console.error(`- ${e}`);
        process.exit(1);
    }
    console.log(`fleet plan OK: ${plan.instances.length} instance(s), root=${plan.root}`);
    for (const i of plan.instances) {
        console.log(`- ${i.id} ${i.username} -> ${i.server.host}:${i.server.port} body=${i.bodyPort} brain=${i.brainPort}`);
    }
    if (emitDir) {
        writePlan(plan, path.resolve(emitDir));
        console.log(`emitted env files to ${path.resolve(emitDir)}`);
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main();
