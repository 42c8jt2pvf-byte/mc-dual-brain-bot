# Native render audit (Paper 1.21.6 / JDK 21)

The renderer consumes a frozen 41×25×41 voxel grid; it does not need a Minecraft client or GPU. First-person color and depth are computed at 240×144 and map output is 237×253. HUD drawing and PNG encoding work on the HTTP worker, **not** world access. The snapshot collector still visits 42,025 cells on the tick thread per capture, normally once every 4 ticks: up to 210,125 cell queries/sec at 20 TPS. Creating a defensive voxel copy adds another 42,025 bytes per snapshot (~205 KiB/s at 5 Hz). No part of this benchmark measures capture, HTTP, model calls, chunk loading, idle CPU, RSS or live MSPT.

Each snapshot caches at most one encoded PNG for each of the two views, not all past frames; simultaneous requests of the same view share the first encode. Fresh snapshots remain independent; callers get detached output buffers. This addresses bursts from multiple consumers, not a single client sampling one view every few seconds. Rendering each new frame still allocates a depth buffer and two raster images when both views are requested. Do not equate “headless” with zero tick cost.

Test from the repo root, using JDK 21:
```sh
sh next/native-plugin/test-renderer/check.sh
sh next/native-plugin/test-renderer/check.sh bench
sh next/native-plugin/test-renderer/check.sh signature
```
The tiny compile-only Material fixture is used for synthetic scenes; neither Paper material mapping nor plugin loading is tested. Never ship this fixture in the plugin. Tests decode both PNGs and cover snapshot isolation, concurrent reads and cache invalidation. The signature mode hashes decoded RGB only, comparing before/after on the same fonts/JDK. Four day/night FPV/map output hashes matched base 9f2823f.

Example on one shared cloud runner, headless JDK 21, flat grass grid with no entities, 8 warmups, 25 paired FPV + radar samples per mode. Durations exclude constructing the scene. Not a performance CI threshold or a production estimate:

| Workload | Base median / p95 | Candidate median / p95 |
|---|---:|---:|
| One request for each view of a fresh snapshot | 8.828 / 16.534 ms | 7.975 / 9.347 ms |
| Requests for both views of the same already-rendered snapshot | 8.335 / 13.632 ms | 0.022 / 0.048 ms |

Production acceptance should compare separate capture-only, one-consumer and multiple-consumer runs on an authorized Paper staging instance: warmed baseline, same location and player load, measured server MSPT (p50/p95/p99), RSS/GC, CPU and frames served. Compare idle and moving, inspect missing/occluded targets, and confirm snapshot capture does not force chunk loads near unloaded boundaries. Do not claim a live resource advantage until that comparison exists.
