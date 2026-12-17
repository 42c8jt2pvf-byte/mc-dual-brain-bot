# v7 架构：Body–Brain–Task Kernel

> 状态：2026-12-17 已在百度云 DaFeiYu 上生产验证。  
> 代码：`next/brain-v7/`  
> 线上：`/opt/mc/brain-v7/`，systemd `mc-brain-v7.service`，端口 `38769`。

## 1. 目标与非目标

**目标**

- 玩家在聊天里说“把背包存一下”，bot **真的去开箱子、丢东西、走位**，而不是回“我没有手”。
- LLM 只在“需要判断”时调用；已知流程由确定性 skill 执行，不按步等模型。
- 每一步都有世界状态校验，模型不能自称完成。
- brain 崩溃/重启/换目标不丢任务、不串任务、不重复副作用。
- 安全反射（低血、溺水、被怪贴脸）可以抢占任务；聊天不抢占任务。
- 每一步可回放：为什么做、做了什么、结果如何、校验是否通过。

**非目标**

- 不是通用 Agent 框架；只服务 Minecraft companion。
- 不让模型在 body 进程里自由写代码/改自己（需要单独审批 + 沙箱，见 §9）。
- 不追求“全自动 24h 无人值守”作为第一版目标；先把可解释、可恢复、可验证做出来。

## 2. 总览

```mermaid
flowchart LR
  P[玩家 / QQ] -->|chat| B[Bridge 8777]
  B -->|HTTP /say /goal| BR[Brain v7 38769]
  BR --> D[Dialogue<br/>chat + start_task/stop_task/get_status]
  D -->|start_task| T[TaskRunner<br/>state machine + checkpoint]
  T --> PL[Planner<br/>submit_plan 1-5 steps]
  PL --> T
  T -->|skill call| BUS[BodyBus<br/>single writer + priority]
  BUS -->|MCP JSON-RPC| BODY[Body 38765<br/>mineflayer]
  BODY -->|20Hz| MC[Paper 1.21.6 25565]
  BODY -->|SSE chat/death/spawn/hurt| BR
  S[SafetyMonitor<br/>1.2s] -->|preempt| BUS
  S -->|pause/resume| T
  T --> TR[(brain-v7.jsonl)]
  D --> M[(mc_memory.db)]
  T --> CK[(state/brain-v7/task.json)]
```

### 进程/端口

| 组件 | 路径 | 端口 | 职责 |
|---|---|---|---|
| Paper | `/opt/mc/paper` | 25565 | 世界 |
| Body | `/opt/mc/body-mcp/server.mjs` | 38765 | mineflayer 连接、35 个 MCP 工具、SSE、状态快照 |
| Brain v7 | `/opt/mc/brain-v7/brain_v7.mjs` | 38769 | 对话、任务、规划、校验、安全、trace |
| Bridge | `/opt/mc/bridge/bridge.js` | 8777 | QQ/AstrBot ↔ brain |
| 旧 Brain | `/opt/mc/brain/brain.mjs` | 38766 | 保留回滚，已 disable |
| XiaoFeiYu body | `/opt/mc/xiaofeiyu-body/server.mjs` | 38767 | 第二个 companion（独立） |

## 3. 核心对象

### 3.1 Body（能力层）

Body 是唯一接触 mineflayer 的进程：

- 35 个 MCP 工具（`get_state`、`go_to_position`、`collect_blocks`、`craft_item`、`place_block`、`dig_block`、`chest_action`、`toss_item`、`eat_food`、`attack_entity`、`sleep_in_bed`、`get_terrain_map`、`use_plugin`…）。
- `/events` SSE：`chat`、`spawn`、`death`、`hurt`、`plugin_ready`。
- `/state` / `/health`。
- **不再自主干活**：`DISABLE_CEREBELLUM=1` 关闭 v6 的“小脑顺手砍树/捡掉落/收小麦”；这些行为要么由任务触发，要么由安全反射触发。
- **不再自改代码**：`ALLOW_SELF_MODIFY=0` 时 `forge_plugin` / `request_claude_fix` 直接返回“已禁用”。

Body 的 `chest_action` 支持 `x/y/z` 指定容器；`store` skill 用它在满箱时换下一个。

### 3.2 Skill（技能层）

`next/brain-v7/skills.mjs` 中每个 skill 是：

```js
{
  tool: 'chest_action',              // 或 run() 组合多个 body 调用
  description: '...',
  schema: { type:'object', ... },    // JSON Schema 子集，运行时强校验
  precheck(args) { ... },            // 可选，参数间约束
  async run(ctx, args, {signal}) {}, // 可选，组合技能
  verify(before, after, args, result) // 必须，基于世界状态/结果判断
}
```

当前核心 skill：`goto`、`goto_player`、`collect`、`craft`、`place`、`dig`、`eat`、`attack`、`flee`、`surface`、`sleep`、`chest`、`store`、`till_sow`、`terrain`、`scan`、`equip`、`smelt`、`pickup`、`toss`、`give`、`say`、`use_plugin`。

**关键约束：模型不能直接执行任意 JS，也不能绕过 schema 调 body 工具。** 它只能从 skill 列表里选，参数由运行时校验。

### 3.3 TaskRunner（任务层）

任务对象：

```json
{
  "id": "task_xxx",
  "goal": "把背包里的小麦种子和小麦存进箱子",
  "status": "running|paused|blocked|done|failed|cancelled",
  "plan": [{ "skill": "store", "args": {...}, "expect": "..." }],
  "cursor": 0,
  "steps": 2,
  "history": [{ "skill": "store", "ok": true, "reason": "...", "before": {...}, "after": {...} }],
  "repairs": 0,
  "plannerCalls": 2,
  "autoComplete": false
}
```

状态机：

```mermaid
stateDiagram-v2
  [*] --> running: start(goal)
  running --> running: step ok / next plan
  running --> paused: safety preempt / death
  paused --> running: hazard cleared / respawn
  running --> running: step fail -> repair plan (max 2)
  running --> done: planner done / routine autoComplete
  running --> failed: 2 repairs failed / 80 steps / 12 plans
  running --> cancelled: player stop / replaced
  done --> [*]
  failed --> [*]
  cancelled --> [*]
```

- **每步之后 checkpoint** 到 `/opt/mc/state/brain-v7/task.json`；brain `kill -9` 后 systemd 重启，`load()` 从 `cursor` 继续。
- **generation + task identity**：`start()`/`cancel()` 会 bump generation；旧任务在飞的 step 返回 `superseded`，绝不写新任务的 cursor/history。
- **重复只读步骤防护**：同一 `goto`/`goto_player`/`terrain`/`scan`/`sleep`/`chest list` 连续成功会被判失败，逼 planner 做实质动作。
- **空计划防护**：planner 返回空 steps 且未 done → 自动 `repair` 一次，并在提示里要求“直接给 1~3 个具体步骤”；连续空才 fail。
- **routine 快路径**：`吃/睡/看地形/走过来/收小麦` 等简单目标由 `Planner.routinePlan` 直接给出步骤，`autoComplete=true`，执行完即完成，不再问一次 LLM。

### 3.4 Planner（慢脑）

- 一次只调一次 `submit_plan`，输出 `steps`（1~5）+ `done` + `summary`。
- prompt 只包含：8 条硬规则 + skill 目录 + 当前状态（压缩）+ 记忆 + 最近 5 步结果（含参数）。
- 明确规则：已在目标 3 格内不许再 `goto`；存东西直接 `store`/`chest deposit`；不许先 `chest list`；同一技能+参数不许连续重复；不许 RCON/斜杠/刷物品。
- 失败时带真实 `reason` 重规划；planner 不负责“记状态”，状态在 TaskRunner。
- 当前模型：`auto/deepseek-v4.1-flash`（OpenAI 兼容网关 `127.0.0.1:3425`）。

### 3.5 Dialogue（嘴 + 手）

`Dialogue.reply` 先走确定性控制：

- `状态/进度/在干嘛` → 直接返回任务状态 + 位置/血量/饥饿，不调模型。
- `停/取消/别干` → `runner.cancel`。
- `过来/来我` → 生成 `走到玩家 <sender> 身边` 任务。

其余进 LLM，带三个工具：

- `start_task({goal})`：玩家要求做事时**必须**调用；系统真的起任务。
- `stop_task({})`：玩家明确停止时调用。
- `get_status({})`：玩家问状态时调用。

若模型没调用工具、但消息明显是动作请求（`存一下/丢/挖/砍/种/收/建/睡/过来…`，且不是问句、不是“别/停”），走**确定性兜底**直接 `start_task`。所以即使模型抽风，也不会退化成“只有嘴”。

聊天发送走 `body.rpc('chat')` 直连，不排在 55 秒的采集任务后面；回答可以“边说边干”。

### 3.6 SafetyMonitor（System 1）

1.2 秒轮询 `get_state`，规则优先于任务：

| 条件 | 动作 | 优先级 |
|---|---|---|
| 水中且氧气 <14 | `go_to_surface` | 100 |
| 敌对 ≤8m 且 血≤16（或 recently attacked） | `move_away 14` | 100 |
| 食物 <20 且（食物≤6 或 血≤10） | `eat_food` | 100 |
| 被玩家攻击（`recentEvents` 解析 `来源:name`） | 先 `flee`，不站着吃东西 | 100 |
| 食物满时 `eat_food` 返回 `Food is full` | 60 秒内不再尝试 | — |

安全动作通过 `BodyBus` 抢占任务 step；任务被 `pause('safety:...')`，危险解除后自动 `resume`。死亡事件暂停任务，respawn 后 5 秒恢复。

### 3.7 Memory / Trace

- `McMemoryStore`（SQLite，`/opt/mc/memory/mc_memory.db`）：玩家对话、事实、地标、目标、死亡。
- `brain-v7.jsonl`：`task.start/plan/step/pause/resume/done/fail`、`safety.act`、`event.chat`，带 `before/after` 状态摘要。
- `/dashboard`：任务、计划、状态、最近对话、记忆统计。
- `/trace?n=50`：最近 trace。

## 4. 控制流（一次“存东西”）

```text
玩家: 去把手里的杂物存一下
  → Body SSE chat
  → Dialogue LLM 调 start_task("把背包里的种子和小麦存进箱子")
  → TaskRunner.start
  → Planner.new: [store({items:{wheat_seeds:134,wheat:21}})]
  → BodyBus.run(chest_action deposit) × N
  → get_state: 种子 134→70→6→0, 小麦 21→0, 空位 4→8
  → verify: inventoryDelta < 0 → ok
  → Planner.continue: done=true
  → TaskRunner.complete → memory.clearActiveGoal
```

失败路径：

```text
store 返回 destination full
  → verify 无减少 → step fail
  → Planner.repair: 换 chest(-322,63,133) 再存
  → 成功 → done
```

## 5. 与开源架构的对照

| 项目/文档 | 借了什么 | 没借什么 |
|---|---|---|
| **Mindcraft** | 命令即工具、profile 多模型、`get_state` 式世界快照 | 单函数大循环、文本 code block 当函数调用、改源码加命令 |
| **Voyager** | 技能库“成功才入库”、用自然语言描述检索技能 | 进程内执行生成代码、无沙箱、无淘汰 |
| **mineflayer-chatgpt / minecraft-agent-swarm** | 四路大脑（strategic/reactive/critic/chat）、两层代码信任、watchdog、失败注入下一轮 prompt | 本机无沙箱模式、中央协调者 |
| **minecraft-mcp-server** | 最小可组合工具面、MCP 作为 body 协议 | 每步一次 LLM 往返、版本锁定 |
| **airi** | body/brain/voice 分包、互不阻塞 | 单体大仓耦合 |
| **Claude Agent SDK** | 控制流归运行时、hooks 做权限/审计、subagent 独立上下文、skills 渐进披露 | 把游戏 tick 塞进 agent loop |
| **Letta / MemGPT** | core memory（常驻）+ archival（可检索） | 第一版不做向量库，先用 SQLite + 关键词 |
| **LangGraph** | checkpoint / interrupt / 可恢复 | 不用图编排实时循环；图对 20Hz 是过度设计 |

## 6. 可用性设计（为什么这次“能用”）

1. **一条命令起 brain**：`node --experimental-sqlite brain_v7.mjs`，env 只有 6 个。
2. **聊天即入口**：不需要记 `!goal` 语法；说人话就起任务。
3. **失败有明确下一步**：`reason` 是“距目标 2.2 格（允许 4）”“种子背包变化 0”，不是“模型觉得失败了”。
4. **换目标不炸**：generation 隔离 + checkpoint。
5. **重启不断线**：body 不动，brain 重启 <1s；任务从 checkpoint 续。
6. **可回放**：每一步 before/after 状态 + 结果 + 校验原因。
7. **可回滚**：旧 brain/body/bridge 备份都在，systemd 开关切换。

## 7. 部署

```bash
# 1) 文件
scp next/brain-v7/*.mjs next/brain-v7/package.json baidu:/opt/mc/brain-v7/
ln -sfn /opt/mc/mindcraft/node_modules /opt/mc/brain-v7/node_modules
chown -R mc:mc /opt/mc/brain-v7

# 2) service
cp next/deploy/mc-brain-v7.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now mc-brain-v7

# 3) bridge 指向 38769
cp next/deploy/30-bridge-v7.conf /etc/systemd/system/mc-bridge.service.d/
systemctl daemon-reload && systemctl restart mc-bridge

# 4) body 关闭小脑/自改
cp next/deploy/30-body-v7.conf /etc/systemd/system/mc-body-mcp.service.d/
systemctl daemon-reload && systemctl restart mc-body-mcp
```

详细命令与验收见 `next/README.md`。

## 8. 当前限制 / 下一步

**限制**

- 一次只有一个 active task；新目标会替换旧目标（没有队列/优先级）。
- 身体层已用 `BODY_WRITER_TOKEN` 限制单一写入者；任务层还没有 mission/queue，长目标被短任务替换后不会自动恢复（见 `ARCHITECTURE-REVIEW-2026-12-17-V7.md`）。
- 规划仍是单步/小批，复杂建造（别墅、农场全流程）需要更多领域 skill 和 blueprint 编译。
- `store` 只按 `knownChestsSummary` 里的容器顺序尝试；没有容量建模。
- 记忆还没有做向量检索；`buildPromptMemory` 是关键词 + 最近对话。
- body 的 35 个工具里仍有若干未纳入 skill 白名单（`villager_trade`、`follow_player` 等）。
- 没有 24h 长跑/TPS/内存曲线。

**下一步（按优先级）**

1. 任务队列 + 玩家优先级（OP > 普通玩家 > 自主），而不是“后到替换先到”。
2. 技能库成功统计 + 淘汰；`terrain`/`scan` 结果缓存，减少重复扫描。
3. 复杂任务：blueprint 编译成 `place/dig` 步骤序列，带材料清单和脚手架回收。
4. 记忆：地标/箱子容量/农田状态结构化；`remember_fact` 作为 skill。
5. 代码自修改：独立沙箱 worker + 测试夹具 + OP 审批 + 版本回滚，绝不 `import()` 进 body。
6. 评估集：10 个固定场景（存物、回家、睡觉、收麦、补种、造工作台、挖铁、逃岩浆、被玩家打、重启续跑），每次改动跑一遍。

## 9. 安全说明（“全部权限”的边界）

本次生产部署按“游戏内动作全部放开”执行：走路、挖、放、合成、开箱、丢弃、战斗、睡觉、用插件都由任务/安全层直接调用，不再逐动作问玩家。

**2026-12-17 追加授权**：owner 明确允许 bot 自己写插件、改自己的代码。生产 body 已加载
`ALLOW_SELF_MODIFY=1`，开放：

- `forge_plugin`：无头 Claude Code 在 `plugins/library/` 写纯生存插件，`node --check` 后热加载；
- `request_claude_fix`：`mc_watchdog.py` 审计并最小修复 body/插件，带备份、语法门禁、
  失败回滚、15 分钟冷却。

仍保留的硬边界：

- **纯生存**：禁止 RCON、斜杠命令、`/fill`、`/setblock`、`/give`、刷物品；
  body 的 `chat` 禁止 `/` 开头，watchdog 有禁用词表。
- **单写入者**：`DISABLE_CEREBELLUM=1` 不放开。小脑不是权限问题，它是第二个写入者，
  会和大脑的 `BodyBus` 抢身体；打开它等于重新制造“双回复/双动作”。
- **可回滚**：启用前备份 body 与插件库到 `/opt/mc/backups/`；`request_claude_fix` 失败会
  恢复 `server.mjs.bak-watchdog`；关闭自修改只需删除 `50-self-modify.conf` 并重启 body。

残余风险要说清楚：插件是 `import()` 进 body 同进程，不是真沙箱；无头 Claude 也能改
`server.mjs`。这次是按 owner 的明确授权执行，不代表它已经具备生产级隔离。要做更硬的隔离，
下一步仍是 quarantine → 子进程 → 固定测试 → 审批 → 版本回滚。
