# GTM v1 契约

> 所有实现按本文件；JSON 形状以 `types.mjs` 为准。没有 `schemaVersion: "gtm.v1"` 的对象一律拒绝。

## 0. 角色

| 组件 | 位置 | 权限 |
|---|---|---|
| Body | GT Modern 1.20.1 **客户端** Forge mod | 真实玩家动作，唯一写入者 |
| Pack | GT Modern 1.20.1 **服务端** Forge mod | 只读：注册表/配方/机器/任务 |
| Brain | Node | 只通过 HTTP 调 Body/Pack |

Body 与 Pack 都只监听 loopback；Body 的动作/聊天必须带 `x-writer-token`。Pack 只读，可匿名读，
但默认仍绑定 loopback。

### 0.1 拓扑（必须按这个部署）

| 主机 | 组件 | 端口 |
|---|---|---|
| 客户端主机（真实 GT Modern 客户端） | Body + Brain + PackClient | Body `127.0.0.1:38780`；PackClient 连本机 `127.0.0.1:38781` |
| 服务端主机（GT Modern 测试服） | Pack（只读） | `127.0.0.1:38781` |
| 隧道 | 客户端 → 服务端 | `ssh -N -L 38781:127.0.0.1:38781 user@server` |

Brain 放在客户端主机，Body 走本机 loopback；Pack 通过 SSH 本地转发到客户端主机的
`127.0.0.1:38781`。**不要**让 Brain 直接连服务端公网端口，也不要把 38780/38781 对外开放。
没有隧道时只能拿 Pack 的启动快照，`machines`/实时进度不可用，M2 不算通过。


## 1. Body HTTP

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/health` | 连接、玩家、版本、fingerprint |
| GET | `/state` | 玩家/背包/容器/附近方块/附近实体/机器/世界时间 |
| GET | `/events` | SSE：`hello` `chat` `death` `hurt` `container_open` `container_close` `job`；每条带 `id`/`seq`，支持 `Last-Event-ID` 重放最近 N 条 |
| POST | `/act` | 提交一个动作，返回 `accepted/rejected` |
| GET | `/job/{id}` | 查询 job 状态与证据 |
| POST | `/cancel` | 取消 job；已发生的物理动作不回滚，只停止后续 |
| POST | `/chat` | 等价 `act kind=chat`，给 bridge 的快捷入口 |

### 动作（M1 白名单）

`chat` `goto` `goto_player` `mine` `place` `use_block` `use_item` `attack` `equip`
`drop` `pickup` `sleep` `craft` `container_click` `container_close` `gui_click` `gui_key`
`gui_type` `baritone` `wait` `screenshot`

`baritone` 只允许 `goto/mine/build/stop/cancel` 子命令，不允许任意命令或聊天。
`chat` 禁止 `/` 开头。`screenshot` 只返回本地路径，不上传。
`container_click` 的 `button` 0=左键、1=右键；`clickType:"pickup"` + `button:1` + `times:N`
表示连续 N 次右键单件放置（每次 1 个），不是“拾取 N 个”；精确插入应使用
“左键取整栈 → 右键放 N 次 → 左键放回余量”的序列。

动作对象：

```json
{
  "schemaVersion": "gtm.v1",
  "id": "act_01H...",
  "kind": "container_click",
  "args": { "slot": 36, "clickType": "quick_move", "times": 1 },
  "expect": "把 32 个粗铜移入输入槽",
  "timeoutMs": 30000
}
```

`/act` 返回：

```json
{ "ok": true, "job": { "id": "act_01H...", "status": "accepted" } }
```

拒绝时 `ok:false`、`error.code` 为 `not_connected` `no_container` `stale_container`
`missing_item` `out_of_reach` `invalid_args` `writer_token` `timeout` `unsupported`。

### Job 生命周期

`accepted → running → done | failed | cancelled | unknown`

- 同一 `id` 重复提交**不得**重放物理动作；返回已有 job。Body 必须把 job 表持久化到本地，
  进程重启后仍能按 id 对账；不能只存在内存里。
- `unknown` 表示请求可能已发出但结果未知；先 `/state` 对账，再决定是否新 job。
- `done` 必须带 `evidence.before/after/checks`；**每个 check 必须有 `name`/`ok`/`source`**。
  `source` 为 `body|pack|server`。Body 的 job `done` 只代表“身体动作结束”，不代表任务验收；
  Brain 层还要用 `validateAcceptance` 加至少一条 `source:pack|server` 的 check，世界动作
  （`mine/place/use_block/use_item/attack/equip/drop/pickup/sleep/craft/container_click/
  container_close/baritone`）才允许推进任务。Body 不能自己伪造 pack 证据。
- `cancelled` 只保证不再开始新步骤，不保证撤销已发生步骤。
- `/cancel` 之后允许 `/pause` `/resume` 语义由 Brain 的 Safety 层负责；Body 只负责停 job。
- `craft` 的 args 是 `{recipeId, count}`；Body 负责工作台/配方合成，GT 机器合成走
  `gt_craft` + 容器点击，不混在 `craft` 里。

## 2. State

```json
{
  "schemaVersion": "gtm.v1",
  "fingerprint": "sha256:...",
  "body": {
    "username": "DaFeiYu", "connected": true, "op": false, "permissionLevel": 0,
    "dimension": "minecraft:overworld", "position": {"x":0,"y":64,"z":0},
    "yaw": 0, "pitch": 0, "health": 20, "food": 20, "saturation": 5,
    "oxygen": 300, "gameMode": "survival", "onGround": true
  },
  "world": {"timeOfDay": 6000, "weather": "clear"},
  "inventory": {
    "selectedSlot": 0,
    "slots": [
      {"slot": 0, "empty": false, "item": {"id": "minecraft:iron_pickaxe", "count": 1, "nbtHash": null}},
      {"slot": 1, "empty": true, "item": null}
    ]
  },
  "container": null,
  "nearby": {"blocks": [], "entities": []},
  "machines": [],
  "events": []
}
```

`container` 非空时：

```json
{
  "id": "minecraft:generic_9x3@-120,64,300",
  "session": "menu-42",
  "type": "minecraft:chest",
  "title": "Chest",
  "slots": [
    {"slot": 0, "empty": false, "item": {"id":"gtceu:raw_copper","count":32,"nbtHash":null}}
  ],
  "playerSlots": [36,37,38,39,40,41,42,43,44]
}
```

槽位编号必须与 `AbstractContainerMenu.slots` 一致；`container_click` 只接受这些编号。
`session` 是当前 `AbstractContainerMenu.containerId`/会话号；玩家重开 GUI 后旧 session
必须被拒绝（`stale_container`），不能拿旧槽位静默点击。`machines` 只在 Pack 不可用时为空；
正常情况下机器事实来自 Pack，Body 的 `machines` 只能作为提示，不能作为验收证据。

## 3. Pack HTTP（只读）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/health` | 服务端/模组/fingerprint |
| GET | `/pack` | MC/Forge/GT Modern/模组列表/生成时间 |
| GET | `/registry/items?q=&limit=` | 物品注册表 |
| GET | `/registry/fluids` | 流体注册表（独立命名空间） |
| GET | `/registry/tags` | item tags / ore dictionary 等价物 |
| GET | `/recipes?type=&output=&input=&limit=` | 配方查询 |
| GET | `/recipe/{id}` | 单条配方 |
| GET | `/machines?dimension=&radius=&x=&y=&z=` | 机器 BlockEntity 状态 |
| GET | `/machine?dimension=&x=&y=&z=` | 单台机器 |
| GET | `/server` | 服务端权威 TPS/MSPT/在线人数 |
| GET | `/players?name=` | 服务端权威玩家状态（非 OP/生存证明 + 背包） |
| GET | `/block?dimension=&x=&y=&z=` | 服务端权威方块状态（mine/place 验收） |
| GET | `/blocks?dimension=&radius=&x=&y=&z=` | 服务端权威方块列表 |
| GET | `/world?dimension=` | 服务端权威时间/天气（sleep 验收） |
| GET | `/quests` `/quest/{id}` | 任务书（按整合包实际 provider） |
| GET | `/coverage` | 每个 provider 的覆盖与原因 |

Pack **没有** POST；任何写请求返回 405。

### 3.1 机器状态（validateMachine）

```json
{
  "schemaVersion": "gtm.v1",
  "fingerprint": "sha256:...",
  "id": "gtceu:lv_macerator",
  "dimension": "minecraft:overworld",
  "position": {"x": 1, "y": 64, "z": 2},
  "tier": "LV",
  "euStored": 128,
  "euCapacity": 1024,
  "progress": 40,
  "maxProgress": 200,
  "recipeId": "gtceu:macerator/raw_copper",
  "inputs": [{"slot": 0, "empty": false, "item": {"id": "gtceu:raw_copper", "count": 1, "nbtHash": null}}],
  "outputs": [{"slot": 1, "empty": true, "item": null}],
  "fluidInputs": [],
  "fluidOutputs": [],
  "maintenance": {"ok": true, "problems": []},
  "structure": {"formed": true, "errors": []},
  "source": "gtceu"
}
```

`machine` 只由 Pack 提供；Body 的 `state.machines` 只作提示，不能作为验收证据。
机器区块未加载时 Pack 返回 `machine_unloaded`，不能用空值凑“完成”。

**槽位命名空间（硬约定）**：`machine.inputs[].slot` / `machine.outputs[].slot` 是
`AbstractContainerMenu.slots` 的菜单下标，和 `container_click.args.slot` 同一套；Brain 直接拿它点击。
如果 mod 内部还有 NBT handler 下标，放在可选的 `handlerSlot`，不能混用。真实 GTCEu 的
handler 下标和 GUI 下标可能不同；Pack 必须做映射，不能把 handler 下标直接当菜单槽位返回。

### 3.2 服务端权威状态

`GET /server`：

```json
{"schemaVersion":"gtm.v1","fingerprint":"sha256:...","tps":[20.0,19.9,19.8],"mspt":[12.1,13.0,14.2],"onlinePlayers":2,"maxPlayers":8,"source":"server"}
```

`GET /players?name=DaFeiYu`：

```json
{"schemaVersion":"gtm.v1","fingerprint":"sha256:...","name":"DaFeiYu","op":false,"permissionLevel":0,"gameMode":"survival","position":{"x":0,"y":64,"z":0},"inventory":{"selectedSlot":0,"slots":[{"slot":0,"empty":true,"item":null}]}}
```

M1/M2 的“非 OP/生存/TPS/背包增量”验收以这里为准，不以 Body 自报为准。

`GET /block?...`：

```json
{"schemaVersion":"gtm.v1","fingerprint":"sha256:...","dimension":"minecraft:overworld","position":{"x":1,"y":64,"z":2},"id":"gtceu:raw_copper_block","state":{"facing":"north"},"source":"server"}
```

`GET /world?dimension=`：

```json
{"schemaVersion":"gtm.v1","fingerprint":"sha256:...","dimension":"minecraft:overworld","timeOfDay":6000,"weather":"clear","source":"server"}
```

mine/place/sleep 的验收优先用这些服务端值；Body 的 `nearby.blocks`/`world` 只作提示。


## 4. 配方

```json
{
  "schemaVersion": "gtm.v1",
  "id": "gtceu:macerator/copper_ore",
  "type": "gtceu:macerator",
  "machine": "gtceu:lv_macerator",
  "tier": "LV",
  "euPerTick": 2,
  "durationTicks": 200,
  "steamPerTick": 0,
  "amperage": 1,
  "parallel": 1,
  "circuit": 0,
  "overclock": false,
  "chanceBoost": 0,
  "maxChancedOutputs": 0,
  "inputs": [{"item": "gtceu:raw_copper", "count": 1, "chance": 1.0, "catalyst": false}],
  "outputs": [{"item": "gtceu:crushed_copper_ore", "count": 2, "chance": 1.0}],
  "fluidInputs": [],
  "fluidOutputs": [],
  "raw": { "chanceScale": 10000, "special": null },
  "source": "gtceu:recipe_manager",
  "fingerprint": "sha256:..."
}
```

规则：

- `chance` 归一化到 0–1；`raw.chanceScale` 保留原始编码；没有验证过 scale 就只给 raw。
- 催化剂/不消耗输入必须 `catalyst:true`，不能算进材料成本。
- 蒸汽机器可以 `euPerTick:0` + `steamPerTick>0`；两者不能同时为 0。
- `circuit`/`overclock`/`chanceBoost`/`maxChancedOutputs` 是 GT 选型/超频/概率提升的提示字段；
  没有从实际版本核实就只给原始值，不推算期望产量。
- 物品身份是 `id` + `nbtHash`；`count` 不参与身份。流体独立命名空间。
- 配方必须来自进程内注册后的最终列表；不从 Wiki/日志重建。

## 5. 任务

```json
{
  "schemaVersion": "gtm.v1",
  "id": "quest:...",
  "provider": "ftbquests",
  "scope": "player",
  "providerStatus": "ok",
  "title": "...",
  "prerequisites": ["quest:..."],
  "tasks": [{"kind": "item", "item": "gtceu:...", "count": 1}],
  "rewards": [],
  "status": "locked|available|active|completed"
}
```

M1 只要求“读任务 + 按任务做事”，不要求自动改任务状态；任务完成必须由真实动作触发。

## 6. Fingerprint 与覆盖

- `packFingerprint` = MC 版本 + Forge 版本 + GT Modern 版本 + 模组列表 + 关键 config + 任务文件哈希。
- 每个 provider 有 `contentHash`；消费者发现 fingerprint 不一致必须拒绝使用，不做“差不多”回退。
- `coverage` 必须分开 `declaredCoverage` 与 `referenceCoverage`；每个 skip 带原因码：
  `unsupported_class` `dynamic_at_runtime` `requires_player` `requires_world_tick`
  `tag_unresolved` `nbt_unrepresentable` `research_gated` `multiblock_structure_unmodeled`
  `recipe_map_unmodeled` `mod_opaque` `client_only` `catalyst_unmodeled`。

## 7. 安全

- Body 动作必须是真实玩家能做的：正常背包、正常 reach、正常工具、正常耗材。
- 禁止：`/give` `/setblock` `/fill` `/tp` `/gamemode`、创造飞行、直接写 `BlockEntity`、加速 tick。
- 所有动作进审计日志（谁、什么、参数、前后证据）；token 不落仓库。
- Pack 只读，不暴露任何动作；Body 与 Pack 的端口都不对公网开放。
