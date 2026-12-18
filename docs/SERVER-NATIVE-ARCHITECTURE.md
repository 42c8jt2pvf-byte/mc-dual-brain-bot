# Server-Native Architecture (`dafeiyu`) & Dual-Track Coexistence

## Overview
Alongside the Mineflayer + MCP legacy architecture (`DaFeiYu`), this repository includes a **Server-Native Architecture (`dafeiyu`, lowercase)** running directly inside the Paper 1.21.6 JVM at 20 TPS:

| Layer | Legacy Track (`DaFeiYu`) | Server-Native Track (`dafeiyu`) |
| --- | --- | --- |
| Body Runtime | Mineflayer (`mc-body-mcp`, `:38765`) | Paper 1.21.6 Plugin `DaFeiYuNative.jar` (`:38767`) |
| Brain Runtime | `next/brain-v7` / `mc-brain` (`:38766`) | `next/brain-native/brain_native.mjs` (`:38768`) |
| Vision | Overhead 2D map PNG | Off-thread First-Person 3D Voxel Raycaster (`/fpv.png`) + Overhead Radar (`/map.png`) |
| Action Interface | MCP tool calls / plugins | Native structured Intent DSL batches (`POST /exec`, zero JS transpilation) |
| Persistence | Server player data + `/opt/mc/memory/` | Pure-survival `/opt/mc/native-agent/dafeiyu_state.json` + `/opt/mc/memory_native/` |

## Dual-Bot Live Dashboard
`next/web/dafeiyu.html` provides a top-level architecture switcher:
- Legacy view polls `/api/dashboard` and `/api/map.png`.
- Native view (`?bot=native`) polls `/api/native/dashboard`, `/api/native/fpv.png`, and `/api/native/map.png`.

## Live Production Verification (2026-12-18 / 2026-12-19)
- `DaFeiYuNative.jar` compiled with OpenJDK 21 and loaded on Paper 1.21.6 (`127.0.0.1:38767`).
- `mc-brain-native.service` active on Aliyun (`127.0.0.1:38768`), multimodal vision confirmed (`visionSupported: true`, ~5.3s latency on `auto/deepseek-v4.1-flash`).
- Verified pure-survival autonomous excavation and navigation (`totalMined: 6`, `totalWalked: 27.2m`, live `mine_block`/`chat`/`emote` intent batches).
