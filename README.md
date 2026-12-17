# mc-dual-brain-bot

> **2026-12-17：新增 `next/brain-v7/` —— 已在百度云真实 DaFeiYu 上生产验证的 Body/Brain 任务内核。**
> 它把“聊天 → 任务 → 类型化技能 → 世界状态校验 → checkpoint”做成可恢复运行时；聊天模型有
> `start_task/stop_task/get_status` 工具，不再出现“只有嘴没有手”。见
> [架构说明](docs/ARCHITECTURE-V7.md) 与 [审计报告](docs/ARCHITECTURE-AUDIT-2026-12-17.md)。
> 下方的旧模块是 v2–v4 的公开版本，保留作历史参考；其 Quick Start 需要按 v7 文档重新核对。

Minecraft-native **Acting-While-Thinking (边做边想)** dual-system AI companion modules built for [Mindcraft](https://github.com/mindcraft-bots/mindcraft) & [Mineflayer](https://github.com/PrismarineJS/mineflayer).

## Why This Architecture?

Standard LLM-powered Minecraft bots suffer from three classic failure modes:
1. **Serial Think-Then-Act Stall**: Every single block placement or step waits 3–10 seconds for an LLM round-trip before doing the next action ("做两步就发呆").
2. **Interrupt & Context Thrash**: Casual player chat aborts ongoing build goals, or synchronous memory compaction blocks the main loop.
3. **Blind Panic Loops**: Reflex scripts dig 3-down-1-up burial holes during minor skirmishes and fail to climb back out.

Inspired by 2025–2026 embodied dual-system architectures (**JoyTwin**, **RRARA**, **AgileThinker**, and **Talker-Reasoner**), this repository implements a lightweight, single-process, MC-native dual-system loop:

```
Player Chat / World Telemetry (Mineflayer 20Hz)
        │
        ├──► Fast Path (System 1: Reflex + ActionQueue + Dialogue Brain)
        │      • Instant hazard check (HP / lava / hostile mobs within 6m)
        │      • Executes batched JSON action queues (1–6 commands per LLM turn)
        │      • Emits concise stage progress briefs ([进度 1/5] ...)
        │      • Pure chat routes directly to Dialogue Brain without aborting build goals
        │
        └──► Slow Path (System 2: Background Prefetch + Planner + Vision + Code Brain)
               • Triggers background prefetch when queue drops to ≤ 1 remaining action
               • Zero idle gap between action batches
               • Versioned intent preemption (`intentVersion`) discards stale prefetch on player override
```

## Repository Layout

- `src/team/action_queue.js` — `ActionQueue` with `intentVersion` preemption, MC-native hazard monitor (`checkMCHazard`), background prefetch lifecycle (`startPrefetch` / `consumePrefetch`), and compact stage progress formatter.
- `src/team/coordinator.js` — Multi-brain router (`chat` / `execute` / `plan+vision`) with per-turn directive isolation, batched JSON array prompt guidance, and `!newAction` loop encouragement.
- `src/team/lazy_plugin_manager.js` — zero-load-on-boot plugin registry with per-plugin dynamic `import()`, 5-minute idle eviction, and an RSS circuit breaker (default 260 MiB) that skips heavy plugins under memory pressure.
- `src/team/body_arbiter.js` — body-lock priority arbitration (`GUARDIAN 100 > PLAYER 70 > AUTONOMOUS 30`) with `AbortSignal` preemption so pathfinding and actions never fight each other.
- `src/team/stuck_detector.js` — 4-level automatic unstuck ladder: 2× jump/strafe → 4× clear obstructing blocks → 6× dig/pillar out → 8× abort path and replan.
- `src/team/plugin_hub.js` — 3-tier hot-reloadable plugin routing (reuse existing → lightweight shim → forge new) backed by a persistent `plugins/library/registry.json`.
- `src/team/plugin_forge.js` — on-demand headless `claude -p` subprocess that writes a plugin, gates it with `node --check`, then hot-loads it via a versioned ESM URL (single job at a time, process exits after use, 0 MB idle).
- `src/patterns/blueprint_builder.js` + `src/patterns/catalog.js` — parametric blueprint builds (`cozy_cabin`, `watchtower`, `wheat_farm`, `bridge`, `torch_perimeter`) with material bills and ordered build stages.
- `src/team/state_delta.js` / `src/team/goal_manager.js` — incremental state diffing with cancellation tokens, and queued autonomous goal management.
- `profiles/companion.example.json` — Sanitized multi-model profile template (Dialogue, Executor, Code, Planner, Vision, Memory).
- `tools/watch_mc_progress.py` — Zero-daemon on-demand progress watcher with optional local DeepSeek/Claude Code diagnostic summaries.
- `test/` — offline simulations: `v2_simulation.mjs`, `v3_lazy_ecosystem.mjs`, `v4_plugin_hub.mjs` (all run with plain `node`, no Minecraft server required).

## 2025–2026 Open-Source Minecraft AI Bot Landscape

| Project | Core Stack | Key Architectural Highlight | License |
|---|---|---|---|
| **mindcraft-bots/mindcraft** | Mineflayer + Multi-LLM | Modular talking/coding/vision/embedding profiles, SES sandboxed `!newAction` | MIT |
| **moeru-ai/airi** (`airi-minecraft`) | Mineflayer + Voice/VRM | Neuro-sama-style AI VTuber stack with real-time voice & modular game agents | MIT |
| **yuniko-software/minecraft-mcp-server** | Mineflayer + MCP | Exposes Minecraft control as Model Context Protocol tools for Claude/LLM clients | MIT |
| **JesseRWeigel/mineflayer-chatgpt** | Mineflayer Swarm | 57 Voyager-style JS skills, Bubblewrap/seccomp sandbox, 2-failure stuck detector | MIT |
| **Romeo-5/Minecraft-HRL-Agent** | Mineflayer + DQN/HRL | 47-skill vocabulary, T5 planner + RL policy, 4-level automatic `StuckDetector` | Academic/OSS |
| **byte-qq/NeuroBridge** | Forge Mod + Baritone + MCP | Native client-side Baritone pathing + MCP action layer | MIT |
| **ygbkfc/BlockBuddy** | Mineflayer + ViaProxy | High-level skill loop + memory + companion persona | GPL-3.0 |
| **mc-dual-brain-bot (this repo)** | Mindcraft/Mineflayer Dual-System | Batched `ActionQueue` + background prefetch + `intentVersion` preemption in 1 Node process | **GPL-3.0-or-later** |

## Lazy Plugin Ecosystem & Headless Claude Code Forge (v3/v4)

The bot starts with **zero** optional plugins loaded. Every capability is `import()`-ed the first time it is actually needed and released again after 5 minutes of idleness, so a 2-core / 4 GB box can run the whole stack alongside a Minecraft server.

| Tier | Strategy | Examples |
|---|---|---|
| 1. Reuse | Prefer existing Mineflayer plugins, loaded on demand | `pathfinder`, `collectblock`, `pvp`, `auto-eat`, `armor-manager` |
| 2. Shrink | Replace heavy plugins with pure-JS subsets | `blueprint_builder.js` instead of a canvas-heavy builder, `lightweight_view.js` instead of a resident `prismarine-viewer` |
| 3. Forge | When nothing fits, ask headless Claude Code to write a new plugin and hot-load it | `plugin_forge.js` → `plugins/library/registry.json` |

The forge runs `claude -p … --output-format json --max-turns 6 --allowedTools Write,Edit,Read,Bash(node --check:*)`. A typical plugin takes ~25 s end-to-end, is syntax-gated with `node --check`, and is then dynamic-imported with a cache-busting URL (the previous version's `dispose()` is called first).

### Forge prerequisites (verified on Node 22 / Linux)

1. `claude` CLI ≥ 2.x on `PATH` (`npm i -g @anthropic-ai/claude-code`; a slow mirror like `registry.npmmirror.com` works fine).
2. An **Anthropic-compatible** endpoint for `ANTHROPIC_BASE_URL` — the gateway must serve `POST /v1/messages` (OpenAI-only `/v1/chat/completions` gateways need a translation layer).
3. No plaintext key in config: set `apiKeyHelper` in `~/.claude/settings.json` to a small script that prints the key from your existing secret store.
4. **`node` must resolve as a bare command.** The whitelist entry `Bash(node --check:*)` is a *prefix* match — if the model calls an absolute path such as `/usr/local/node-v22.11.0/bin/node`, the call is denied and the model burns every `--max-turns` retrying. Add `/usr/local/bin/node` (and `/usr/local/bin/claude`) symlinks when your runtime lives outside the default `PATH`.

Example `~/.claude/settings.json` for an OpenAI-compatible gateway that also speaks Anthropic Messages:

```json
{
  "apiKeyHelper": "/opt/mc/bin/anthropic-key.sh",
  "env": {
    "ANTHROPIC_BASE_URL": "http://127.0.0.1:3425",
    "ANTHROPIC_MODEL": "auto/deepseek-v4.1-flash",
    "ANTHROPIC_SMALL_FAST_MODEL": "auto/deepseek-v4.1-flash",
    "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1",
    "DISABLE_AUTOUPDATER": "1"
  }
}
```

## Quick Start

1. Copy `src/team/action_queue.js` and `src/team/coordinator.js` into your Mindcraft `src/agent/team/` directory.
2. Copy `profiles/companion.example.json` to your bot profile and configure your OpenAI-compatible model endpoints via environment variables or local `keys.json` (never commit secrets).
3. Verify syntax:
   ```bash
   npm run check
   ```
4. Monitor live build progress on demand (no background daemon):
   ```bash
   python tools/watch_mc_progress.py --ssh-alias your-mc-host --once --deepseek
   ```

## License

This project is licensed under the **GNU General Public License v3.0 or later (`GPL-3.0-or-later`)**. See [LICENSE](./LICENSE) and [NOTICE](./NOTICE) for full details.
## Running two companions without shared state

See [the two-role example](profiles/companions.example.json). DaFeiYu owns farm, animal and building work. XiaoFeiYu owns gathering and restocking. They share one supply handoff, not a task list or a writable state directory. `validateCompanionRoles` checks the declarative contract; it does not start a bot or enforce physical boundaries in a world.

Before deployment, bind the body and brain endpoints to loopback, assign a distinct Minecraft identity and private state directory per role, and give each process only the permissions it needs. Configure world coordinates and chest ownership on your server rather than copying someone else's bot state. Use host-side credentials and keep them out of the manifest and dashboard.

For acceptance, first leave the second bot idle, then test one bounded job per role. Compare per-service cgroup memory and CPU to the single-bot baseline, and check Paper TPS/MSPT and paging while both are active. Model quota is not a substitute for that measurement. Run `node --test test/companion_roles.test.js` to validate the example and rejection cases.
