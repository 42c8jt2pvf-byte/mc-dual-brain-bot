# Paper native readiness audit

Baseline: `9f2823f`. The installed legacy bot, the Paper native plugin, and the dashboard are distinct systems. Nothing in this review is evidence of current production deployment.

| Layer | Native path | What proves it |
| --- | --- | --- |
| Player input | Paper chat event → SSE → Native Node brain → configured model | A command from a human enters the brain queue and is not overwritten by an idle event. |
| Action | Model emits allowlisted JSON intents → localhost Paper plugin → tick executor | The queue receipt is not execution. A bounded action is verified in the game and against a real result. |
| Vision | Main thread snapshots world → off-thread Java voxel renderer → PNG | Profile snapshot and PNG separately. A benchmark on an immutable synthetic snapshot is not server MSPT or TPS. |
| Integration | Paper plugin JAR + optional Node planner | Fresh-install using generated config and an explicit gateway; never copy live credentials or set the native plugin up as a client mod. |

## Rendering budget

The renderer avoids a separate Minecraft client or GPU for first-person and map images. Cached encoding helps repeated reads of the same snapshot. The current world acquisition still reads 41×25×41 cells per scan (42,025 cells), roughly 210,125 per second at one scan every four ticks on a 20-TPS server. Snapshot frequency, block access, chunk residency, and number of agents remain the dominant scaling questions. SSE output still performs synchronous writes in the tick path; bound/disconnect slow subscribers before expanding to multiple agents. Keep Bukkit reads on the main thread; measure idle vs. active p50/p95 MSPT, process RSS and CPU, and missed snapshots at one and multiple agents. Do not extrapolate renderer-only numbers to production.

## Deployment and acceptance gates

1. Build on JDK 21 against Paper 1.21.6. Use a disposable Paper instance first, with model calls and mutations off by default. Keep action, telemetry and image endpoints internal.
2. Verify startup with a fake local model/body; then verify the installed JAR under Paper, with the NPC visible (it is not a logged-in player). No game-world mutation is needed for the initial test.
3. A player, 5–8 blocks away on clear ground, asks the companion to walk over and wave. Record the queue acceptance, the same-world movement/result, and the visible wave. Require ≤3 blocks at arrival, no false success on timeout or world change, and 30 minutes without unexpected disconnects or repeated failures.
4. Only then enable world mutations in an explicit test world. A world-name gate does not replace plot authorization or a block-ownership ledger; do not enable autonomous building in an inhabited production world until these policies are actually enforced.
5. Prefer a server plugin for Paper users (no client installation). A future Fabric/NeoForge mod should share the intent/receipt contract but implement a separate server-world adapter and tests; renaming the Paper JAR will not make it compatible.
