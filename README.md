# mc-dual-brain-bot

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
- `profiles/companion.example.json` — Sanitized multi-model profile template (Dialogue, Executor, Code, Planner, Vision, Memory).
- `tools/watch_mc_progress.py` — Zero-daemon on-demand progress watcher with optional local DeepSeek/Claude Code diagnostic summaries.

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
