# mc-dual-brain-bot 架构审计（2026-12-17）

审计对象：

1. 公开仓库 `42c8jt2pvf-byte/mc-dual-brain-bot`，HEAD `ec432c0`（2026-12-16）。
2. 百度云线上实际运行的 v6 栈：`mc-body-mcp` + `mc-brain` + `mc-bridge` + watchdog。
3. 线上 v5 补丁包与部署快照（`_tmp/mc-v5-20261217/`）。

结论先说：**公开仓库不是一套可运行的架构，线上 v6 也不是“双脑”，而是“35 个工具 + 一个巨型 prompt + 一个随时会写错状态的单循环”。** 聊天层没有接动作工具，所以它会说“我只有嘴没有手”；任务层没有状态机，所以它会重复 goto、对着满箱子重试；服务层用 `PartOf=mc-paper` 只停不启，所以 paper 一重启 brain 就永久掉线。下面按证据列。

---

## 1. 公开仓库：按 Quick Start 跑不起来

| 证据 | 结果 |
|---|---|
| `node -e "import('./src/team/coordinator.js')"` | `ERR_MODULE_NOT_FOUND: src/vision/lightweight_view.js`（该文件不在仓库里） |
| `npm test` | `Missing script: "test"` |
| `npm run check` | 只 `node --check` 了 `action_queue.js` 和 `coordinator.js`，不解析 import，因此上面的断链检查不出来 |
| `README.md` Quick Start | 只让你拷 `action_queue.js` + `coordinator.js` 到 Mindcraft，但 `coordinator` 还依赖 `state_delta.js`、`../vision/lightweight_view.js`、以及被改过的 `agent.js` / `prompter.js` / `actions.js`；这些都不在仓库 |
| `test/*.mjs` | 全部是 mock 的离线单测，没有一次真实 body/MCP/Minecraft 集成；而且不在 `npm test` 里 |

一个用户按 README 走，第一步就会 import 失败。仓库里也没有 `agent.js` 的补丁、没有安装器、没有依赖声明（`package.json` 只有 `check`/`watch` 两个脚本）。

**这不是“难用”，是“没有入口”。**

---

## 2. 文档与实现不符（公开仓库）

| README 说法 | 实现 |
|---|---|
| `README.md:22` “Instant hazard check (HP / lava / hostile mobs within 6m)” | `src/team/action_queue.js:78-85` 只检查 `interrupt_code` / `health<=8` / `oxygen<8`，没有岩浆、没有敌对生物 |
| `README.md:23` “Emits concise stage progress briefs ([进度 1/5])” | `src/team/action_queue.js:133-135` `formatStageBrief()` 永远返回空字符串；同一份 README 的 `:31` 又说“silent execution / zero progress spam” |
| `README.md:34` `BodyArbiter` “so pathfinding and actions never fight” | 仓库内除测试和 `lazy_plugin_manager` 注册表外，没有任何地方实例化 `BodyArbiter`；线上 `agent.js` 也没有 |
| `README.md:35` `StuckDetector` 4 级自动脱困 | 同样没有实例化；线上 agent 里搜不到 `StuckDetector` |
| `README.md:31` “background prefetch when queue drops to ≤1” | 仅在上一个 batch 的最后一步、且 `i+1 < max_responses` 时启动；它是“下一步预取”，不是“边做边想”的持续重叠 |
| `README.md:37` “0 MB idle overhead” | `lazy_plugin_manager.js:58-72` 的 idle eviction 只是把 `instance` 引用置空；ESM module cache 和 `bot.loadPlugin()` 注册的插件不会卸载，RSS 不会真的回到 0 |

这些不是小笔误，而是**把设计意图当成已实现能力写进了 README**。审计时必须以代码为准。

---

## 3. 线上 v6：body/brain 拆分方向对，但实现是“单循环 + 大 prompt”

### 3.1 实际结构

```
Paper 25565
   │ mineflayer
/opt/mc/body-mcp/server.mjs   1902 行，35 个 MCP 工具
   │ HTTP /mcp + /events
/opt/mc/brain/brain.mjs       842 行，一个 runBrainTurn 循环
   │ HTTP /say /goal /status
/opt/mc/bridge/bridge.js      QQ/AstrBot 桥
```

拆分本身是对的：brain 重启不断开 Minecraft。问题在于 brain 的实现。

### 3.2 `runBrainTurn` 是 300 行的“大 prompt 单循环”

- `brain.mjs:357-668`：一个函数里做状态读取、记忆、反馈识别、30 行 system prompt、工具循环、动作记录、异常判断、自动续跑。
- `brain.mjs:413-445`：每轮把角色设定、纯生存规则、插件目录、滚动计划、最近动作、异常提示、延迟工具目录、实时状态、记忆、补救提示全部拼进一个 system prompt。
- `brain.mjs:458-636`：最多 8 步工具调用；每一步都重新把一堆文本塞回 `msgs`。
- `brain.mjs:657-665`：任务结束后 250ms 就 auto-resume 下一轮；没有“任务状态机”，只有“prompt 里写着目标”。

这带来的直接后果是：**模型每一步都在重新理解“我在干什么”，而不是运行时告诉它“第 3/7 步成功了，下一步执行什么”。**

### 3.3 聊天层没有动作工具（“只有嘴没有手”）

v6 的聊天路径 `brain.mjs:289-332` 只调用 `openai.chat.completions.create` 生成文本，`tools` 为空。玩家说“存一下”，模型只能回“我没有手”，因为**它确实没有可调用的动作工具**。

body 明明有 `chest_action` / `toss_item` / `place_block` / `dig_block` 等 35 个工具（`server.mjs:536-900`），但聊天模型看不到、也调不到。这是“嘴”和“手”之间缺了一层 **intent → task** 的路由。

### 3.4 planner 会重复 goto、对着满箱子重试

线上 trace 实例（2026-12-17 12:02-12:06）：

- 同一位置连续 3 次 `goto(-321,63,128)`；每次 `verify` 都说“距目标 2.2 格，成功”，然后 planner 继续给 `goto`。
- 走到满桶旁后，`chest action=list` 成功，但下一轮 planner 返回空计划；`expand` 直接 `task.fail`，没有“空计划 → 修复”的路径。
- `store` 第一次存入 63 个圆石后，planner 才发现桶满了，剩 9 个要换箱子；说明 planner 没有把“容器容量”作为状态。

这些不是模型笨，是**运行时没有约束**：没有“同一只读步骤禁止重复”、没有“空计划必须修复”、没有“store 自动换容器”。

### 3.5 任务替换会串线（最危险）

线上 trace 12:17：

- 旧任务 `goto` 还在飞，新任务 `看一下周围地形` 已 start。
- 旧 `goto` 的 step 结果写进了新任务的 `cursor` / `history`（新任务 `steps=1`、planner 直接进入 `continue`），导致新任务被旧状态污染并最终空计划失败。

根因：`TaskRunner.cancel()` 只把 `this.task=null`，但正在跑的 `run()` 循环还持有 `this.task` 引用；`executeStep` 完成后继续写 `this.task.cursor`。这个 bug 在生产里表现为“换目标后行为错乱”，非常难排查。

### 3.6 服务生命周期：brain 只停不启

- `/etc/systemd/system/mc-brain.service`：`PartOf=mc-paper.service`，`Restart=always`。
- `PartOf` 的语义是“paper 停/重启时一起停”，但**paper 启动时不会把 brain 拉起来**。
- 2026-12-17 16:28 body 重启后，`mc-brain` 处于 `inactive/dead`，`ExecMainStatus=15`（SIGTERM），没有 `NRestarts`。body 单独跑着“小脑自动干活”，brain 不在，watchdog 每 10 分钟报 `Reached max turns (6)`。
- 线上 `watchdog_state.json` 的 `deaths_recent` 到 19；bot 在基地附近反复死亡。

### 3.7 安全边界

- `/opt/mc/brain/brain.mjs:11-12` 直接 import `ops_governor.js` / `mine_evolve.js`。
- v5 `files/ops_governor.js:124-130`：只有 `requires_server_restart`/`server_restart` 才需要 OP 确认；`plugin`、`behavior`、`bot_code`、`server_ops` 全部 `auto_approved`（`:167`）。
- `files/ops_governor.js:295`：`claude -p ... --permission-mode bypassPermissions --max-turns 12`。
- `files/plugin_forge.js:16-22`：从 `/opt/mc/mindcraft/keys.json` 读 API key，注入子进程；`:103` 把生成文件 `import()` 回主进程。
- body 的 `request_claude_fix` 会 spawn `mc_watchdog.py`，后者再以 `--dangerously-skip-permissions --max-turns 6` 跑 Claude Code。
- `settings.js:22` `allow_insecure_coding: true`；`!newAction` 可执行生成代码。

方向没错（“模型可以改自己/服务器”是很强的能力），但**权限、审批、回滚、审计**没有形成一条可验证的链。v6 里“OP 确认”已经被 v5 补丁改成“除重启外自动执行”，这是明显的权限回退。

### 3.8 可观测性

- 只有 `console.log` / `journalctl` / 一个 SQLite 记忆库。
- 没有 per-task trace、没有 step 级输入/输出/校验结果、没有“为什么这步失败”的结构化记录。
- 排查靠 grep 日志和看 `watchdog_state.json`；这就是为什么“难用”——**你无法复现它为什么这么做**。

---

## 4. 为什么“非常非常难用”

从三个角色看：

1. **新用户**：仓库跑不起来（import 断链、无 entrypoint、无依赖、无 `npm test`）。README 的“Quick Start”是假入口。
2. **运维**：改一个行为要同时动 regex、prompt、body 工具、systemd、profile，还要赌模型这次听不听话；没有任务状态、没有 trace、没有回滚。
3. **玩家**：聊天里说“存一下”，bot 只能说“我没有手”；说“看地形”，它重复 goto；换目标后旧任务串进新任务；paper 一重启 brain 就没了。

一句话：**现在的“架构”是“prompt 里写意图 + 模型自己记状态 + 出问题让 Claude Code 改代码”。这不是运行时，是祈祷。**

---

## 5. 值得保留的部分

- body/brain 进程拆分：brain 重启不断 MC 连接，方向正确。
- 35 个 MCP 工具：覆盖面足够，`get_state` 的状态字段（位置/血量/饥饿/背包/附近实体/箱子账本/掉落物）很有用。
- 纯生存约束、箱子账本、地形俯视图、`knownChestsSummary`：这些是实际玩出来的领域知识。
- `!newAction` 的 SES/membrane 沙箱思路（Mindcraft 上游）：代码执行需要隔离，这个方向对。
- 公开仓库里的 `StateDeltaTracker`、blueprint/catalog、`CancellationToken` 思路：可以作为 v7 的参考，但不要直接当运行时。

---

## 6. 新架构

见 [ARCHITECTURE-V7.md](./ARCHITECTURE-V7.md) 和 `next/brain-v7/`。

核心变化：

1. **聊天不是“嘴”，是入口**：给对话模型 `start_task` / `stop_task` / `get_status` 三个工具；玩家说“存一下”，直接生成任务，不再回答“我没有手”。
2. **任务不是 prompt，是状态机**：`queued/running/paused/blocked/done/failed/cancelled` + 每步 checkpoint；brain 重启后续跑。
3. **每步不是自由发挥，是 typed skill**：skill 有 JSON schema、precondition、真实执行、world-state verify；模型不能自称“存好了”。
4. **同一时刻只有一个写者**：`BodyBus` 按优先级串行化 body 调用；安全反射可以抢占任务，聊天发送不抢。
5. **换任务不串线**：`generation + task identity`，旧 step 的结果直接丢弃。
6. **不让模型改自己的代码**：body 的 `forge_plugin` / `request_claude_fix` 默认关闭；需要时单独审批、单独沙箱、单独回滚。
7. **可观测**：`/opt/mc/logs/brain-v7.jsonl` 记录 task/plan/step/safety 事件，`/dashboard` 和 `/trace` 可回放。

---

## 7. 线上验收（2026-12-17）

| 场景 | 结果 |
|---|---|
| 聊天“你好，报一下状态” | 回复状态，1 次 LLM 调用；不再说“没有手” |
| 聊天“吃一个苹果” | 实际调用 `eat_food`，饥饿 17→20，step verify 通过 |
| 聊天“走到玩家 Ii_Yys 身边” | `goto_player` 到达 2.4 格，verify 通过 |
| 聊天“把背包里的种子和小麦存一下” | `store` 实际存入；种子 358→0，小麦 183→0，空位 0→8；任务 done |
| 游戏内聊天（XiaoFeiYu 发）“报一下状态” | body SSE → brain → 游戏内回复，链路通 |
| 游戏内聊天“去把背包里的圆石存进箱子” | 实际存入 72 个圆石（63 到 barrel，9 到 chest），空位 8→10，任务 done |
| brain `kill -9` 后 systemd 重启 | journal 出现 `resume checkpoint task_...`，任务继续并完成 |
| 任务替换（A 未完成时 start B） | B 不被 A 的 cursor 污染；单元测试覆盖 |
| 空计划 | 自动转 `repair`，连续空才 fail；不再一次空计划就死 |
| 满箱子 | `store` 支持指定容器 + 自动换下一个；实测 63→9 两个容器 |

未验证/待观察：

- 24 小时长跑、Paper TPS/MSPT、内存泄漏。
- 多玩家同时指令的优先级（目前后到任务替换先到任务）。
- 真实 QQ 端到端（bridge HTTP 已验证，AstrBot 侧未在本次窗口内发消息）。
- 复杂建造/挖矿的长任务（当前只验证了 store/goto/eat/terrain）。

---

## 8. 回滚

线上保留了以下备份/开关：

- body：`/opt/mc/body-mcp/server.mjs.bak-v6-pre-v7`、`server.mjs.bak-v7-pre-chest`
- bridge：`/opt/mc/bridge/bridge.js.bak-v7`
- 旧 brain：`/opt/mc/brain/brain.mjs` 未删；`mc-brain.service` 已 disable
- 新 brain：`mc-brain-v7.service`，端口 38769
- body drop-in：`DISABLE_CEREBELLUM=1`、`ALLOW_SELF_MODIFY=0`
- bridge drop-in：`BRAIN_HTTP_URL=http://127.0.0.1:38769`
- watchdog timer：已 stop + disable（旧 watchdog 的 `--max-turns 6` 只会刷 `AUDIT_ONLY_NO_PATCH`）

回滚步骤：

```bash
systemctl stop mc-brain-v7
systemctl disable mc-brain-v7
cp /opt/mc/body-mcp/server.mjs.bak-v6-pre-v7 /opt/mc/body-mcp/server.mjs
systemctl restart mc-body-mcp
systemctl enable --now mc-brain   # 旧 brain
# bridge 指回 38766
```
