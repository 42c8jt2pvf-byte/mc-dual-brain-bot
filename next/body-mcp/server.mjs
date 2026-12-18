// Permanent Minecraft Body & Standard MCP Server (v6.0)
// Stays permanently connected to Paper 127.0.0.1:25565 as DaFeiYu.
// Brain upgrades/restarts NEVER disconnect this Body!
// Exposes:
//   POST /mcp      -> Standard MCP JSON-RPC 2.0 (initialize, tools/list, tools/call)
//   GET  /events   -> Server-Sent Events stream (chat, spawn, death, hurt, disconnected)
//   GET  /state    -> Full structured world/bot snapshot
//   GET  /health   -> Liveness & connection status

import http from 'node:http';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFile, spawn } from 'node:child_process';
import mineflayer from 'mineflayer';
import pathfinderPkg from 'mineflayer-pathfinder';
import collectBlock from 'mineflayer-collectblock';
import { plugin as pvp } from 'mineflayer-pvp';
import { plugin as autoEat } from 'mineflayer-auto-eat';
import armorManager from 'mineflayer-armor-manager';
import { plugin as toolPlugin } from 'mineflayer-tool';
import minecraftData from 'minecraft-data';
import { Vec3 } from 'vec3';
import { PluginForge } from '/opt/mc/mindcraft/src/agent/team/plugin_forge.js';

const { pathfinder, Movements, goals } = pathfinderPkg;

// A deployment target file overrides systemd defaults. This keeps the body on
// the intended server even if another service manager restarts it with the
// unit's local-Paper environment.
function loadEnvOverride(file) {
    try {
        const text = fsSync.readFileSync(file, 'utf8');
        for (const line of text.split(/\r?\n/)) {
            const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
            if (m) process.env[m[1]] = m[2];
        }
    } catch {}
}
loadEnvOverride('/etc/mc-body-target.env');
loadEnvOverride('/etc/mc-clubcraft-auth.env');
loadEnvOverride('/opt/mc/claude-exec/body-target.env');
loadEnvOverride('/opt/mc/claude-exec/clubcraft-auth.env');

const HOST = process.env.MC_HOST || '127.0.0.1';
const PORT = Number(process.env.MC_PORT || 25565);
const USERNAME = process.env.MC_USERNAME || 'DaFeiYu';
const MC_VERSION = process.env.MC_VERSION || '1.21.6';
const SERVER_PASSWORD = String(process.env.MC_SERVER_PASSWORD || '');
const IS_LOCAL_HOST = new Set(['127.0.0.1', 'localhost', '::1']).has(HOST);
const IS_CLUBCRAFT = HOST === 'play.clubcraft.net';
const HTTP_PORT = Number(process.env.MCP_HTTP_PORT || 38765);
const PLUGIN_LIB_DIR = '/opt/mc/mindcraft/plugins/library';
const REGISTRY_FILE = path.join(PLUGIN_LIB_DIR, 'registry.json');
const CHEST_LEDGER_FILE = '/opt/mc/logs/known_chests.json';
const DISABLE_CEREBELLUM = process.env.DISABLE_CEREBELLUM === '1';
const ALLOW_SELF_MODIFY = process.env.ALLOW_SELF_MODIFY === '1';

let bot = null;
let mcData = null;
let isReady = false;
let reconnecting = false;
let reconnectTimer = null;
let lobbyJoining = false;
let currentActionAbort = null;
let physicsTicks = 0;
let forcedMoves = 0;
let knownChests = {}; // "x,y,z" -> { block, x, y, z, items: { name: count }, updatedAt }
let recentWorldEvents = []; // rolling recent 6 world events (hurt, pickup, sleep, rain, etc.)
const sseClients = new Set();

function pushWorldEvent(text) {
    const t = new Date().toTimeString().slice(0, 8);
    recentWorldEvents.push({ ts: Date.now(), msg: `[${t}] ${text}` });
    if (recentWorldEvents.length > 6) recentWorldEvents = recentWorldEvents.slice(-6);
}

async function loadChestLedger() {
    try {
        const raw = await fs.readFile(CHEST_LEDGER_FILE, 'utf8');
        knownChests = JSON.parse(raw || '{}');
    } catch {
        knownChests = {};
    }
}

async function saveChestSnapshot(block, container) {
    if (!block || !container) return;
    try {
        const p = block.position;
        const key = `${p.x},${p.y},${p.z}`;
        const counts = {};
        for (const it of container.containerItems()) {
            counts[it.name] = (counts[it.name] || 0) + it.count;
        }
        knownChests[key] = { block: block.name, x: p.x, y: p.y, z: p.z, items: counts, updatedAt: Date.now() };
        const entries = Object.entries(knownChests).sort((a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0)).slice(0, 12);
        knownChests = Object.fromEntries(entries);
        await fs.writeFile(CHEST_LEDGER_FILE, JSON.stringify(knownChests, null, 2));
    } catch {}
}
loadChestLedger();
const loadedPlugins = new Map(); // name -> { version, module }

const forge = new PluginForge(null, {
    pluginsDir: PLUGIN_LIB_DIR,
    claudeBin: '/usr/local/node-v22.11.0/bin/claude',
    baseUrl: 'http://127.0.0.1:3425',
    model: 'auto/deepseek-v4.1-flash',
    maxRssMB: 340,
});

function broadcastEvent(event, payload) {
    const data = `event: ${event}\ndata: ${JSON.stringify({ ts: Date.now(), ...payload })}\n\n`;
    for (const res of sseClients) {
        try { res.write(data); } catch { sseClients.delete(res); }
    }
}

async function readRegistry() {
    try {
        const raw = await fs.readFile(REGISTRY_FILE, 'utf8');
        return JSON.parse(raw || '{}');
    } catch {
        return {};
    }
}

async function hotLoadPlugin(name) {
    const reg = await readRegistry();
    const meta = reg[name];
    if (!meta) return null;
    const absFile = path.resolve(PLUGIN_LIB_DIR, meta.file);
    const prev = loadedPlugins.get(name);
    if (prev && prev.version === meta.version) return prev.module;
    if (prev?.module?.dispose) {
        try { prev.module.dispose(); } catch {}
    }
    const bustUrl = `file://${absFile.replace(/\\/g, '/')}?v=${meta.version}_${Date.now()}`;
    const mod = await import(bustUrl);
    loadedPlugins.set(name, { version: meta.version, module: mod });
    console.log(`[body-mcp] hot-loaded plugin '${name}' v${meta.version}`);
    return mod;
}


// --- Layer 1 (Cute Natural Idle + Player Observation) & Layer 2 (Zero-Gap Cerebellum Fallback) ---
const READONLY_TOOLS = new Set(['get_state', 'get_terrain_map', 'scan_area', 'list_plugins']);
const WRITER_TOKEN = String(process.env.BODY_WRITER_TOKEN || '');
const inFlightForges = new Set();
let activeBrainActions = 0;
let lastBrainActionAt = Date.now();
let cerebellumActive = false;
let cerebellumAbort = false;
let cerebellumTask = '';
let cerebellumLastTask = '';
// Mineflayer's bot.consume() cancels the previous consume if called again.
// Brain safety + task can both ask to eat; serialize instead of cancelling.
let eating = false;
let lastGreetedPlayerAt = 0;
let lastCuteIdleAt = 0;

function abortCerebellum() {
    if (!cerebellumActive) return;
    cerebellumAbort = true;
    try { bot?.pathfinder?.setGoal(null); } catch {}
    try { bot?.stopDigging?.(); } catch {}
}

function getNearbyPlayerActivity(pos) {
    if (!bot || !pos) return [];
    const out = [];
    for (const e of Object.values(bot.entities || {})) {
        if (e.type !== 'player' || !e.username || e.username === bot.username || !e.position) continue;
        const d = Math.round(e.position.distanceTo(pos));
        if (d > 24) continue;
        const held = e.heldItem?.name || (Array.isArray(e.equipment) && e.equipment[0]?.name) || '空手';
        const speed = e.velocity ? Math.hypot(e.velocity.x || 0, e.velocity.z || 0) : 0;
        const pose = e.metadata?.[6] === 5 ? '潜行' : (speed > 0.08 ? '移动中' : '停留/操作');
        out.push(`${e.username}(${d}m, 手持:${held}, ${pose})`);
    }
    return out.slice(0, 5);
}

async function doCuteNaturalIdle() {
    if (!bot || !isReady || !bot.entity || activeBrainActions > 0 || cerebellumActive) return;
    const now = Date.now();
    if (now - lastCuteIdleAt < 3200) return;
    lastCuteIdleAt = now;
    const pos = bot.entity.position;
    try {
        const nearPlayer = bot.nearestEntity(e => e.type === 'player' && e.username && e.username !== bot.username && e.position && e.position.distanceTo(pos) <= 10);
        if (nearPlayer) {
            await bot.lookAt(nearPlayer.position.offset(0, 1.62, 0), false);
            const dist = nearPlayer.position.distanceTo(pos);
            if (dist <= 5.5 && now - lastGreetedPlayerAt > 25000) {
                lastGreetedPlayerAt = now;
                cerebellumLastTask = `向 ${nearPlayer.username} 蹲起打招呼`;
                // Cute double crouch-greet (classic MC player greeting!)
                bot.setControlState('sneak', true);
                setTimeout(() => { try { bot.setControlState('sneak', false); } catch {} }, 220);
                setTimeout(() => { try { if (activeBrainActions === 0) bot.setControlState('sneak', true); } catch {} }, 420);
                setTimeout(() => { try { bot.setControlState('sneak', false); } catch {} }, 640);
            } else {
                cerebellumLastTask = `观察 ${nearPlayer.username}`;
            }
            return;
        }
        // Subtle natural player look-around (no aimless wandering)
        const yaw = bot.entity.yaw + (Math.random() - 0.5) * 0.9;
        const pitch = (Math.random() - 0.5) * 0.25;
        await bot.look(yaw, pitch, false);
        if (Math.random() < 0.25) {
            try { bot.swingArm('right'); } catch {}
        }
        cerebellumLastTask = '自然张望待命';
    } catch {}
}

async function runCerebellumStep() {
    if (!bot || !isReady || !bot.entity || !mcData) return;
    if (activeBrainActions > 0 || cerebellumActive) return;
    const idleMs = Date.now() - lastBrainActionAt;
    if (idleMs < 4800) {
        if (idleMs >= 2600) await doCuteNaturalIdle();
        return;
    }
    const pos = bot.entity.position;
    // Skip cerebellum micro-work if hostile mob is close or health/food low
    const hostile = bot.nearestEntity(e => ['creeper','zombie','skeleton','spider','enderman','witch'].includes(e.name) && e.position && e.position.distanceTo(pos) <= 10);
    if (hostile || (bot.health ?? 20) < 12) return;

    cerebellumActive = true;
    cerebellumAbort = false;
    try {
        // 1) Pick up nearby dropped items (<= 12m)
        const drop = bot.nearestEntity(e => (e.name === 'item' || e.type === 'object') && e.position && e.position.distanceTo(pos) <= 12 && Math.abs(e.position.y - pos.y) <= 3);
        if (drop && !cerebellumAbort) {
            cerebellumTask = '顺手捡掉落物';
            cerebellumLastTask = cerebellumTask;
            const dpos = drop.position;
            await gotoSafe(new goals.GoalNear(dpos.x, dpos.y, dpos.z, 1), 6000).catch(() => {});
            return;
        }

        // 2) Replant sapling on open grass/dirt if carrying saplings
        const sapling = bot.inventory.items().find(i => i.name.endsWith('_sapling'));
        if (sapling && !cerebellumAbort) {
            const ground = bot.findBlock({
                matching: b => (b.name === 'grass_block' || b.name === 'dirt'),
                maxDistance: 8,
                useExtraInfo: b => {
                    const above = bot.blockAt(b.position.offset(0, 1, 0));
                    if (!above || above.name !== 'air') return false;
                    const dist = b.position.distanceTo(pos);
                    return dist >= 2.2 && dist <= 7;
                },
            });
            if (ground && !cerebellumAbort) {
                cerebellumTask = `补种 ${sapling.name}`;
                cerebellumLastTask = cerebellumTask;
                await gotoSafe(new goals.GoalNear(ground.position.x, ground.position.y, ground.position.z, 3), 5000).catch(() => {});
                if (!cerebellumAbort) {
                    await bot.equip(sapling, 'hand').catch(() => {});
                    await bot.placeBlock(ground, new Vec3(0, 1, 0)).catch(() => {});
                }
                return;
            }
        }

        // 3) Harvest & replant mature wheat (age === 7) within 12m
        const wheatId = mcData.blocksByName?.wheat?.id;
        if (wheatId && !cerebellumAbort) {
            const mature = bot.findBlock({
                matching: b => b.type === wheatId && b.metadata === 7,
                maxDistance: 12,
            });
            if (mature && !cerebellumAbort) {
                cerebellumTask = '顺手收割成熟小麦并补种';
                cerebellumLastTask = cerebellumTask;
                await gotoSafe(new goals.GoalNear(mature.position.x, mature.position.y, mature.position.z, 3), 5500).catch(() => {});
                if (!cerebellumAbort) {
                    await bot.dig(mature).catch(() => {});
                    const seeds = bot.inventory.items().find(i => i.name === 'wheat_seeds');
                    const soil = bot.blockAt(mature.position.offset(0, -1, 0));
                    if (seeds && soil && soil.name === 'farmland' && !cerebellumAbort) {
                        await bot.equip(seeds, 'hand').catch(() => {});
                        await bot.placeBlock(soil, new Vec3(0, 1, 0)).catch(() => {});
                    }
                }
                return;
            }
        }

        // 4) Chop 1 nearby surface tree log if total wood < 24 and daytime
        const woodCount = bot.inventory.items()
            .filter(i => i.name.endsWith('_log') || i.name.endsWith('_planks'))
            .reduce((a, b) => a + b.count, 0);
        if (woodCount < 24 && (bot.time?.isDay ?? true) && !cerebellumAbort) {
            const logBlock = bot.findBlock({
                matching: b => b.name.endsWith('_log'),
                maxDistance: 14,
            });
            if (logBlock && !cerebellumAbort) {
                cerebellumTask = `缺木顺手砍 ${logBlock.name}`;
                cerebellumLastTask = cerebellumTask;
                await gotoSafe(new goals.GoalNear(logBlock.position.x, logBlock.position.y, logBlock.position.z, 3), 6500).catch(() => {});
                if (!cerebellumAbort) {
                    try { await bot.tool?.equipForBlock?.(logBlock); } catch {}
                    await bot.dig(logBlock).catch(() => {});
                }
                return;
            }
        }

        // Otherwise: cute natural player idle (never aimless wandering!)
        cerebellumActive = false;
        await doCuteNaturalIdle();
    } catch {
    } finally {
        cerebellumActive = false;
        cerebellumTask = '';
    }
}

if (!DISABLE_CEREBELLUM) {
    setInterval(() => {
        runCerebellumStep().catch(() => {});
    }, 2500);
}

function getBotStateSnapshot() {
    if (!bot || !bot.entity) {
        return { connected: false, username: USERNAME };
    }
    const pos = bot.entity.position;
    const players = Object.keys(bot.players || {}).filter(p => p && p !== bot.username);
    const invItems = bot.inventory.items();
    const invMap = {};
    const toolDurability = [];
    for (const item of invItems) {
        invMap[item.name] = (invMap[item.name] || 0) + item.count;
        if (item.maxDurability && item.durabilityUsed != null) {
            const pct = Math.max(0, Math.round(((item.maxDurability - item.durabilityUsed) / item.maxDurability) * 100));
            toolDurability.push(`${item.name}:${pct}%`);
        }
    }
    const mainSlotsUsed = bot.inventory.slots.slice(9, 45).filter(Boolean).length;
    const freeSlots = Math.max(0, 36 - mainSlotsUsed);
    const armorSlots = [5, 6, 7, 8].map(i => bot.inventory.slots[i]?.name).filter(Boolean);
    const heldItem = bot.heldItem?.name || 'empty';

    const tod = bot.time?.timeOfDay ?? 0;
    const timeHint = tod < 12500
        ? `白天（距天黑约 ${((12500 - tod) / 1200).toFixed(1)} 分钟）`
        : `夜晚（距天亮约 ${(((24000 - tod) % 24000) / 1200).toFixed(1)} 分钟）`;

    const feetBlk = bot.blockAt(pos);
    const inWater = Boolean(bot.entity.isInWater || /(water|flowing_water)/.test(feetBlk?.name || ''));
    const biomeId = feetBlk?.biome?.name || (mcData?.biomes?.[feetBlk?.biome?.id]?.name) || '';
    const yawDeg = ((bot.entity.yaw || 0) * 180 / Math.PI) % 360;
    const normYaw = (yawDeg + 360) % 360;
    const facing = normYaw < 45 || normYaw >= 315 ? '北(-Z)' : normYaw < 135 ? '西(-X)' : normYaw < 225 ? '南(+Z)' : '东(+X)';

    const entities = Object.values(bot.entities || {})
        .filter(e => e && e !== bot.entity && e.position && e.position.distanceTo(pos) <= 24)
        .sort((a, b) => a.position.distanceTo(pos) - b.position.distanceTo(pos))
        .slice(0, 12)
        .map(e => ({
            id: e.id,
            name: e.username || e.name || e.type,
            type: e.type,
            dist: Number(e.position.distanceTo(pos).toFixed(1)),
            pos: [Math.round(e.position.x), Math.round(e.position.y), Math.round(e.position.z)],
        }));

    const droppedItems = Object.values(bot.entities || {})
        .filter(e => e && e.name === 'item' && e.position && e.position.distanceTo(pos) <= 16)
        .sort((a, b) => a.position.distanceTo(pos) - b.position.distanceTo(pos))
        .slice(0, 5)
        .map(e => `(${Math.round(e.position.x)},${Math.round(e.position.y)},${Math.round(e.position.z)})@${e.position.distanceTo(pos).toFixed(1)}m`);

    const knownChestsSummary = Object.values(knownChests).slice(0, 5).map(c => {
        const top = Object.entries(c.items || {}).sort((a, b) => b[1] - a[1]).slice(0, 6).map(([k, v]) => `${k}x${v}`).join(',');
        return `${c.block}(${c.x},${c.y},${c.z}): ${top || '空'}`;
    });

    const recentEvents = recentWorldEvents
        .filter(e => Date.now() - e.ts <= 90000)
        .map(e => e.msg);

    return {
        connected: isReady,
        username: bot.username,
        position: { x: Math.round(pos.x), y: Math.round(pos.y), z: Math.round(pos.z) },
        health: Math.round(bot.health ?? 20),
        food: Math.round(bot.food ?? 20),
        timeOfDay: tod,
        isDay: bot.time?.isDay ?? true,
        timeHint,
        freeSlots,
        heldItem,
        armor: armorSlots,
        toolDurability: toolDurability.slice(0, 8),
        env: { facing, inWater, isRaining: Boolean(bot.isRaining), oxygen: bot.oxygenLevel ?? 20, biome: biomeId },
        onlineHumans: players,
        inventory: invMap,
        knownChestsSummary,
        droppedItems,
        recentEvents,
        nearbyEntities: entities,
        nearbyPlayerActivity: getNearbyPlayerActivity(pos),
        cerebellum: { active: cerebellumActive, task: cerebellumTask, lastTask: cerebellumLastTask },
    };
}

/** Detect the ClubCraft lobby kit (survival has tools/food, not these). */
function isClubCraftLobby(b) {
    try {
        const names = new Set(b.inventory.items().map(i => i.name));
        return names.has('chest_minecart') && names.has('compass') && names.has('black_stained_glass_pane');
    } catch {
        return false;
    }
}

/** ClubCraft lobby -> Survival: right-click the compass and click the Survival head. */
async function enterClubCraftSurvival(b) {
    if (!b || !b.entity) return;
    if (!isClubCraftLobby(b)) return;
    const compass = b.inventory.items().find(i => i.name === 'compass');
    if (!compass) {
        console.log('[body-mcp] ClubCraft: no lobby compass, assuming already in a game');
        return;
    }
    await b.equip(compass, 'hand');
    b.activateItem();
    const win = await new Promise(resolve => {
        if (b.currentWindow) return resolve(b.currentWindow);
        const timer = setTimeout(() => resolve(null), 5000);
        b.once('windowOpen', w => { clearTimeout(timer); resolve(w); });
    });
    if (!win) {
        console.log('[body-mcp] ClubCraft: game selector did not open');
        return;
    }
    // windowOpen fires before the server has necessarily filled every slot.
    await new Promise(r => setTimeout(r, 1200));
    const current = b.currentWindow || win;
    const label = (s) => JSON.stringify(s?.customName || '');
    const slot = current.slots.findIndex(s => {
        if (!s) return false;
        const text = label(s);
        return text.includes('Survival') && !text.includes('Old Survival');
    });
    if (slot < 0) {
        console.log(`[body-mcp] ClubCraft: Survival slot not found (title=${String(current.title)} slots=${current.slots?.length})`);
        try { b.closeWindow(current); } catch {}
        return;
    }
    await b.clickWindow(slot, 0, 0);
    console.log(`[body-mcp] ClubCraft: clicked Survival slot ${slot}`);
    // Survival opens a second selector with Sakura/Lagoon. The proxy can take
    // a few seconds to swap the window, so poll instead of a fixed sleep.
    let survival = null;
    const deadline = Date.now() + 6000;
    while (Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 250));
        const w = b.currentWindow;
        if (w && /Survival Selector/i.test(String(w.title))) { survival = w; break; }
    }
    if (!survival) {
        console.log(`[body-mcp] ClubCraft: survival shard selector missing (title=${survival ? String(survival.title) : 'none'})`);
        return;
    }
    let shard = survival.slots.findIndex(s => label(s).includes('Sakura Survival'));
    if (shard < 0) shard = survival.slots.findIndex(s => label(s).includes('Survival') && !label(s).includes('Old Survival'));
    if (shard < 0) {
        console.log('[body-mcp] ClubCraft: no survival shard option');
        try { b.closeWindow(survival); } catch {}
        return;
    }
    await b.clickWindow(shard, 0, 0);
    console.log(`[body-mcp] ClubCraft: clicked survival shard slot ${shard}`);
}

function connectBot() {
    if (reconnecting) return;
    reconnecting = true;
    isReady = false;
    console.log(`[body-mcp] connecting ${USERNAME} -> ${HOST}:${PORT} (v${MC_VERSION})...`);
    const b = mineflayer.createBot({
        host: HOST,
        port: PORT,
        username: USERNAME,
        version: MC_VERSION,
        auth: 'offline',
        checkTimeoutInterval: 60000,
    });

    b.loadPlugin(pathfinder);
    b.loadPlugin(collectBlock.plugin);
    b.loadPlugin(pvp);
    try { b.loadPlugin(armorManager); } catch (e) { console.warn('[body-mcp] armorManager load skip:', e?.message); }
    try { b.loadPlugin(autoEat); } catch (e) { console.warn('[body-mcp] autoEat load skip:', e?.message); }
    try { b.loadPlugin(toolPlugin); } catch (e) { console.warn('[body-mcp] toolPlugin load skip:', e?.message); }
    bot = b;
    physicsTicks = 0;
    forcedMoves = 0;
    let lastCreeperReflexAt = 0;
    b.on('physicsTick', () => {
        physicsTicks++;
        // Local millisecond reflex (Neuro-sama style): dodge nearby creeper without waiting 4s for LLM
        if (physicsTicks % 10 === 0 && isReady && b.entity && (Date.now() - lastCreeperReflexAt > 3500)) {
            const cr = b.nearestEntity(e => e.name === 'creeper' && e.position && e.position.distanceTo(b.entity.position) <= 4.5);
            if (cr) {
                lastCreeperReflexAt = Date.now();
                const dx = b.entity.position.x - cr.position.x;
                const dz = b.entity.position.z - cr.position.z;
                const yaw = Math.atan2(-dx, -dz);
                try {
                    b.look(yaw, 0, true);
                    b.setControlState('forward', true);
                    b.setControlState('sprint', true);
                    b.setControlState('jump', true);
                    setTimeout(() => {
                        try {
                            b.setControlState('forward', false);
                            b.setControlState('sprint', false);
                            b.setControlState('jump', false);
                        } catch {}
                    }, 1100);
                    console.log('[body-mcp] local reflex: creeper <=4.5m, sprint-dodging!');
                } catch {}
            }
        }
    });
    b.on('forcedMove', () => { forcedMoves++; });

    b.once('spawn', () => {
        reconnecting = false;
        isReady = true;
        mcData = minecraftData(b.version);
        const movements = new Movements(b);
        movements.canDig = true;
        movements.canOpenDoors = true;
        movements.allow1by1towers = true;
        movements.allowSprinting = true;
        movements.allowParkour = true;
        b.pathfinder.setMovements(movements);
        try {
            if (b.autoEat) {
                b.autoEat.options = {
                    priority: 'foodPoints',
                    startAt: 15,
                    bannedFood: ['rotten_flesh', 'spider_eye', 'poisonous_potato', 'pufferfish', 'chorus_fruit'],
                };
            }
        } catch {}
        try { b.armorManager?.equipAll?.(); } catch {}
        // Auto-authenticate with local DaFeiYuGate plugin only when connected to
        // our own Paper. Never send the local gate password to a public server.
        if (IS_LOCAL_HOST) {
            setTimeout(async () => {
                try {
                    const cfg = await fs.readFile('/opt/mc/paper/plugins/DaFeiYuGate/config.yml', 'utf8');
                    const m = cfg.match(/password:\s*["']?([^"'\r\n]+)["']?/);
                    if (m && m[1] && b && isReady) {
                        b.chat(m[1].trim());
                        console.log('[body-mcp] sent DaFeiYuGate login auth (non-OP)');
                    }
                } catch {}
            }, 800);
        }
        // ClubCraft: after /register or /login, use the lobby compass to enter Survival.
        if (IS_CLUBCRAFT) {
            // Some proxies send the login prompt as a title/actionbar; send
            // /login proactively so the lobby doesn't time the client out.
            if (SERVER_PASSWORD) {
                setTimeout(() => {
                    try {
                        b.chat(`/login ${SERVER_PASSWORD}`);
                        console.log('[body-mcp] sent server /login (proactive)');
                    } catch {}
                }, 2500);
            }
            const join = () => {
                if (lobbyJoining || !isClubCraftLobby(b)) return;
                lobbyJoining = true;
                enterClubCraftSurvival(b)
                    .catch(err => console.log(`[body-mcp] ClubCraft join error: ${err?.message || err}`))
                    .finally(() => { lobbyJoining = false; });
            };
            setTimeout(join, 6000);
            // A proxy can move the player back to the lobby without a new spawn
            // event (e.g. survival restart). Poll the lobby kit and re-enter.
            const timer = setInterval(join, 20_000);
            b.once('end', () => clearInterval(timer));
        }
        console.log(`[body-mcp] ${USERNAME} spawned at (${Math.round(b.entity.position.x)}, ${Math.round(b.entity.position.y)}, ${Math.round(b.entity.position.z)}) [plugins: pathfinder,collectblock,pvp,armor-manager,auto-eat,tool]`);
        broadcastEvent('spawn', { state: getBotStateSnapshot() });
    });

    // ClubCraft can gate lobby UI behind its resource pack. Accept it instead
    // of leaving the client in the server's restricted pre-pack state.
    try {
        b.on('resourcePack', () => {
            try { b.acceptResourcePack(); console.log('[body-mcp] accepted server resource pack'); } catch {}
        });
        b._client?.on?.('resource_pack_send', () => {
            try { b.acceptResourcePack(); } catch {}
        });
    } catch {}

    b.on('chat', (username, message) => {
        if (!username || username === b.username) return;
        broadcastEvent('chat', { sender: username, message: String(message || '') });
    });

    // Public servers with an auth plugin (e.g. ClubCraft) require /register or
    // /login. Only react once per prompt type; never log the password.
    let serverAuthSent = '';
    b.on('messagestr', (message) => {
        if (!SERVER_PASSWORD) return;
        const text = String(message || '');
        if (/please register your account/i.test(text)) {
            if (serverAuthSent === 'register') return;
            serverAuthSent = 'register';
            b.chat(`/register ${SERVER_PASSWORD} ${SERVER_PASSWORD}`);
            console.log('[body-mcp] sent server /register');
        } else if (/please (?:login|log in)/i.test(text)) {
            if (serverAuthSent === 'login') return;
            serverAuthSent = 'login';
            b.chat(`/login ${SERVER_PASSWORD}`);
            console.log('[body-mcp] sent server /login');
        }
    });

    b.on('death', () => {
        const pos = b.entity?.position;
        pushWorldEvent(`阵亡于 (${pos ? `${Math.round(pos.x)},${Math.round(pos.y)},${Math.round(pos.z)}` : '?'})`);
        broadcastEvent('death', {
            pos: pos ? [Math.round(pos.x), Math.round(pos.y), Math.round(pos.z)] : null,
        });
    });

    b.on('entityHurt', (ent) => {
        if (ent !== b.entity || !b.entity?.position) return;
        const near = b.nearestEntity(e => e !== b.entity && e.position && (e.type === 'hostile' || e.type === 'player') && e.position.distanceTo(b.entity.position) <= 12);
        const src = near ? `${near.username || near.name}(${near.position.distanceTo(b.entity.position).toFixed(1)}m)` : '环境/未知';
        pushWorldEvent(`受伤(血量${Math.round(b.health ?? 0)}) 来源:${src}`);
    });

    b.on('sleep', () => pushWorldEvent('躺床睡觉'));
    b.on('wake', () => pushWorldEvent('天亮起床'));

    b.on('health', async () => {
        try {
            if (b.food <= 14 && !b._eating) {
                const food = b.inventory.items().find(i =>
                    /(bread|cooked_|apple|carrot|baked_potato|steak|porkchop|mutton|chicken)/i.test(i.name)
                );
                if (food) {
                    b._eating = true;
                    await b.equip(food, 'hand');
                    await b.consume();
                    b._eating = false;
                }
            }
        } catch {
            b._eating = false;
        }
    });

    const scheduleReconnect = (reason) => {
        isReady = false;
        reconnecting = false;
        console.warn(`[body-mcp] disconnected (${reason}); reconnecting in 8s...`);
        broadcastEvent('disconnected', { reason: String(reason) });
        if (reconnectTimer) clearTimeout(reconnectTimer);
        reconnectTimer = setTimeout(() => connectBot(), 8000);
    };

    b.on('kicked', (reason) => scheduleReconnect(`kicked: ${JSON.stringify(reason)}`));
    b.on('end', (reason) => scheduleReconnect(`end: ${reason}`));
    b.on('error', (err) => {
        console.warn('[body-mcp] socket error:', err?.message || err);
        if (!isReady) scheduleReconnect(`error: ${err?.message || err}`);
    });
}

// --- MCP Tool Definitions (20 crisp, high-value tools) ---
const MCP_TOOLS = [
    {
        name: 'get_state',
        description: 'Get DaFeiYu current position, health, food, time of day, online players, inventory, and nearby entities.',
        inputSchema: { type: 'object', properties: {}, required: [] },
    },
    {
        name: 'scan_area',
        description: 'Scan nearby blocks of interest and entities within radius (default 16).',
        inputSchema: {
            type: 'object',
            properties: {
                radius: { type: 'integer', description: 'Scan radius (4-32, default 16).' },
                block_name: { type: 'string', description: 'Optional specific block name to locate (e.g. iron_ore, oak_log, chest, wheat).' },
            },
        },
    },
    {
        name: 'get_terrain_map',
        description: 'Generate a lightweight 2D top-down terrain/layout minimap (ASCII grid + color PNG image for vision models + exact open flat grass area suggestions) centered on DaFeiYu. Use this to see where fences/animal pens, water, farms, base stations, and open buildable land actually are before farming or building.',
        inputSchema: {
            type: 'object',
            properties: {
                radius: { type: 'integer', description: 'Map half-width in blocks (6-14, default 9 -> 19x19).' },
            },
        },
    },
    {
        name: 'go_to_position',
        description: 'Walk/navigate to a specific (x, y, z) coordinate using Mineflayer pathfinder.',
        inputSchema: {
            type: 'object',
            properties: {
                x: { type: 'number' }, y: { type: 'number' }, z: { type: 'number' },
                range: { type: 'number', description: 'Stop within this distance (default 2).' },
            },
            required: ['x', 'y', 'z'],
        },
    },
    {
        name: 'go_to_player',
        description: 'Walk to a named online player.',
        inputSchema: {
            type: 'object',
            properties: {
                player_name: { type: 'string' },
                distance: { type: 'number', description: 'Stop distance (default 2.5).' },
            },
            required: ['player_name'],
        },
    },
    {
        name: 'stop_action',
        description: 'Immediately cancel current movement/digging/plugin action.',
        inputSchema: { type: 'object', properties: {} },
    },
    {
        name: 'collect_blocks',
        description: 'Find and mine/collect a given number of blocks of a specific type (e.g. oak_log, cobblestone, iron_ore, coal_ore).',
        inputSchema: {
            type: 'object',
            properties: {
                block_name: { type: 'string' },
                count: { type: 'integer', description: 'Number of blocks to collect (1-32).' },
            },
            required: ['block_name', 'count'],
        },
    },
    {
        name: 'craft_item',
        description: 'Craft an item by Minecraft ID (e.g. oak_planks, stick, torch, bread, crafting_table, chest).',
        inputSchema: {
            type: 'object',
            properties: {
                item_name: { type: 'string' },
                count: { type: 'integer', description: 'Number of times to craft (default 1).' },
            },
            required: ['item_name'],
        },
    },
    {
        name: 'equip_item',
        description: 'Equip an item from inventory to hand or armor slot.',
        inputSchema: {
            type: 'object',
            properties: {
                item_name: { type: 'string' },
                destination: { type: 'string', description: 'hand, head, torso, legs, feet, off-hand (default hand).' },
            },
            required: ['item_name'],
        },
    },
    {
        name: 'give_to_player',
        description: 'Walk near a player and toss them a specific item and count.',
        inputSchema: {
            type: 'object',
            properties: {
                player_name: { type: 'string' },
                item_name: { type: 'string' },
                count: { type: 'integer' },
            },
            required: ['player_name', 'item_name'],
        },
    },
    {
        name: 'attack_entity',
        description: 'Attack a nearby hostile/target entity by type (e.g. zombie, skeleton, creeper, spider).',
        inputSchema: {
            type: 'object',
            properties: { entity_type: { type: 'string' } },
            required: ['entity_type'],
        },
    },
    {
        name: 'sleep_in_bed',
        description: 'Find a nearby bed and sleep through the night.',
        inputSchema: { type: 'object', properties: {} },
    },
    {
        name: 'chat',
        description: 'Send a short natural Simplified Chinese message to Minecraft public chat (1-2 sentences max).',
        inputSchema: {
            type: 'object',
            properties: { message: { type: 'string' } },
            required: ['message'],
        },
    },
    {
        name: 'place_block',
        description: 'Pure survival block placement: walk near (x, y, z) and place ONE block strictly from your own inventory (consumes real item; fails if you do not have the block in inventory).',
        inputSchema: {
            type: 'object',
            properties: {
                x: { type: 'integer' }, y: { type: 'integer' }, z: { type: 'integer' },
                block_name: { type: 'string', description: 'Exact MC 1.21.6 item/block ID in your inventory (e.g. oak_planks, cobblestone, torch, crafting_table, dirt).' },
            },
            required: ['x', 'y', 'z', 'block_name'],
        },
    },
    {
        name: 'dig_block',
        description: 'Walk near a specific (x, y, z) coordinate and dig/break that exact block using the best tool in inventory.',
        inputSchema: {
            type: 'object',
            properties: {
                x: { type: 'integer' }, y: { type: 'integer' }, z: { type: 'integer' },
            },
            required: ['x', 'y', 'z'],
        },
    },
    {
        name: 'use_on_block',
        description: 'Right-click / activate a block at (x, y, z), optionally holding item_name (e.g. hoe to till dirt into farmland, wheat_seeds to plant, bucket/water_bucket to scoop/pour water, or empty hand to toggle doors/gates/levers/buttons).',
        inputSchema: {
            type: 'object',
            properties: {
                x: { type: 'integer' }, y: { type: 'integer' }, z: { type: 'integer' },
                item_name: { type: 'string', description: 'Optional item in inventory to equip in hand before right-clicking.' },
            },
            required: ['x', 'y', 'z'],
        },
    },
    {
        name: 'interact_entity',
        description: 'Walk near a nearby entity (e.g. cow, sheep, pig, chicken, villager) and right-click/use an item on it (e.g. wheat to breed, shears, bucket, lead).',
        inputSchema: {
            type: 'object',
            properties: {
                entity_type: { type: 'string' },
                item_name: { type: 'string', description: 'Optional item to hold when interacting (e.g. wheat, carrots, seeds, shears).' },
            },
            required: ['entity_type'],
        },
    },
    {
        name: 'chest_action',
        description: 'Interact with the nearest chest within radius: list contents, withdraw an item into inventory, or deposit an item from inventory.',
        inputSchema: {
            type: 'object',
            properties: {
                action: { type: 'string', description: 'list, withdraw, or deposit' },
                item_name: { type: 'string', description: 'Required for withdraw/deposit.' },
                count: { type: 'integer', description: 'Number of items (default 16).' },
                radius: { type: 'integer', description: 'Search radius (default 16).' },
                x: { type: 'integer', description: 'Optional exact chest/barrel X (target a specific container).' },
                y: { type: 'integer', description: 'Optional exact chest/barrel Y.' },
                z: { type: 'integer', description: 'Optional exact chest/barrel Z.' },
            },
            required: ['action'],
        },
    },
    {
        name: 'smelt_item',
        description: 'Walk to the nearest furnace and smelt/cook items (e.g. raw_iron, beef, porkchop, cobblestone) using fuel from inventory (auto-picks coal/charcoal/planks if fuel_name omitted).',
        inputSchema: {
            type: 'object',
            properties: {
                item_name: { type: 'string' },
                count: { type: 'integer', description: 'Number of items to put in furnace (default 8).' },
                fuel_name: { type: 'string', description: 'Optional fuel item name (default auto).' },
            },
            required: ['item_name'],
        },
    },
    {
        name: 'eat_food',
        description: 'Eat food from inventory to restore hunger and health (auto-picks best available food if food_name is omitted).',
        inputSchema: {
            type: 'object',
            properties: {
                food_name: { type: 'string', description: 'Optional specific food item name (e.g. bread, cooked_beef, apple).' },
            },
        },
    },
    {
        name: 'toss_item',
        description: 'Drop/toss a specified item and count from inventory to free up space.',
        inputSchema: {
            type: 'object',
            properties: {
                item_name: { type: 'string' },
                count: { type: 'integer', description: 'Number to toss (default all of that stack).' },
            },
            required: ['item_name'],
        },
    },
    {
        name: 'clear_furnace',
        description: 'Collect finished output from a furnace. Targets the nearest furnace, or the exact one at x/y/z. Reports input/fuel/output so stacked furnaces are distinguishable.',
        inputSchema: {
            type: 'object',
            properties: {
                x: { type: 'integer', description: 'Optional exact furnace X.' },
                y: { type: 'integer', description: 'Optional exact furnace Y.' },
                z: { type: 'integer', description: 'Optional exact furnace Z.' },
            },
        },
    },
    {
        name: 'pickup_nearby_items',
        description: 'Walk to and pick up dropped item entities within radius (default 16 blocks).',
        inputSchema: {
            type: 'object',
            properties: {
                radius: { type: 'integer', description: 'Search radius (default 16).' },
            },
        },
    },
    {
        name: 'till_and_sow',
        description: 'Pure survival farming: equip a hoe, till dirt/grass_block at (x, y, z) into farmland, and optionally plant seed_name (e.g. wheat_seeds, carrot, potato) on top.',
        inputSchema: {
            type: 'object',
            properties: {
                x: { type: 'integer' }, y: { type: 'integer' }, z: { type: 'integer' },
                seed_name: { type: 'string', description: 'Optional seed item to plant after tilling (default wheat_seeds).' },
            },
            required: ['x', 'y', 'z'],
        },
    },
    {
        name: 'place_torch_here',
        description: 'Place a torch from inventory at your current position to light up dark areas.',
        inputSchema: { type: 'object', properties: {} },
    },
    {
        name: 'move_away',
        description: 'Walk away from your current position by a given distance (useful to escape water, mobs, or cramped spots).',
        inputSchema: {
            type: 'object',
            properties: {
                distance: { type: 'integer', description: 'Blocks to move away (default 12).' },
            },
        },
    },
    {
        name: 'follow_player',
        description: 'Follow a named online player for a short duration (default 15 seconds).',
        inputSchema: {
            type: 'object',
            properties: {
                player_name: { type: 'string' },
                distance: { type: 'number', description: 'Follow distance (default 3).' },
                seconds: { type: 'integer', description: 'Duration in seconds (5-30, default 15).' },
            },
            required: ['player_name'],
        },
    },
    {
        name: 'defend_self',
        description: 'Equip best weapon and fight off nearby hostile mobs within range (default 9 blocks).',
        inputSchema: {
            type: 'object',
            properties: {
                range: { type: 'integer', description: 'Defense radius (default 9).' },
            },
        },
    },
    {
        name: 'go_to_surface',
        description: 'Navigate upward to open sky / surface (useful after underground mining or getting stuck in a pit).',
        inputSchema: { type: 'object', properties: {} },
    },
    {
        name: 'go_to_land',
        description: 'Escape water: find the nearest dry, standable land within radius and walk there. If no land is found, swim straight up and report it.',
        inputSchema: {
            type: 'object',
            properties: {
                radius: { type: 'integer', description: 'Search radius in blocks (8-96, default 64).' },
            },
        },
    },
    {
        name: 'dig_down',
        description: 'Safely step-mine downward by a few blocks (max 8 per call, stops on lava/water/cave).',
        inputSchema: {
            type: 'object',
            properties: {
                depth: { type: 'integer', description: 'Blocks to dig down (1-8, default 4).' },
            },
        },
    },
    {
        name: 'villager_trade',
        description: 'Inspect trades of the nearest villager (action=list) or execute trade by index (action=trade).',
        inputSchema: {
            type: 'object',
            properties: {
                action: { type: 'string', description: 'list or trade' },
                trade_index: { type: 'integer', description: '0-based trade index when action=trade.' },
                count: { type: 'integer', description: 'Number of times to trade (default 1).' },
            },
            required: ['action'],
        },
    },
    {
        name: 'list_plugins',
        description: 'List all available Tier-3 pure-survival hot-reloadable plugins in plugins/library/registry.json.',
        inputSchema: { type: 'object', properties: {} },
    },
    {
        name: 'use_plugin',
        description: 'Hot-load and run a deterministic pure-survival plugin from plugins/library/ (lure_and_breed, chest_organizer, wheat_bread_auto, or any survival forged plugin) with ZERO restart.',
        inputSchema: {
            type: 'object',
            properties: {
                plugin_name: { type: 'string' },
                params: { type: 'object', description: 'JSON parameters object for the plugin.' },
            },
            required: ['plugin_name'],
        },
    },
    {
        name: 'forge_plugin',
        description: 'Delegate to headless Claude Code (auto/deepseek-v4.1-flash) to write a new pure-survival Mineflayer plugin in plugins/library/ (pure survival only, no server cheat commands) and hot-load it immediately with ZERO restart.',
        inputSchema: {
            type: 'object',
            properties: {
                plugin_name: { type: 'string', description: 'Lowercase name (e.g. auto_fish, tree_farm).' },
                requirement: { type: 'string', description: 'Detailed specification of what the plugin should do.' },
            },
            required: ['plugin_name', 'requirement'],
        },
    },
    {
        name: 'request_claude_fix',
        description: 'When repeatedly stuck (>=3 consecutive failures on the same task), escalate to headless Claude Code watchdog on Baidu Cloud (auto/deepseek-v4.1-flash) to audit logs and apply a safe pure-survival fix (20-min cooldown, strictly NO RCON/cheating).',
        inputSchema: {
            type: 'object',
            properties: {
                symptom: { type: 'string', description: 'Clear description of what got stuck or failed repeatedly.' },
            },
            required: ['symptom'],
        },
    },
];

let lastClaudeFixAt = 0;

// --- Pure-Node Lightweight 2D Top-Down Terrain Map & PNG Encoder (0 external deps, ~0 MB RAM) ---
const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
        let c = i;
        for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
        t[i] = c >>> 0;
    }
    return t;
})();

function crc32(buf) {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
    const tBuf = Buffer.from(type, 'ascii');
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([tBuf, data])), 0);
    return Buffer.concat([len, tBuf, data, crc]);
}

function encodePngRgb(w, h, rgb) {
    const raw = Buffer.alloc((w * 3 + 1) * h);
    for (let y = 0; y < h; y++) {
        raw[y * (w * 3 + 1)] = 0; // filter None
        rgb.copy(raw, y * (w * 3 + 1) + 1, y * w * 3, (y + 1) * w * 3);
    }
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(w, 0);
    ihdr.writeUInt32BE(h, 4);
    ihdr[8] = 8; // bit depth
    ihdr[9] = 2; // RGB
    const idat = zlib.deflateSync(raw, { level: 6 });
    return Buffer.concat([
        Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
        pngChunk('IHDR', ihdr),
        pngChunk('IDAT', idat),
        pngChunk('IEND', Buffer.alloc(0)),
    ]);
}

const TILE_RGB = {
    '@': [255, 45, 45],     // DaFeiYu (bright red)
    'P': [255, 190, 0],     // Player (amber)
    'A': [255, 120, 200],   // Animal (pink)
    'M': [150, 0, 220],     // Hostile mob (purple)
    'F': [160, 100, 40],    // Fence/gate/wall (wood brown)
    'W': [45, 120, 240],    // Water (blue)
    '=': [195, 165, 55],    // Farmland/wheat (gold-olive)
    'B': [0, 220, 210],     // Base station: bed/chest/table/furnace (cyan)
    'T': [35, 105, 45],     // Tree/log (dark green)
    '#': [130, 130, 135],   // Solid structure/cobble/planks (gray)
    '^': [175, 205, 145],   // Higher terrain (light sage)
    'v': [70, 125, 85],     // Lower terrain (deep sage)
    '.': [115, 185, 85],    // Flat open grass/dirt (bright green)
};

function buildTerrainMapData(radiusIn = 9) {
    if (!bot || !bot.entity) return null;
    const r = Math.max(6, Math.min(14, Math.floor(Number(radiusIn) || 9)));
    const size = r * 2 + 1;
    const cx = Math.floor(bot.entity.position.x);
    const cy = Math.floor(bot.entity.position.y);
    const cz = Math.floor(bot.entity.position.z);

    // Pre-index nearby entities by grid cell
    const entityAt = new Map();
    const animals = [];
    for (const e of Object.values(bot.entities || {})) {
        if (!e || e === bot.entity || !e.position) continue;
        const ex = Math.floor(e.position.x);
        const ez = Math.floor(e.position.z);
        if (Math.abs(ex - cx) > r || Math.abs(ez - cz) > r) continue;
        const key = `${ex},${ez}`;
        if (e.type === 'player') entityAt.set(key, 'P');
        else if (e.type === 'animal' || /(cow|sheep|pig|chicken|horse|rabbit)/i.test(e.name || '')) {
            entityAt.set(key, 'A');
            animals.push(`${e.name}@(${ex},${Math.floor(e.position.y)},${ez})`);
        } else if (e.type === 'hostile') entityAt.set(key, 'M');
    }

    const grid = [];
    const fenceCoords = [];
    const stations = [];
    const openFlat = [];

    for (let dz = -r; dz <= r; dz++) {
        const row = [];
        for (let dx = -r; dx <= r; dx++) {
            const x = cx + dx;
            const z = cz + dz;
            if (dx === 0 && dz === 0) { row.push('@'); continue; }
            const eSym = entityAt.get(`${x},${z}`);

            // Find top surface block near cy (cy+4 down to cy-4)
            let sym = '.';
            let topY = cy - 1;
            let found = null;
            for (let y = cy + 4; y >= cy - 4; y--) {
                const b = bot.blockAt(new Vec3(x, y, z));
                if (!b || b.name === 'air' || b.name === 'cave_air' || b.name === 'void_air') continue;
                if (/(short_grass|tall_grass|dandelion|poppy|fern|snow_layer|carpet)/i.test(b.name)) continue;
                found = b;
                topY = y;
                break;
            }
            if (found) {
                const n = found.name;
                if (/(fence|fence_gate|cobblestone_wall)/i.test(n)) { sym = 'F'; fenceCoords.push([x, z]); }
                else if (/(water|flowing_water)/i.test(n)) sym = 'W';
                else if (/(farmland|wheat|carrots|potatoes|beetroots)/i.test(n)) sym = '=';
                else if (/(bed|chest|crafting_table|furnace|barrel)/i.test(n)) { sym = 'B'; stations.push(`${n}@(${x},${topY},${z})`); }
                else if (/(log|leaves)/i.test(n)) sym = 'T';
                else if (/(cobblestone|planks|stone_bricks|door|glass|oak_stairs|brick)/i.test(n)) sym = '#';
                else if (topY > cy) sym = '^';
                else if (topY < cy - 2) sym = 'v';
                else if (/(grass_block|dirt)/i.test(n)) {
                    sym = '.';
                    if (!eSym) openFlat.push([x, z, topY]);
                } else sym = '#';
            }
            row.push(eSym || sym);
        }
        grid.push(row);
    }

    // Find best 4x4 open flat grass patch (avoiding fences/water/animals!)
    const isFlatCell = (gi, gj) => gi >= 0 && gj >= 0 && gi < size && gj < size && grid[gi][gj] === '.';
    let bestPatch = null;
    let bestScore = Infinity;
    for (let gi = 0; gi <= size - 4; gi++) {
        for (let gj = 0; gj <= size - 4; gj++) {
            let ok = true;
            for (let di = 0; di < 4 && ok; di++) {
                for (let dj = 0; dj < 4; dj++) {
                    if (!isFlatCell(gi + di, gj + dj)) { ok = false; break; }
                }
            }
            if (!ok) continue;
            // Also keep >=1 block buffer from fences/animals
            const pcz = cz - r + gi + 1.5;
            const pcx = cx - r + gj + 1.5;
            const dist = Math.hypot(pcx - cx, pcz - cz);
            if (dist < bestScore) {
                bestScore = dist;
                bestPatch = { x1: cx - r + gj, z1: cz - r + gi, x2: cx - r + gj + 3, z2: cz - r + gi + 3, y: cy - 1 };
            }
        }
    }

    // Render color PNG (scale 10px per block, 1px dark grid border)
    const scale = 10;
    const w = size * scale;
    const h = size * scale;
    const rgb = Buffer.alloc(w * h * 3);
    for (let gi = 0; gi < size; gi++) {
        for (let gj = 0; gj < size; gj++) {
            const col = TILE_RGB[grid[gi][gj]] || [115, 185, 85];
            for (let py = 0; py < scale; py++) {
                for (let px = 0; px < scale; px++) {
                    const isBorder = (px === 0 || py === 0);
                    const idx = ((gi * scale + py) * w + (gj * scale + px)) * 3;
                    rgb[idx] = isBorder ? Math.floor(col[0] * 0.72) : col[0];
                    rgb[idx + 1] = isBorder ? Math.floor(col[1] * 0.72) : col[1];
                    rgb[idx + 2] = isBorder ? Math.floor(col[2] * 0.72) : col[2];
                }
            }
        }
    }
    const pngBuf = encodePngRgb(w, h, rgb);

    const header = `北(-Z) 俯视图 中心(${cx},${cy},${cz}) 半径${r} | X: ${cx - r}..${cx + r}, Z: ${cz - r}..${cz + r}`;
    const legend = '图例: @自己 P玩家 A动物 M怪物 F栅栏/门 W水 =麦田/耕地 B床/箱/台/炉 T树 #建筑 ^高地 v洼地 .平整空地';
    const lines = grid.map((row, idx) => `${String(cz - r + idx).padStart(4)} ${row.join('')}`);
    const extra = [
        fenceCoords.length ? `栅栏区共 ${fenceCoords.length} 格（可能是动物圈，勿乱开垦）` : '',
        animals.length ? `附近动物: ${animals.slice(0, 6).join(', ')}` : '',
        stations.length ? `基地设施: ${stations.slice(0, 6).join(', ')}` : '',
        bestPatch ? `推荐平整4x4空地: X=${bestPatch.x1}..${bestPatch.x2}, Z=${bestPatch.z1}..${bestPatch.z2} (地表Y=${bestPatch.y})` : '当前视野内无完整 4x4 空地（可换方向走 10 格再看）',
    ].filter(Boolean);

    return {
        text: [header, legend, ...lines, ...extra].join('\n'),
        pngBuf,
    };
}

async function gotoSafe(goal, timeoutMs = 25000) {
    if (!bot || !isReady || !bot.entity) throw new Error('机器人未就绪');
    let timer = null;
    let onDeath = null;
    try {
        await Promise.race([
            bot.pathfinder.goto(goal),
            new Promise((_, reject) => {
                timer = setTimeout(() => {
                    try { bot.pathfinder.stop(); } catch {}
                    reject(new Error(`寻路超时（${Math.round(timeoutMs / 1000)}秒未到达，可能卡在水中或地形阻挡）`));
                }, timeoutMs);
            }),
            new Promise((_, reject) => {
                onDeath = () => {
                    try { bot.pathfinder.stop(); } catch {}
                    reject(new Error('寻路中途阵亡，已自动中止'));
                };
                bot.once('death', onDeath);
            }),
        ]);
    } finally {
        if (timer) clearTimeout(timer);
        if (onDeath && bot) { try { bot.removeListener('death', onDeath); } catch {} }
    }
}

async function executeTool(name, args = {}) {
    if (!ALLOW_SELF_MODIFY && (name === 'forge_plugin' || name === 'request_claude_fix')) {
        return '自修改/自动排障工具已禁用：新架构由独立 brain 统一管理，body 不再让模型改自己的代码。';
    }
    if (name === 'list_plugins') {
        const reg = await readRegistry();
        const list = Object.values(reg).map(p => `- ${p.name} (v${p.version}): ${p.description}`);
        return list.length ? `已注册热加载插件（${list.length}个）：\n${list.join('\n')}` : '暂无自定义插件。';
    }
    if (name === 'forge_plugin') {
        const pname = String(args.plugin_name || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '_');
        if (!pname) return '造插件失败：缺少 plugin_name';
        if (inFlightForges.has(pname)) {
            return `插件 ${pname} 正在由 Claude Code 后台编写中，请继续用现有工具/插件干活，写完会自动热加载。`;
        }
        inFlightForges.add(pname);
        const reqText = String(args.requirement || '').slice(0, 500);
        (async () => {
            try {
                const res = await forge.forge(pname, reqText);
                if (!res.ok) {
                    console.warn(`[body-mcp] async forge_plugin(${pname}) failed:`, res.error);
                    return;
                }
                const reg = await readRegistry();
                reg[pname] = {
                    name: pname,
                    file: path.basename(res.file),
                    description: reqText.slice(0, 160),
                    triggers: [pname],
                    version: (reg[pname]?.version || 0) + 1,
                    updatedAt: new Date().toISOString(),
                    useCount: reg[pname]?.useCount || 0,
                };
                await fs.writeFile(REGISTRY_FILE, JSON.stringify(reg, null, 2) + '\n', 'utf8');
                await hotLoadPlugin(pname);
                console.log(`[body-mcp] async forge_plugin(${pname}) ready & hot-loaded!`);
                broadcastEvent('plugin_ready', { name: pname, version: reg[pname].version });
            } catch (err) {
                console.warn(`[body-mcp] async forge_plugin(${pname}) error:`, err?.message || err);
            } finally {
                inFlightForges.delete(pname);
            }
        })();
        return `已派发 Claude Code 在后台异步编写插件 ${pname}（不阻塞当前行动），请继续用现有工具或已有插件推进任务，写完会自动热加载！`;
    }

    if (name === 'request_claude_fix') {
        const now = Date.now();
        const cooldownMs = 15 * 60 * 1000;
        let lastSummary = '';
        try {
            const st = JSON.parse(await fs.readFile('/opt/mc/logs/watchdog_state.json', 'utf8'));
            if (st?.last_fix_result) lastSummary = `（上次排障结果：${String(st.last_fix_result).slice(0, 160)}）`;
        } catch {}
        if (now - lastClaudeFixAt < cooldownMs) {
            const leftMin = Math.ceil((cooldownMs - (now - lastClaudeFixAt)) / 60000);
            return `Claude Code 自动排障处于冷却期（剩余约 ${leftMin} 分钟）${lastSummary}，请先尝试其他纯生存动作。`;
        }
        lastClaudeFixAt = now;
        const symptom = String(args.symptom || 'repeated task failure').slice(0, 300);
        try {
            const child = spawn('/usr/bin/python3', ['/opt/mc/bin/mc_watchdog.py', '--manual-fix', symptom], {
                detached: true,
                stdio: 'ignore',
            });
            child.unref();
            return `已异步派发 Claude Code 后台排障（症状：${symptom}），通过纯生存与语法校验后会自动热重载 body-mcp；请先尝试其他方向或稍等片刻再重试。`;
        } catch (err) {
            return `派发 Claude Code 排障失败：${err?.message || err}`;
        }
    }

    if (!bot || !isReady || !bot.entity) {
        return '机器人尚未连接进服务器，请稍候。';
    }

    switch (name) {
        case 'get_state':
            return JSON.stringify(getBotStateSnapshot());

        case 'get_terrain_map': {
            const m = buildTerrainMapData(args.radius || 9);
            if (!m) return '机器人尚未就绪，无法生成俯视图。';
            return m.text;
        }

        case 'scan_area': {
            const radius = Math.max(4, Math.min(32, Number(args.radius) || 16));
            const pos = bot.entity.position;
            if (args.block_name) {
                if (args.block_name === 'bed') {
                    const found = bot.findBlocks({ matching: b => b?.name?.endsWith('_bed'), maxDistance: radius, count: 6 });
                    return found.length
                        ? `找到 ${found.length} 处床：` + found.map(p => `(${p.x},${p.y},${p.z})`).join(', ')
                        : `半径 ${radius} 格内未找到任何床。`;
                }
                const bInfo = mcData?.blocksByName?.[args.block_name];
                if (!bInfo) return `未知方块类型：${args.block_name}`;
                const found = bot.findBlocks({ matching: bInfo.id, maxDistance: radius, count: 6 });
                return found.length
                    ? `找到 ${found.length} 处 ${args.block_name}：` + found.map(p => `(${p.x},${p.y},${p.z})`).join(', ')
                    : `半径 ${radius} 格内未找到 ${args.block_name}。`;
            }
            const interesting = ['chest', 'crafting_table', 'furnace', 'iron_ore', 'coal_ore', 'oak_log', 'wheat', 'water', 'lava'];
            const summary = [];
            for (const bn of interesting) {
                const bInfo = mcData?.blocksByName?.[bn];
                if (!bInfo) continue;
                const found = bot.findBlocks({ matching: bInfo.id, maxDistance: radius, count: 1 });
                if (found.length) summary.push(`${bn}@(${found[0].x},${found[0].y},${found[0].z})`);
            }
            const ents = getBotStateSnapshot().nearbyEntities.map(e => `${e.name}(${e.dist}m)`).join(', ');
            return `附近方块：${summary.join(', ') || '无特殊方块'}；附近实体：${ents || '无'}`;
        }

        case 'go_to_position': {
            const range = Number(args.range) || 2;
            try {
                await gotoSafe(new goals.GoalNear(Number(args.x), Number(args.y), Number(args.z), range), 25000);
                const p = bot.entity.position;
                return `已到达 (${Math.round(p.x)}, ${Math.round(p.y)}, ${Math.round(p.z)})。`;
            } catch (err) {
                const p = bot.entity?.position;
                const posStr = p ? `(${Math.round(p.x)},${Math.round(p.y)},${Math.round(p.z)})` : '未知';
                const waterHint = bot.entity?.isInWater ? '，当前在水中请先向附近高处陆地脱困' : '';
                return `寻路未完成：${err?.message || err}（当前位置 ${posStr}${waterHint}）。`;
            }
        }

        case 'go_to_player': {
            const target = bot.players?.[args.player_name]?.entity;
            if (!target) return `找不到在线玩家 ${args.player_name}（可能太远未加载）。`;
            const dist = Number(args.distance) || 2.5;
            await gotoSafe(new goals.GoalNear(target.position.x, target.position.y, target.position.z, dist), 25000);
            return `已走到玩家 ${args.player_name} 身边。`;
        }

        case 'stop_action': {
            bot.interrupt_code = true;
            if (currentActionAbort) currentActionAbort.isCancelled = true;
            try { bot.pathfinder.stop(); } catch {}
            try { bot.pvp.stop(); } catch {}
            try { bot.stopDigging(); } catch {}
            setTimeout(() => { if (bot) bot.interrupt_code = false; }, 300);
            return '已立即停止当前动作。';
        }

        case 'collect_blocks': {
            const bInfo = mcData?.blocksByName?.[args.block_name];
            if (!bInfo) return `未知方块：${args.block_name}`;
            const count = Math.max(1, Math.min(32, Number(args.count) || 4));
            // Free 2 slots if inventory is nearly full to prevent collectBlock chestLocations crash
            if (bot.inventory.emptySlotCount() <= 2) {
                const junkOrder = ['rotten_flesh', 'leaf_litter', 'diorite', 'granite', 'andesite', 'dirt', 'cobblestone'];
                for (const jn of junkOrder) {
                    if (bot.inventory.emptySlotCount() >= 3) break;
                    const ji = bot.inventory.items().find(i => i.name === jn);
                    if (ji) { try { await bot.tossStack(ji); } catch {} }
                }
            }
            const positions = bot.findBlocks({ matching: bInfo.id, maxDistance: 32, count });
            if (!positions.length) return `附近 32 格内没找到 ${args.block_name}。`;
            let mined = 0;
            const failedCoords = [];
            const deadline = Date.now() + 55000;
            for (const p of positions) {
                if (Date.now() > deadline) break;
                const blk = bot.blockAt(p);
                if (!blk || blk.type !== bInfo.id) continue;
                try {
                    await gotoSafe(new goals.GoalNear(p.x, p.y, p.z, 3), 15000);
                    const bestTool = bot.pathfinder.bestHarvestTool(blk);
                    if (bestTool) await bot.equip(bestTool, 'hand');
                    await Promise.race([
                        bot.dig(blk),
                        new Promise((_, rej) => setTimeout(() => { try { bot.stopDigging(); } catch {} rej(new Error('dig timeout')); }, 12000)),
                    ]);
                    mined++;
                    await new Promise(r => setTimeout(r, 350));
                } catch (err) {
                    failedCoords.push(`(${p.x},${p.y},${p.z}):${err?.message || '不可达'}`);
                }
            }
            return mined > 0
                ? `已采集 ${mined} 个 ${args.block_name}（剩余背包空位 ${bot.inventory.emptySlotCount()}）。`
                : `采集 ${args.block_name} 失败：${failedCoords.slice(0, 3).join('；') || '路径不可达'}（请自行决定换位置、往下挖通道或改做其他事）。`;
        }

        case 'craft_item': {
            const itemInfo = mcData?.itemsByName?.[args.item_name];
            if (!itemInfo) return `未知物品：${args.item_name}`;
            const count = Math.max(1, Math.min(32, Number(args.count) || 1));
            const tablePos = bot.findBlock({ matching: b => b?.name === 'crafting_table', maxDistance: 6 });
            const recipes = bot.recipesFor(itemInfo.id, null, 1, tablePos || null);
            if (!recipes.length) return `当前材料不足或缺少附近工作台，无法合成 ${args.item_name}。`;
            await bot.craft(recipes[0], count, tablePos || null);
            return `已成功合成 ${count} 次 ${args.item_name}。`;
        }

        case 'equip_item': {
            const item = bot.inventory.items().find(i => i.name === args.item_name);
            if (!item) return `背包里没有 ${args.item_name}。`;
            await bot.equip(item, args.destination || 'hand');
            return `已装备 ${args.item_name}。`;
        }

        case 'give_to_player': {
            const target = bot.players?.[args.player_name]?.entity;
            if (!target) return `找不到在线玩家 ${args.player_name}。`;
            const item = bot.inventory.items().find(i => i.name === args.item_name);
            if (!item) return `背包里没有 ${args.item_name}。`;
            await bot.pathfinder.goto(new goals.GoalNear(target.position.x, target.position.y, target.position.z, 2.5));
            await bot.lookAt(target.position.offset(0, 1.4, 0));
            const qty = Math.min(item.count, Number(args.count) || item.count);
            await bot.toss(item.type, null, qty);
            return `已丢给 ${args.player_name} ${qty} 个 ${args.item_name}。`;
        }

        case 'attack_entity': {
            const ent = bot.nearestEntity(e => e && e.name?.toLowerCase() === String(args.entity_type).toLowerCase() && e.position.distanceTo(bot.entity.position) <= 20);
            if (!ent) return `附近 20 格内没找到 ${args.entity_type}。`;
            const sword = bot.inventory.items().find(i => /sword|axe/i.test(i.name));
            if (sword) await bot.equip(sword, 'hand');
            bot.pvp.attack(ent);
            return `正在攻击 ${ent.name}。`;
        }

        case 'sleep_in_bed': {
            const bed = bot.findBlock({ matching: b => b && bot.isABed(b), maxDistance: 24 });
            if (!bed) return '附近 24 格内没找到床。';
            await bot.pathfinder.goto(new goals.GoalNear(bed.position.x, bed.position.y, bed.position.z, 2));
            await bot.sleep(bed);
            return '已躺床上睡觉。';
        }

        case 'chat': {
            const msg = String(args.message || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 160);
            if (!msg) return '空消息已忽略。';
            if (msg.startsWith('/')) return '纯生存模式禁止通过聊天发送斜杠指令。';
            bot.chat(msg);
            return `已发送公屏消息：${msg}`;
        }

        case 'place_block': {
            const blockName = String(args.block_name || '').trim();
            const tx = Math.floor(Number(args.x));
            const ty = Math.floor(Number(args.y));
            const tz = Math.floor(Number(args.z));
            const item = bot.inventory.items().find(i => i.name === blockName);
            if (!item) return `纯生存校验失败：背包里没有 ${blockName}，请先自己采集或合成，不能凭空生成方块。`;
            const targetPos = new Vec3(tx, ty, tz);
            if (bot.entity.position.distanceTo(targetPos) > 4.2) {
                await gotoSafe(new goals.GoalNear(tx, ty, tz, 3), 25000);
            }
            const cur = bot.blockAt(targetPos);
            if (cur && cur.name !== 'air' && cur.name !== 'cave_air' && cur.name !== 'water') {
                return `目标位置 (${tx},${ty},${tz}) 已有方块 ${cur.name}，跳过放置。`;
            }
            const dirs = [
                new Vec3(0, -1, 0), new Vec3(1, 0, 0), new Vec3(-1, 0, 0),
                new Vec3(0, 0, 1), new Vec3(0, 0, -1), new Vec3(0, 1, 0),
            ];
            let refBlock = null;
            let faceVec = null;
            for (const d of dirs) {
                const nb = bot.blockAt(targetPos.plus(d));
                if (nb && nb.boundingBox === 'block') {
                    refBlock = nb;
                    faceVec = d.scaled(-1);
                    break;
                }
            }
            if (!refBlock) return `目标位置 (${tx},${ty},${tz}) 周围没有可依附的实体方块，无法放置。`;
            await bot.equip(item, 'hand');
            await bot.placeBlock(refBlock, faceVec);
            return `已在 (${tx}, ${ty}, ${tz}) 手动放置 1 个 ${blockName}（消耗背包物品）。`;
        }

        case 'dig_block': {
            const tx = Math.floor(Number(args.x));
            const ty = Math.floor(Number(args.y));
            const tz = Math.floor(Number(args.z));
            const pos = new Vec3(tx, ty, tz);
            const blk = bot.blockAt(pos);
            if (!blk || blk.name === 'air' || blk.name === 'cave_air') return `(${tx},${ty},${tz}) 已经是空气。`;
            if (bot.entity.position.distanceTo(pos) > 4.2) {
                await gotoSafe(new goals.GoalNear(tx, ty, tz, 3), 20000);
            }
            const cur = bot.blockAt(pos);
            if (!cur || cur.name === 'air') return `(${tx},${ty},${tz}) 已清空。`;
            const bestTool = bot.pathfinder.bestHarvestTool(cur);
            if (bestTool) await bot.equip(bestTool, 'hand');
            await Promise.race([
                bot.dig(cur),
                new Promise((_, rej) => setTimeout(() => { try { bot.stopDigging(); } catch {} rej(new Error('挖掘超时')); }, 12000)),
            ]);
            return `已挖掉 (${tx}, ${ty}, ${tz}) 的 ${cur.name}。`;
        }

        case 'use_on_block': {
            const tx = Math.floor(Number(args.x));
            const ty = Math.floor(Number(args.y));
            const tz = Math.floor(Number(args.z));
            const pos = new Vec3(tx, ty, tz);
            if (bot.entity.position.distanceTo(pos) > 4.2) {
                await gotoSafe(new goals.GoalNear(tx, ty, tz, 3), 20000);
            }
            const blk = bot.blockAt(pos);
            if (!blk) return `坐标 (${tx},${ty},${tz}) 未加载。`;
            if (args.item_name) {
                const it = bot.inventory.items().find(i => i.name === args.item_name);
                if (!it) return `背包里没有 ${args.item_name}。`;
                await bot.equip(it, 'hand');
            }
            await bot.activateBlock(blk);
            return `已对 (${tx}, ${ty}, ${tz}) 的 ${blk.name} 执行右键交互${args.item_name ? `（手持 ${args.item_name}）` : ''}。`;
        }

        case 'interact_entity': {
            const etype = String(args.entity_type || '').toLowerCase();
            const ent = bot.nearestEntity(e => (e.name || '').toLowerCase() === etype && e.position.distanceTo(bot.entity.position) < 24);
            if (!ent) return `附近 24 格内未找到实体 ${etype}。`;
            if (bot.entity.position.distanceTo(ent.position) > 3.2) {
                await gotoSafe(new goals.GoalNear(ent.position.x, ent.position.y, ent.position.z, 2), 20000);
            }
            if (args.item_name) {
                const it = bot.inventory.items().find(i => i.name === args.item_name);
                if (!it) return `背包里没有 ${args.item_name}。`;
                await bot.equip(it, 'hand');
            }
            await bot.useOn(ent);
            return `已与附近的 ${etype} 交互${args.item_name ? `（使用 ${args.item_name}）` : ''}。`;
        }

        case 'chest_action': {
            const act = String(args.action || 'list').toLowerCase();
            const radius = Math.max(4, Math.min(32, Number(args.radius) || 16));
            let chestBlk = null;
            if (args.x !== undefined && args.y !== undefined && args.z !== undefined) {
                const b = bot.blockAt(new Vec3(Math.floor(Number(args.x)), Math.floor(Number(args.y)), Math.floor(Number(args.z))));
                if (b && ['chest', 'trapped_chest', 'barrel'].includes(b.name)) chestBlk = b;
            }
            if (!chestBlk) {
                chestBlk = bot.findBlock({ matching: b => b?.name === 'chest' || b?.name === 'trapped_chest' || b?.name === 'barrel', maxDistance: radius });
            }
            if (!chestBlk) return `附近 ${radius} 格内未找到箱子。`;
            if (bot.entity.position.distanceTo(chestBlk.position) > 3.8) {
                await gotoSafe(new goals.GoalNear(chestBlk.position.x, chestBlk.position.y, chestBlk.position.z, 2), 20000);
            }
            const chest = await bot.openContainer(chestBlk);
            try {
                if (act === 'list') {
                    await saveChestSnapshot(chestBlk, chest);
                    const counts = {};
                    for (const it of chest.containerItems()) counts[it.name] = (counts[it.name] || 0) + it.count;
                    const summary = Object.entries(counts).map(([k, v]) => `${k}x${v}`).join(', ');
                    return `箱子 (${chestBlk.position.x},${chestBlk.position.y},${chestBlk.position.z}) 内容：${summary || '空'}（已记入基地仓库账本）。`;
                }
                const iname = String(args.item_name || '').trim();
                const cnt = Math.max(1, Number(args.count) || 16);
                if (act === 'withdraw') {
                    const target = chest.containerItems().find(i => i.name === iname);
                    if (!target) { await saveChestSnapshot(chestBlk, chest); return `箱子里没有 ${iname}。`; }
                    const take = Math.min(cnt, target.count);
                    await chest.withdraw(target.type, null, take);
                    await saveChestSnapshot(chestBlk, chest);
                    return `已从箱子取出 ${take} 个 ${iname}（账本已更新）。`;
                }
                if (act === 'deposit') {
                    const target = bot.inventory.items().find(i => i.name === iname);
                    if (!target) return `背包里没有 ${iname}。`;
                    const put = Math.min(cnt, target.count);
                    await chest.deposit(target.type, null, put);
                    await saveChestSnapshot(chestBlk, chest);
                    return `已存入 ${put} 个 ${iname} 到箱子（账本已更新）。`;
                }
                return `未知箱子动作：${act}（支持 list / withdraw / deposit）。`;
            } finally {
                try { chest.close(); } catch {}
            }
        }

        case 'smelt_item': {
            const iname = String(args.item_name || '').trim();
            const cnt = Math.max(1, Math.min(64, Number(args.count) || 8));
            const inputIt = bot.inventory.items().find(i => i.name === iname);
            if (!inputIt) return `背包里没有待烧炼物品 ${iname}。`;
            const furnaceBlk = bot.findBlock({ matching: b => b?.name === 'furnace' || b?.name === 'blast_furnace' || b?.name === 'smoker', maxDistance: 20 });
            if (!furnaceBlk) return '附近 20 格内未找到熔炉。';
            if (bot.entity.position.distanceTo(furnaceBlk.position) > 3.8) {
                await gotoSafe(new goals.GoalNear(furnaceBlk.position.x, furnaceBlk.position.y, furnaceBlk.position.z, 2), 20000);
            }
            const fuelOrder = args.fuel_name ? [args.fuel_name] : ['coal', 'charcoal', 'coal_block', 'oak_planks', 'birch_planks', 'spruce_planks', 'oak_log', 'stick'];
            let fuelIt = null;
            for (const fn of fuelOrder) {
                fuelIt = bot.inventory.items().find(i => i.name === fn);
                if (fuelIt) break;
            }
            const furnace = await bot.openFurnace(furnaceBlk);
            try {
                const outputNow = furnace.outputItem?.();
                if (outputNow) {
                    try { await furnace.takeOutput(); }
                    catch (e) { return `熔炉输出槽有 ${outputNow.name}x${outputNow.count}，但背包取不出来：${e.message}；先清背包空位。`; }
                }
                const inputNow = furnace.inputItem?.();
                if (inputNow && inputNow.name !== iname) {
                    return `熔炉输入槽已有 ${inputNow.name}x${inputNow.count}，不是 ${iname}；请先取出或换熔炉，不要继续塞。`;
                }
                const fuelNow = furnace.fuelItem?.();
                if (!fuelNow && fuelIt) {
                    try {
                        await furnace.putFuel(fuelIt.type, null, Math.min(fuelIt.count, Math.max(1, Math.ceil(cnt / 4))));
                    } catch (e) {
                        if (!/destination full/i.test(String(e.message))) throw e;
                    }
                }
                const putCnt = Math.min(cnt, inputIt.count);
                try {
                    await furnace.putInput(inputIt.type, null, putCnt);
                } catch (e) {
                    if (/destination full/i.test(String(e.message))) {
                        return `熔炉输入槽已满，无法放入 ${iname}；请先取出或换熔炉。`;
                    }
                    throw e;
                }
                const fuelNote = fuelNow ? `（沿用炉内燃料 ${fuelNow.name}）` : fuelIt ? `（燃料 ${fuelIt.name}）` : '（炉内无燃料，可能烧不起来）';
                return `已将 ${putCnt} 个 ${iname} 放入熔炉 (${furnaceBlk.position.x},${furnaceBlk.position.y},${furnaceBlk.position.z}) 开始烧炼${fuelNote}，稍后可再次调用取成品。`;
            } finally {
                try { furnace.close(); } catch {}
            }
        }

        case 'eat_food': {
            if (eating) return '正在进食，请不要重复调用 eat_food。';
            eating = true;
            try {
                const foods = ['cooked_beef', 'cooked_porkchop', 'cooked_mutton', 'cooked_chicken', 'bread', 'baked_potato', 'cooked_cod', 'cooked_salmon', 'apple', 'carrot', 'potato', 'beetroot', 'melon_slice', 'sweet_berries', 'beef', 'mutton', 'porkchop'];
                let foodIt = args.food_name ? bot.inventory.items().find(i => i.name === args.food_name) : null;
                if (!foodIt) {
                    for (const fn of foods) {
                        foodIt = bot.inventory.items().find(i => i.name === fn);
                        if (foodIt) break;
                    }
                }
                if (!foodIt) return '背包里没有可食用的食物。';
                await bot.equip(foodIt, 'hand');
                await bot.consume();
                return `已吃下 ${foodIt.name}（当前饱食度 ${Math.round(bot.food)}/20，血量 ${Math.round(bot.health)}/20）。`;
            } finally {
                eating = false;
            }
        }

        case 'toss_item': {
            const iname = String(args.item_name || '').trim();
            const it = bot.inventory.items().find(i => i.name === iname);
            if (!it) return `背包里没有 ${iname}。`;
            const cnt = args.count ? Math.min(Number(args.count), it.count) : it.count;
            await bot.toss(it.type, null, cnt);
            return `已丢弃 ${cnt} 个 ${iname}（剩余背包空位 ${bot.inventory.emptySlotCount()}）。`;
        }

        case 'clear_furnace': {
            const FURNACE_NAMES = ['furnace', 'blast_furnace', 'smoker'];
            let furnaceBlk = null;
            const exact = args.x !== undefined && args.y !== undefined && args.z !== undefined;
            if (exact) {
                const b = bot.blockAt(new Vec3(Math.floor(Number(args.x)), Math.floor(Number(args.y)), Math.floor(Number(args.z))));
                if (!b) return `坐标 (${args.x},${args.y},${args.z}) 未加载，无法检查熔炉。`;
                if (!FURNACE_NAMES.includes(b.name)) return `坐标 (${args.x},${args.y},${args.z}) 是 ${b.name}，不是熔炉；请用 scan_area 确认坐标。`;
                furnaceBlk = b;
            }
            if (!furnaceBlk) {
                furnaceBlk = bot.findBlock({ matching: b => b && FURNACE_NAMES.includes(b.name), maxDistance: 20 });
            }
            if (!furnaceBlk) return '附近 20 格内未找到熔炉。';
            if (bot.entity.position.distanceTo(furnaceBlk.position) > 3.8) {
                await gotoSafe(new goals.GoalNear(furnaceBlk.position.x, furnaceBlk.position.y, furnaceBlk.position.z, 2), 20000);
            }
            const furnace = await bot.openFurnace(furnaceBlk);
            const at = `(${furnaceBlk.position.x},${furnaceBlk.position.y},${furnaceBlk.position.z})`;
            const itemDesc = (item) => item ? `${item.name}x${item.count}` : '空';
            try {
                const input = furnace.inputItem();
                const fuel = furnace.fuelItem();
                const out = furnace.outputItem();
                const status = `熔炉${at}：成品 ${itemDesc(out)}，输入 ${itemDesc(input)}，燃料 ${itemDesc(fuel)}`;
                if (!out) return `${status}。暂时没有可取的成品。`;
                const desc = `${out.name}x${out.count}`;
                await furnace.takeOutput();
                const afterOut = furnace.outputItem();
                const afterIn = furnace.inputItem();
                return `${status}。已取出成品：${desc}；剩余成品 ${itemDesc(afterOut)}，输入 ${itemDesc(afterIn)}。`;
            } finally {
                try { furnace.close(); } catch {}
            }
        }

        case 'pickup_nearby_items': {
            const radius = Math.max(4, Math.min(24, Number(args.radius) || 16));
            const items = Object.values(bot.entities).filter(e =>
                e && e.name === 'item' && e.position && e.position.distanceTo(bot.entity.position) <= radius
            ).sort((a, b) => a.position.distanceTo(bot.entity.position) - b.position.distanceTo(bot.entity.position));
            if (!items.length) return `附近 ${radius} 格内没有掉落物。`;
            let picked = 0;
            for (const it of items.slice(0, 6)) {
                try {
                    await gotoSafe(new goals.GoalNear(it.position.x, it.position.y, it.position.z, 1), 10000);
                    await new Promise(r => setTimeout(r, 300));
                    picked++;
                } catch {}
            }
            return `已前往捡取 ${picked} 处附近掉落物。`;
        }

        case 'till_and_sow': {
            const tx = Math.floor(Number(args.x));
            const ty = Math.floor(Number(args.y));
            const tz = Math.floor(Number(args.z));
            const pos = new Vec3(tx, ty, tz);
            if (bot.entity.position.distanceTo(pos) > 4.2) {
                await gotoSafe(new goals.GoalNear(tx, ty, tz, 3), 20000);
            }
            const blk = bot.blockAt(pos);
            if (!blk) return `(${tx},${ty},${tz}) 未加载。`;
            if (blk.name === 'dirt' || blk.name === 'grass_block') {
                const hoe = bot.inventory.items().find(i => i.name.endsWith('_hoe'));
                if (!hoe) return '背包里没有锄头（*_hoe），请先合成一把锄头再耕地。';
                await bot.equip(hoe, 'hand');
                await bot.activateBlock(blk);
                await new Promise(r => setTimeout(r, 200));
            }
            const seedName = String(args.seed_name || 'wheat_seeds').trim();
            const seed = bot.inventory.items().find(i => i.name === seedName);
            if (seed) {
                const farmBlk = bot.blockAt(pos);
                if (farmBlk && farmBlk.name === 'farmland') {
                    await bot.equip(seed, 'hand');
                    await bot.placeBlock(farmBlk, new Vec3(0, 1, 0));
                    return `已在 (${tx},${ty},${tz}) 耕地并种下 ${seedName}。`;
                }
            }
            return `已在 (${tx},${ty},${tz}) 完成耕地处理${seed ? '' : `（背包无 ${seedName} 未播种）`}。`;
        }

        case 'place_torch_here': {
            const torch = bot.inventory.items().find(i => i.name === 'torch');
            if (!torch) return '背包里没有火把（torch）。';
            const feet = bot.entity.position.floored();
            const ground = bot.blockAt(feet.offset(0, -1, 0));
            if (!ground || ground.boundingBox !== 'block') return '脚下不是实体方块，无法插火把。';
            await bot.equip(torch, 'hand');
            await bot.placeBlock(ground, new Vec3(0, 1, 0));
            return `已在 (${feet.x}, ${feet.y}, ${feet.z}) 插上火把。`;
        }

        case 'move_away': {
            const dist = Math.max(4, Math.min(32, Number(args.distance) || 12));
            const p = bot.entity.position;
            const goal = new goals.GoalInvert(new goals.GoalNear(p.x, p.y, p.z, dist));
            await gotoSafe(goal, 20000);
            const np = bot.entity.position;
            return `已远离原位置，现位于 (${Math.round(np.x)}, ${Math.round(np.y)}, ${Math.round(np.z)})。`;
        }

        case 'follow_player': {
            const target = bot.players?.[args.player_name]?.entity;
            if (!target) return `找不到在线玩家 ${args.player_name}。`;
            const dist = Number(args.distance) || 3;
            const secs = Math.max(5, Math.min(30, Number(args.seconds) || 15));
            bot.pathfinder.setGoal(new goals.GoalFollow(target, dist), true);
            await new Promise(r => setTimeout(r, secs * 1000));
            try { bot.pathfinder.stop(); } catch {}
            return `已跟随玩家 ${args.player_name} ${secs} 秒。`;
        }

        case 'defend_self': {
            const range = Math.max(4, Math.min(20, Number(args.range) || 9));
            const hostiles = ['zombie', 'drowned', 'skeleton', 'creeper', 'spider', 'cave_spider', 'husk', 'stray', 'pillager', 'witch', 'slime', 'phantom'];
            const mob = bot.nearestEntity(e => hostiles.includes((e.name || '').toLowerCase()) && e.position.distanceTo(bot.entity.position) <= range);
            if (!mob) return `附近 ${range} 格内没有敌对生物。`;
            const weapon = bot.inventory.items().find(i => i.name.endsWith('_sword') || i.name.endsWith('_axe'));
            if (weapon) await bot.equip(weapon, 'hand');
            bot.pvp.attack(mob);
            await new Promise(r => setTimeout(r, 4000));
            try { bot.pvp.stop(); } catch {}
            return `已迎战附近敌对生物 ${mob.name}（当前血量 ${Math.round(bot.health)}/20）。`;
        }

        case 'go_to_surface': {
            const p = bot.entity.position.floored();
            let targetY = p.y;
            for (let y = p.y + 1; y < Math.min(p.y + 40, 128); y++) {
                const b = bot.blockAt(new Vec3(p.x, y, p.z));
                const b2 = bot.blockAt(new Vec3(p.x, y + 1, p.z));
                if (b && b.name === 'air' && b2 && b2.name === 'air') {
                    targetY = y;
                    break;
                }
            }
            if (targetY === p.y) return `当前位置 (${p.x},${p.y},${p.z}) 已在地表或上方未找到空地。`;
            await gotoSafe(new goals.GoalNear(p.x, targetY, p.z, 2), 25000);
            const np = bot.entity.position;
            return `已上行至 (${Math.round(np.x)}, ${Math.round(np.y)}, ${Math.round(np.z)})。`;
        }

        case 'go_to_land': {
            const radius = Math.max(8, Math.min(96, Number(args.radius) || 64));
            const p = bot.entity.position;
            const baseY = Math.round(p.y);
            const bad = new Set(['water', 'lava', 'magma_block', 'cactus', 'fire', 'soul_fire', 'sweet_berry_bush', 'powder_snow']);
            let best = null;
            let bestDist = Infinity;
            const step = 3;
            for (let dx = -radius; dx <= radius; dx += step) {
                for (let dz = -radius; dz <= radius; dz += step) {
                    const d2 = dx * dx + dz * dz;
                    if (d2 < 16 || d2 > radius * radius || d2 >= bestDist) continue;
                    const x = Math.floor(p.x) + dx;
                    const z = Math.floor(p.z) + dz;
                    for (let y = baseY + 4; y >= baseY - 5; y--) {
                        const b = bot.blockAt(new Vec3(x, y, z));
                        if (!b || b.name === 'air' || b.name === 'cave_air') continue;
                        if (bad.has(b.name) || b.boundingBox !== 'block') break;
                        const feet = bot.blockAt(new Vec3(x, y + 1, z));
                        const head = bot.blockAt(new Vec3(x, y + 2, z));
                        const feetFree = feet && (feet.name === 'air' || feet.name === 'cave_air');
                        const headFree = head && (head.name === 'air' || head.name === 'cave_air');
                        if (feetFree && headFree) {
                            best = { x: x + 0.5, y: y + 1, z: z + 0.5 };
                            bestDist = d2;
                        }
                        break;
                    }
                }
            }
            if (!best) {
                try {
                    bot.setControlState('jump', true);
                    await new Promise(r => setTimeout(r, 2500));
                } finally {
                    try { bot.setControlState('jump', false); } catch {}
                }
                const np = bot.entity.position;
                return `半径 ${radius} 格内未找到干陆地；已上浮至 (${Math.round(np.x)}, ${Math.round(np.y)}, ${Math.round(np.z)})，氧气 ${bot.oxygenLevel ?? '?'}。`;
            }
            const target = new Vec3(best.x, best.y, best.z);
            try {
                await gotoSafe(new goals.GoalNear(target.x, target.y, target.z, 1), 30000);
            } catch (err) {
                try {
                    bot.setControlState('jump', true);
                    await new Promise(r => setTimeout(r, 2000));
                } finally {
                    try { bot.setControlState('jump', false); } catch {}
                }
                const np = bot.entity.position;
                return `找到陆地 (${Math.floor(best.x)},${best.y - 1},${Math.floor(best.z)})，但前往失败：${err?.message || err}；当前 (${Math.round(np.x)}, ${Math.round(np.y)}, ${Math.round(np.z)})。`;
            }
            const np = bot.entity.position;
            return `已朝陆地走到 (${Math.round(np.x)}, ${Math.round(np.y)}, ${Math.round(np.z)})，${bot.entity.isInWater ? '仍在水中' : '已离开水面'}。`;
        }

        case 'dig_down': {
            const depth = Math.max(1, Math.min(8, Number(args.depth) || 4));
            let dug = 0;
            for (let i = 0; i < depth; i++) {
                const feet = bot.entity.position.floored();
                const below = bot.blockAt(feet.offset(0, -1, 0));
                const below2 = bot.blockAt(feet.offset(0, -2, 0));
                if (!below || below.name === 'bedrock' || below.name === 'lava' || below.name === 'water') break;
                if (below2 && (below2.name === 'lava' || below2.name === 'water')) break;
                const bestTool = bot.pathfinder.bestHarvestTool(below);
                if (bestTool) await bot.equip(bestTool, 'hand');
                await Promise.race([
                    bot.dig(below),
                    new Promise((_, rej) => setTimeout(() => { try { bot.stopDigging(); } catch {} rej(new Error('dig timeout')); }, 10000)),
                ]);
                dug++;
                await new Promise(r => setTimeout(r, 350));
            }
            const np = bot.entity.position;
            return `已安全向下挖掘 ${dug} 格，现位于 (${Math.round(np.x)}, ${Math.round(np.y)}, ${Math.round(np.z)})。`;
        }

        case 'villager_trade': {
            const v = bot.nearestEntity(e => e.name === 'villager' && e.position.distanceTo(bot.entity.position) < 20);
            if (!v) return '附近 20 格内没有村民。';
            if (bot.entity.position.distanceTo(v.position) > 3.2) {
                await gotoSafe(new goals.GoalNear(v.position.x, v.position.y, v.position.z, 2), 20000);
            }
            const villager = await bot.openVillager(v);
            try {
                if (String(args.action) === 'list') {
                    const list = (villager.trades || []).map((t, idx) =>
                        `[${idx}] ${t.inputItem1?.name}x${t.inputItem1?.count} -> ${t.outputItem?.name}x${t.outputItem?.count}`
                    );
                    return list.length ? `村民交易列表：\n${list.join('\n')}` : '该村民暂无可用交易。';
                }
                const idx = Number(args.trade_index) || 0;
                const cnt = Math.max(1, Number(args.count) || 1);
                await bot.trade(villager, idx, cnt);
                return `已完成村民第 ${idx} 项交易 ${cnt} 次。`;
            } finally {
                try { villager.close(); } catch {}
            }
        }

        case 'use_plugin': {
            const pname = String(args.plugin_name || '').trim();
            if (pname === 'smart_build_box') {
                return '插件 smart_build_box 因使用 RCON 瞬建已永久禁用；纯生存模式请用 place_block 或纯生存插件手动建造。';
            }
            const mod = await hotLoadPlugin(pname);
            if (!mod || typeof mod.run !== 'function') {
                const reg = await readRegistry();
                return `未找到热加载插件 ${args.plugin_name}（可用：${Object.keys(reg).join(', ')}）。`;
            }
            bot.interrupt_code = false;
            const signal = { isCancelled: false };
            currentActionAbort = signal;
            try {
                const out = await mod.run(bot, args.params || {}, { signal });
                try {
                    const reg = await readRegistry();
                    if (reg[pname]) {
                        reg[pname].useCount = (reg[pname].useCount || 0) + 1;
                        await fs.writeFile(REGISTRY_FILE, JSON.stringify(reg, null, 2));
                    }
                } catch {}
                return String(out || `插件 ${args.plugin_name} 执行完成。`);
            } finally {
                if (currentActionAbort === signal) currentActionAbort = null;
            }
        }

        default:
            return `未知工具：${name}`;
    }
}

// --- HTTP + MCP JSON-RPC 2.0 + SSE Server ---
const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://127.0.0.1:${HTTP_PORT}`);

    if (req.method === 'GET' && url.pathname === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: true, connected: isReady, rssMB: Math.round(process.memoryUsage().rss / 1048576) }));
    }

    if (req.method === 'GET' && url.pathname === '/state') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(getBotStateSnapshot()));
    }

    if (req.method === 'GET' && url.pathname === '/plugins') {
        const reg = await readRegistry();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(reg));
    }

    if (req.method === 'GET' && url.pathname === '/map.png') {
        const r = Number(url.searchParams.get('radius') || 9);
        const m = buildTerrainMapData(r);
        if (!m) { res.writeHead(503); return res.end('bot not ready'); }
        res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' });
        return res.end(m.pngBuf);
    }

    if (req.method === 'GET' && url.pathname === '/debug') {
        const pos = bot?.entity?.position;
        const bFeet = pos ? bot.blockAt(pos) : null;
        const bBelow = pos ? bot.blockAt(pos.offset(0, -1, 0)) : null;
        const bHead = pos ? bot.blockAt(pos.offset(0, 1, 0)) : null;
        const ring = [];
        if (pos && bot) {
            for (const [dx, dz] of [[1,0],[-1,0],[0,1],[0,-1]]) {
                const b0 = bot.blockAt(pos.offset(dx, 0, dz));
                const b1 = bot.blockAt(pos.offset(dx, 1, dz));
                ring.push({ dx, dz, y0: b0?.name || null, y1: b1?.name || null });
            }
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
            isReady,
            physicsEnabled: bot?.physicsEnabled,
            physicsTicks,
            forcedMoves,
            clientState: bot?._client?.state,
            gameMode: bot?.game?.gameMode,
            isSleeping: bot?.isSleeping,
            onGround: bot?.entity?.onGround,
            pos: pos ? { x: pos.x, y: pos.y, z: pos.z } : null,
            vel: bot?.entity?.velocity ? { x: bot.entity.velocity.x, y: bot.entity.velocity.y, z: bot.entity.velocity.z } : null,
            controlState: bot?.controlState,
            pathfinderMoving: bot?.pathfinder?.isMoving?.(),
            pathfinderGoal: bot?.pathfinder?.goal ? bot.pathfinder.goal.constructor?.name : null,
            blockAtFeet: bFeet?.name || null,
            blockBelow: bBelow?.name || null,
            blockAtHead: bHead?.name || null,
            ring,
        }, null, 2));
    }

    if (req.method === 'GET' && url.pathname === '/events') {
        if (WRITER_TOKEN && String(req.headers['x-writer-token'] || '') !== WRITER_TOKEN) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ ok: false, error: 'writer token required for event stream' }));
        }
        res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
        });
        res.write(`event: hello\ndata: ${JSON.stringify({ connected: isReady, state: getBotStateSnapshot() })}\n\n`);
        sseClients.add(res);
        req.on('close', () => sseClients.delete(res));
        return;
    }

    if (req.method === 'POST' && url.pathname === '/mcp') {
        let raw = '';
        for await (const chunk of req) raw += chunk;
        let body;
        try { body = JSON.parse(raw || '{}'); } catch {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }));
        }
        const id = body.id ?? null;
        try {
            if (body.method === 'initialize') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({
                    jsonrpc: '2.0', id,
                    result: {
                        protocolVersion: '2025-03-26',
                        capabilities: { tools: {} },
                        serverInfo: { name: 'mc-dafeiyu-body-mcp', version: '6.0.0' },
                    },
                }));
            }
            if (body.method === 'tools/list') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } }));
            }
            if (body.method === 'tools/call') {
                const { name, arguments: toolArgs } = body.params || {};
                const remote = `${req.socket.remoteAddress}:${req.socket.remotePort}`;
                const isAction = !READONLY_TOOLS.has(name);
                // chat is not a body action (it must not preempt movement), but it is
                // still a write: only the authorized brain may speak through this body.
                const needsWriter = isAction || name === 'chat';
                if (name === 'chat') console.log(`[body-mcp] chat write from ${remote}`);
                if (WRITER_TOKEN && needsWriter && String(req.headers['x-writer-token'] || '') !== WRITER_TOKEN) {
                    console.warn(`[body-mcp] rejected unauthorized ${name} from ${remote}`);
                    res.writeHead(403, { 'Content-Type': 'application/json' });
                    return res.end(JSON.stringify({
                        jsonrpc: '2.0', id,
                        error: { code: -32001, message: `writer token required for ${name}` },
                    }));
                }
                if (isAction) {
                    activeBrainActions++;
                    lastBrainActionAt = Date.now();
                    if (cerebellumActive) {
                        abortCerebellum();
                        await new Promise(r => setTimeout(r, 150));
                    }
                }
                let text;
                try {
                    text = await executeTool(name, toolArgs || {});
                } finally {
                    if (isAction) {
                        activeBrainActions = Math.max(0, activeBrainActions - 1);
                        lastBrainActionAt = Date.now();
                    }
                }
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({
                    jsonrpc: '2.0', id,
                    result: { content: [{ type: 'text', text: String(text) }] },
                }));
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${body.method}` } }));
        } catch (err) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({
                jsonrpc: '2.0', id,
                result: { isError: true, content: [{ type: 'text', text: `工具执行异常：${err?.message || err}` }] },
            }));
        }
    }

    res.writeHead(404);
    res.end('Not Found');
});

server.requestTimeout = 0;
server.keepAliveTimeout = 65000;
setInterval(() => {
    for (const res of sseClients) {
        try { res.write(': keepalive\n\n'); } catch { sseClients.delete(res); }
    }
}, 25000);

server.listen(HTTP_PORT, '127.0.0.1', () => {
    console.log(`[body-mcp] listening on http://127.0.0.1:${HTTP_PORT}/mcp (tools=${MCP_TOOLS.length})`);
    connectBot();
});
