// Headless On-Demand Claude Code Plugin Forge (0 MB idle overhead).
// Lets the Minecraft bot delegate writing, syntax-checking, and registering new
// custom Mineflayer plugins to a short-lived Claude Code CLI subprocess, then
// immediately loads the plugin through LazyPluginManager.

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';

const execFileAsync = promisify(execFile);
const SAFE_NAME = /^[a-z][a-z0-9_-]{1,31}$/;

export class PluginForge {
    constructor(lazyManager, options = {}) {
        this.lazyManager = lazyManager;
        this.claudeBin = options.claudeBin || process.env.CLAUDE_BIN || 'claude';
        this.pluginsDir = options.pluginsDir || path.resolve(process.cwd(), 'src/plugins/custom');
        this.maxRssMB = options.maxRssMB ?? 260;
        this.timeoutMs = options.timeoutMs ?? 90_000;
        this.baseUrl = options.baseUrl || process.env.ANTHROPIC_BASE_URL || '';
        this.model = options.model || process.env.ANTHROPIC_MODEL || 'auto/deepseek-v4.1-flash';
        this.busy = false;
        this.stats = { forged: 0, failed: 0, skippedLowMem: 0 };
    }

    /** Forge a new custom Mineflayer plugin via headless Claude Code and register it lazily. */
    async forge(rawName, spec) {
        const name = String(rawName || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '_');
        if (!SAFE_NAME.test(name)) {
            return { ok: false, error: `Invalid plugin name: ${rawName}` };
        }
        if (this.busy) {
            return { ok: false, error: 'PluginForge is already running another Claude Code job.' };
        }
        const rssMB = Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10;
        if (rssMB >= this.maxRssMB) {
            this.stats.skippedLowMem++;
            return { ok: false, error: `Skipped forge due to RSS=${rssMB}MB >= ${this.maxRssMB}MB` };
        }

        this.busy = true;
        try {
            await fs.mkdir(this.pluginsDir, { recursive: true });
            const targetFile = path.join(this.pluginsDir, `${name}.js`);
            const prompt = [
                `Write a clean, lightweight, zero-extra-dependency ES module Mineflayer plugin at: ${targetFile}`,
                `Plugin name: ${name}`,
                `Requirement: ${String(spec || '').slice(0, 800)}`,
                'Contract:',
                '- Export `export async function run(bot, params = {}, ctx = {})` returning a short Chinese summary string.',
                '- Export `export function dispose() {}` to clean up any timers/listeners.',
                '- Respect `ctx.signal?.aborted` (AbortSignal) and `bot.interrupt_code` so it cancels cleanly.',
                '- Never use external network calls, infinite busy loops, or heavy canvas/WebGL imports.',
                '- After writing the file, run `node --check` on it to confirm zero syntax errors.',
            ].join('\n');

            const env = {
                ...process.env,
                CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
                ...(this.baseUrl ? { ANTHROPIC_BASE_URL: this.baseUrl } : {}),
                ...(this.model ? { ANTHROPIC_MODEL: this.model } : {}),
            };

            await execFileAsync(
                this.claudeBin,
                ['-p', prompt, '--output-format', 'json', '--max-turns', '6', '--allowedTools', 'Write,Edit,Read,Bash(node --check:*)'],
                { cwd: this.pluginsDir, env, timeout: this.timeoutMs, maxBuffer: 2 * 1024 * 1024 }
            );

            // Mandatory syntax verification gate before dynamic import
            await execFileAsync(process.execPath, ['--check', targetFile], { timeout: 10_000 });

            if (this.lazyManager) {
                this.lazyManager.register(`custom:${name}`, {
                    heavy: false,
                    description: `Claude-forged custom plugin: ${String(spec || '').slice(0, 80)}`,
                    loader: async () => import(`file://${targetFile.replace(/\\/g, '/')}?v=${Date.now()}`),
                });
            }
            this.stats.forged++;
            return { ok: true, name: `custom:${name}`, file: targetFile };
        } catch (err) {
            this.stats.failed++;
            return { ok: false, error: err?.message || String(err) };
        } finally {
            this.busy = false;
        }
    }
}
