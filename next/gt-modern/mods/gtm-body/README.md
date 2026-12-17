# gtm-body · GT Modern 1.20.1 客户端控制 mod 规格

> 状态：**规格，未编译、未运行**。本文件只描述工程结构与实现路径，不代表任何代码已存在或已通过测试。
> 契约以 [`../../contract/CONTRACT.md`](../../contract/CONTRACT.md) 与
> [`../../contract/v1/types.mjs`](../../contract/v1/types.mjs) 为准；本文与之冲突时以契约为准。
> 事实来源与检索日期见文末「参考」。所有外部代码引用按下列记号书写：
> `gt@7.5.3:<相对路径>:<行>` = `GregTechCEu/GregTech-Modern` tag `v7.5.3-1.20.1` 下
> `src/main/java/com/gregtechceu/gtceu/` 的相对路径；`bar@1.20.1:<路径>:<行>` = `cabaletta/baritone`
> 分支 `1.20.1` 下 `src/api/java/` 的相对路径。

---

## 0. 范围

Body 是**真实玩家的客户端 mod**：它只能用玩家在客户端能做的事（移动、挖掘、放置、点 GUI 槽位、
聊天）去改变世界，是整条链路里唯一的写入者。它不读 GT 的服务端机器状态，也不得伪造验收证据。

M1 负责：

- 登录/在线状态、背包、位置、打开容器、附近方块/实体、世界时间（提示用）。
- 动作：`chat` `goto` `goto_player` `mine` `place` `use_block` `use_item` `attack` `equip`
  `drop` `pickup` `sleep` `craft` `container_click` `container_close` `gui_click` `gui_key`
  `gui_type` `baritone` `wait` `screenshot`。
- loopback HTTP + SSE + `x-writer-token` 单写入者 + job 幂等/持久化/未知结果对账 + 审计日志。

不在 M1：多方块 UI 的领域语义（只按真实控件点）、自动改任务状态、GT 机器内部读写
（机器事实归 `gtm-pack`）、任何作弊面（见 §12）。

---

## 1. 拓扑与端口

按契约 §0.1：

| 主机 | 组件 | 监听 |
|---|---|---|
| 客户端主机 | Body + Brain | Body `127.0.0.1:38780` |
| 服务端主机 | Pack | `127.0.0.1:38781` |
| 隧道 | 客户端 → 服务端 | `ssh -N -L 38781:127.0.0.1:38781 user@server` |

Body **只绑 loopback**：`HttpServer.create(new InetSocketAddress(InetAddress.getLoopbackAddress(), 38780), 0)`。
启动时断言 `getAddress().isLoopbackAddress()`，否则拒绝启动并写审计。不做 UPnP、不监听 `0.0.0.0`。

---

## 2. 最小工程结构

### 2.1 版本钉死

| 项 | 值 | 依据 |
|---|---|---|
| Minecraft | `1.20.1` | 目标整合包 |
| Forge | `1.20.1-47.4.29` | Forge maven `1.20.1-47.4.29` 为 1.20.1 分支当前最高构建（检索 2026-12-17） |
| ForgeGradle | `6.0.54`（`[6.0,6.2)` 亦可） | ForgeGradle maven metadata 最新 6.x（检索 2026-12-17）；Forge 1.20.1 文档只写 `fg-6.x` |
| Java | 17（toolchain） | Forge 1.20.1 文档要求 JDK 17 |
| Mappings | `official` / `1.20.1` | 1.20.1 MDK 默认；Parchment 可选，不强制 |
| Baritone | `1.10.5`（1.20.1 分支），Forge modId 为 **`baritoe`** | `baritone/gradle.properties`（1.20.1）`mod_version=1.10.5`；`forge/src/main/resources/META-INF/mods.toml` 中 `modId="baritoe"` |

> Baritone 的 Forge modId 是 `baritoe`（上游 `mods.toml` 原文如此，**不是本文笔误**）。
> 证据：https://github.com/cabaletta/baritone/blob/1.20.1/forge/src/main/resources/META-INF/mods.toml
> 第 16 行 `modId="baritoe"`（1.19.4 分支同样）；`forge/build.gradle` 未改写 modId。
> 运行时检测仍以真实 jar 为准：`ModList.get().isLoaded("baritoe")` 为假时，回退扫描
> `ModList.get().getMods()` 中 `displayName == "Baritone"` 的条目，并记录实际 modId 到 `/health`。
> 若某些发行版把 modId 改成 `baritone`，检测层两字符串都试，但**日志必须写出最终命中的名字**。

### 2.2 目录

```text
mods/gtm-body/
├── settings.gradle
├── build.gradle
├── gradle.properties
├── gradlew / gradlew.bat / gradle/wrapper/*
├── libs/                      # compileOnly 的 Baritone API jar（不入库，见 §2.5）
└── src/main/
    ├── java/dev/gtm/body/
    │   ├── GtmBodyMod.java            # @Mod 入口
    │   ├── BodyConfig.java            # 端口/token 路径/容量上限
    │   ├── http/HttpApi.java          # 路由 + 状态码
    │   ├── http/SseHub.java           # 事件环 + Last-Event-ID 重放
    │   ├── http/Json.java             # 手写最小 JSON（避免额外依赖）
    │   ├── job/JobTable.java          # 内存索引 + JSONL 持久化
    │   ├── job/JobRecord.java
    │   ├── job/JobRunner.java         # 客户端 tick 驱动的状态机
    │   ├── act/ActionRouter.java      # kind -> handler 分发
    │   ├── act/ChatAction.java
    │   ├── act/MoveActions.java       # goto / goto_player / pickup / sleep
    │   ├── act/WorldActions.java      # mine / place / use_block / use_item / attack
    │   ├── act/InventoryActions.java  # equip / drop / craft
    │   ├── act/ContainerActions.java  # container_click / container_close
    │   ├── act/GuiActions.java        # gui_click / gui_key / gui_type
    │   ├── act/BaritoneBridge.java    # 反射隔离层，未装 Baritone 时不加载 baritone.api
    │   ├── state/StateCollector.java
    │   ├── state/SlotMapper.java
    │   ├── state/ItemCodec.java
    │   ├── state/EventRing.java
    │   ├── client/ClientPump.java     # Minecraft.getInstance().execute(...) 的唯一入口
    │   └── audit/AuditLog.java
    └── resources/
        ├── META-INF/mods.toml
        └── pack.mcmeta
```

### 2.3 `settings.gradle`

```groovy
pluginManagement {
    repositories {
        gradlePluginPortal()
        maven { name = 'MinecraftForge'; url = 'https://maven.minecraftforge.net/' }
    }
}
plugins { id 'org.gradle.toolchains.foojay-resolver-convention' version '0.8.0' }
rootProject.name = 'gtm-body'
```

### 2.4 `build.gradle`

```groovy
plugins {
    id 'eclipse'
    id 'idea'
    id 'net.minecraftforge.gradle' version '[6.0,6.2)'
}

version = mod_version
group = mod_group_id
base { archivesName = mod_id }

java { toolchain { languageVersion = JavaLanguageVersion.of(17) } }

minecraft {
    mappings channel: 'official', version: '1.20.1'
    copyIdeResources = true
    runs {
        client {
            workingDirectory project.file('run')
            property 'forge.logging.markers', 'REGISTRIES'
            property 'forge.logging.console.level', 'debug'
            mods { "${mod_id}" { source sourceSets.main } }
        }
    }
}

repositories {
    mavenLocal()
    maven { url = 'https://maven.minecraftforge.net/' }
}

dependencies {
    minecraft "net.minecraftforge:forge:1.20.1-47.4.29"
    // Baritone API 仅编译期可见；运行时缺失不得崩溃（见 §2.5、§11）
    compileOnly files('libs/baritone-api-1.10.5.jar')
}

tasks.named('processResources', ProcessResources).configure {
    var replaceProperties = [mod_id: mod_id, mod_version: mod_version,
                             minecraft_version: minecraft_version, mod_license: mod_license]
    inputs.properties replaceProperties
    filesMatching(['META-INF/mods.toml']) {
        expand replaceProperties
    }
}

jar {
    manifest { attributes('Implementation-Version': project.version) }
}
```

`gradle.properties`：

```properties
org.gradle.jvmargs=-Xmx3G
org.gradle.daemon=false
mod_id=gtm_body
mod_group_id=dev.gtm.body
mod_version=0.1.0
mod_license=All Rights Reserved
minecraft_version=1.20.1
```

> 不要开 mixins：M1 的 Body 不需要注入任何原版类；用 Forge 事件 + 公开 API 足够，
> 少一层 ASM 风险。若后续确实要拦截 `AbstractContainerScreen`，再加 `mixins.gtm_body.json`
> 并在 `mods.toml` 登记，属于 M2 之后的独立改动。

### 2.5 Baritone 依赖处理（两种可行做法，二选一）

- **A. 本地 jar（推荐）**：从 1.10.5 的 Forge 发行 jar 中取出 `baritone/api/**` 打成
  `libs/baritone-api-1.10.5.jar`，`compileOnly` 引用；不入仓库、不随 mod 分发。
- **B. 反射**：完全不编译期依赖，全部走 `Class.forName("baritone.api.BaritoneAPI")`。
  工作量大、易错，仅当 A 不可行时用。

两条路都要求：**`baritone.api` 只在独立类 `BaritoneBridge` 中被引用**，且该类只在
`ModList.get().isLoaded("baritoe")` 为真时才被首次加载（懒加载/反射调用），
否则 JVM 会在无 Baritone 时抛 `NoClassDefFoundError`。

---

## 3. `mods.toml`

Forge 1.20.1 必填字段：`modLoader`、`loaderVersion`、`license`；每个 `[[mods]]` 至少 `modId`
（`version` 缺省 `"1"`、`displayName` 缺省为 modId）。`${file.jarVersion}` 取 jar manifest 的
`Implementation-Version`（开发环境显示 `0.0NONE`）。
依据：https://docs.minecraftforge.net/en/1.20.1/gettingstarted/modfiles/

> 本文的 `build.gradle` 用 `processResources` 的 `expand` 注入版本，Groovy 模板会把
> `${file.jarVersion}` 当自己的变量吃掉。**二选一**：要么 `version="${mod_version}"` + `expand`（本文采用），
> 要么 `version="${file.jarVersion}"` 且**删掉** `expand` 块。不要两者同时用。

```toml
modLoader="javafml"
loaderVersion="[47,)"
license="All Rights Reserved"

[[mods]]
modId="gtm_body"
version="${mod_version}"
displayName="GTM Body"
description='''
GT Modern 1.20.1 client-side control surface (loopback HTTP/SSE).
'''

[[dependencies.gtm_body]]
    modId="forge"
    mandatory=true
    versionRange="[47,)"
    ordering="NONE"
    side="BOTH"

[[dependencies.gtm_body]]
    modId="minecraft"
    mandatory=true
    versionRange="[1.20.1,1.20.2)"
    ordering="NONE"
    side="CLIENT"

# 可选软依赖；缺失时 Body 必须仍能加载，只是 baritone 动作返回 unsupported
[[dependencies.gtm_body]]
    modId="baritoe"
    mandatory=false
    versionRange="[1.10,)"
    ordering="AFTER"
    side="CLIENT"
```

`pack.mcmeta`（1.20.1 资源包格式 15）：

```json
{ "pack": { "description": "gtm-body resources", "pack_format": 15 } }
```

入口类：

```java
@Mod("gtm_body")
public final class GtmBodyMod {
    public GtmBodyMod() {
        // 只注册配置与事件监听；不要在这里 new HTTP server
    }
}
```

客户端判定用 `FMLEnvironment.dist == Dist.CLIENT`（不要依赖已废弃的 `@Mod(dist=...)`）。

---

## 4. 线程模型与生命周期

原则：**HTTP 线程永不触碰游戏对象**。

```text
HTTP 线程 ──submit(JobRunner.step)──▶ 队列（无锁）
                                        │
Forge ClientTickEvent(Phase.END) ───────┴─▶ 在 client thread 逐个执行 1 个 step
```

- 所有读游戏状态的代码在 client thread 执行；HTTP 线程只拼接不可变快照。
- 单 job 单线程执行；队列宽度 = 1（单写入者），其余请求排队或按 `busy` 拒绝。
- 生命周期：
  1. `@Mod` 构造：读配置、读/生成 writer token、打开审计文件。
  2. `FMLClientSetupEvent`（或首个 `ClientTickEvent`）：启动 HTTP（若端口被占用 → 记审计并禁用，
     不影响游戏）。
  3. `ClientTickEvent(END)`：驱动 `ClientPump`。
  4. `ScreenEvent.Closing` / 每 tick 比对 `player.containerMenu`：产生 container 事件。
  5. JVM shutdown hook / `ClientStoppingEvent`（若版本有）：停止 HTTP、flush 审计与 job 表。
- 断线：`connected=false`，所有动作立即 `failed{code:"not_connected"}`，但 HTTP 与 job 表保留。

---

## 5. HTTP 面（Body）

统一响应头 `Content-Type: application/json; charset=utf-8`；所有 body 带 `schemaVersion: "gtm.v1"`。

| 方法 | 路径 | 契约 | 说明 |
|---|---|---|---|
| GET | `/health` | §1 | `{ok, connected, username, mc, forgeVersion, bodyVersion, baritone:{loaded,version}, fingerprint}` |
| GET | `/state` | §2 | 见 §10 |
| GET | `/events` | §1 | SSE，见 §6 |
| POST | `/act` | §1 | 校验 → 建 job → 入队；返回 `{ok, job:{id,status}}` |
| GET | `/job/{id}` | §1 | job 全量（含 evidence）；未知 id → 404 `{ok:false,error:{code:"invalid_args"}}` |
| POST | `/cancel` | §1 | `{id}` → 置取消标志；已发生步骤不回滚 |
| POST | `/chat` | §1 | 等价 `act kind=chat`，使用请求里的 `id` 或生成 `act_<ULID>` |

### 5.1 鉴权

- 写端点（`/act` `/cancel` `/chat`）必须带 `x-writer-token`，与进程内 token 做定长常量时间比较；
  缺失或不符 → HTTP 401 `{ok:false,error:{code:"writer_token"}}`，写审计。
- token 来源：`<gamedir>/config/gtm-body/writer.token`（首次启动生成 32 字节 hex，权限收紧）。
  **不写进仓库、不写进日志、不回显**；`/health` 只返回 `tokenConfigured: true`。
- 读端点（`/health` `/state` `/events` `/job`）也要求 token，理由：Body 的 `/state` 含玩家坐标与背包。
  契约只强制写端点带 token；这里更严，属于实现选择，不违背契约。
- SSE 也不能例外：Brain 必须用 `fetch` + `headers:{'x-writer-token': ...}` 流式读取，
  **不要**用浏览器 `EventSource`（无法带 header）；也不接受 `?token=` 查询串（会进访问日志）。

### 5.2 状态码约定

| HTTP | error.code | 触发 |
|---|---|---|
| 400 | `invalid_args` | 契约校验失败、id 冲突但 args 不同 |
| 400 | `unsupported` | 未实现的 kind/子命令 |
| 401 | `writer_token` | token 缺失/不符 |
| 409 | `no_container` | 需要打开容器但没有 |
| 409 | `stale_container` | `session` 与当前菜单不符（契约 §2 使用该码） |
| 409 | `missing_item` | 背包/槽位没有所需物品 |
| 409 | `out_of_reach` | 目标超出玩家 reach |
| 409 | `not_connected` | 未进入世界 |
| 504 | `timeout` | job 超时 |

> `stale_container` 已出现在契约 §2，但 §1 的拒绝码列表尚未列出。Body 按 §2 实现，
> 并在回报中标注该差异（不改契约）。

`/act` 的 accepted 语义：**只表示入队**；真正的物理动作在后续 tick 发生。返回体只有
`{ok, job:{id,status}}`，不返回证据。

### 5.3 请求体校验顺序

1. `schemaVersion == "gtm.v1"`；
2. `id` 长度 1..80；
3. `kind ∈ ACTION_KINDS`；
4. `args` 按 `types.mjs` `validateAction` 的 case 校验（**逐条照抄，不自己加宽**）；
5. 幂等查询（§7.2）；
6. 环境前置（连接/容器 session/物品）；
7. 入队。

---

## 6. SSE（`GET /events`）

帧格式（`data:` 为单行 JSON）：

```text
id: 42
event: container_open
data: {"schemaVersion":"gtm.v1","id":"evt_42","seq":42,"type":"container_open","at":1734500000000,"data":{"session":"menu-42-3","type":"minecraft:chest"}}

```

- `type ∈ {hello, chat, death, hurt, container_open, container_close, job}`（契约 §1）。
- `seq` 从 1 单调递增，`id` 用 `evt_<seq>`；`Last-Event-ID` 解析后重放环内 `seq > last` 的事件。
- 环容量默认 512 条，超出丢最旧；重放不了时先发 `hello` 带 `gap:true` 与当前 `seq`。
- 心跳：无事件时每 15s 发 `: ping`，避免代理超时。
- 连接时先发 `hello`（含 `fingerprint`、`bodyVersion`、`connected`）。
- 每个 job 状态变化都发一条 `job` 事件，`data` 为 `{id,status,kind}`（不带 args，避免泄漏物品细节）。

实现：`HttpExchange` 手动 `sendResponseHeaders(200, 0)` 后逐帧 `getResponseBody().write(...)+flush()`；
每个 SSE 连接一个线程（上限 8，超出 503）。

---

## 7. Job 生命周期、幂等与对账

### 7.1 状态机

`accepted → running → done | failed | cancelled | unknown`

- `accepted`：已入队；`createdAt`。
- `running`：第一个 step 开始；写 `startedAt`。
- `done`：所有 step 完成且 `evidence.checks` 非空；每条 check 必须是 `{name, ok, source}`，
  `source` 只能取 `"body"`（Body 看不到 Pack，伪造 `pack/server` 一律按内部错误拒绝）。
  `done` 前必须已经落盘 `after` 快照。世界动作的 `pack/server` 证据由 Brain 的
  `validateAcceptance` 生成，不在 Body 的 `done` 里。
- `failed`：带 `error.{code,message}`。
- `cancelled`：收到 cancel 后不再开始新 step。
- `unknown`：请求可能已发出但观测结果丢失（断线、客户端被杀、异常）。**不自动重试**。

### 7.2 幂等

- key = `id`。已存在同 id：
  - `argsHash` 相同 → 直接返回既有 job（HTTP 200，`job.status` 原样）；**绝不重放**。
  - `argsHash` 不同 → 400 `invalid_args`（不覆盖旧 job）。
- `argsHash = sha256(canonicalJson({kind,args}))`（键排序、无空白）。
- 进程重启后从 `jobs.jsonl` 重建表，按最后一条记录的状态为准。

### 7.3 持久化

```text
<gamedir>/config/gtm-body/jobs.jsonl   # 每行一个完整 JobRecord（追加，最后一条胜）
<gamedir>/config/gtm-body/audit.jsonl  # 审计，见 §12.2
```

- 写：`FileChannel.write` + `force(true)`；写失败 → job 直接 `failed{code:"timeout"}` 并禁用写入，
  不允许“无证据 done”。
- `JobRecord` 字段：`id, kind, argsHash, args, status, createdAt, startedAt, updatedAt,
  attempts(step 计数), checkpoint{...}, evidence{before,after,checks}, error`。
- 保留策略：保留最近 10,000 条或 30 天（可配），删除前先归档。

### 7.4 `unknown` 对账

进入 `unknown` 的条件（写 `sent` 标记之后、拿到 `observed` 之前中止）：

1. 已调用会发包的 API（`handleInventoryMouseClick`、`useItemOn`、`useItem`、`attack`、
   `startDestroyBlock`、`sendChat`、Baritone 进程调用、`handlePlaceRecipe`）；
2. 尚未记录 `observed`。

恢复流程（Brain 发起，Body 只提供事实）：

1. Body 启动时把所有 `sent && !observed` 的 job 标 `unknown`；
2. Brain 调 `GET /state` 与 Pack 的 `/players`（契约 §3.2）对账；
3. 由 Brain 决定“补一个新 job”或“标记失败”；Body 不自行重发。

---

## 8. 动作实现表

约束：所有方法都在 client thread 调用；每个动作拆成 `plan → before → step* → after → checks`。
`before/after` 是**身体侧**快照（§10 的子集），check 的 `source` 一律 `"body"`；
世界动作的 pack/server 证据由 Brain 的 `validateAcceptance` 补（契约 §1 Job 生命周期）。

| kind | 契约 args | 实现（已验证 API） | 拒绝码 | 备注 |
|---|---|---|---|---|
| `chat` | `text` | `Minecraft.getInstance().player.connection.sendChat(text)` | `invalid_args`(以 `/` 开头) `not_connected` | `ClientPacketListener#sendChat(String)`，见 mappings.dev；**禁止** `sendCommand` |
| `goto` | `position, range?` | Baritone：`getCustomGoalProcess().setGoalAndPath(new GoalNear(pos, range))` | `unsupported`(无 baritone) `not_connected` | 轮询 `getPathingBehavior().isPathing()`；到达 = 距离 ≤ range 且 `!isPathing()` |
| `goto_player` | `player_name` | 在 `level.players()` 找同名 → 同上 goal | `invalid_args`(找不到) | 找不到玩家 → `invalid_args`，不用 `missing_item` |
| `mine` | `position` | `gameMode.startDestroyBlock(pos, dir)` → 每 tick `continueDestroyBlock(pos, dir)` → `stopDestroyBlock()` | `out_of_reach` `unsupported`(不可破坏) | 需先 `equip` 正确工具；方块未变且无掉落 → `failed{code:"timeout"}` |
| `place` | `position, item` | 选中该物品 → `gameMode.useItemOn(player, InteractionHand.MAIN_HAND, hit)` | `missing_item` `out_of_reach` | hit 由目标位置 + 相邻面构造；放置后校验方块变化 |
| `use_block` | `position, item?` | 同 `place` 但不要求结果方块变化（按钮/门/工作台） | `out_of_reach` | `useItemOn` |
| `use_item` | `item?, hand?` | `gameMode.useItem(player, hand)` | `missing_item` | 按住类物品（食物/弓）需要额外 tick，标 `unsupported` 直到验证 |
| `attack` | `entity|entity_name|entity_id, times?` | 解析实体 → `gameMode.attack(player, entity)`，按 `attackStrengthScale` 限速 | `invalid_args` `out_of_reach` | 1.20.1 冷却用 `player.getAttackStrengthScale(0.5f)`（待核对） |
| `equip` | `item` | 优先 hotbar：`player.getInventory().selected = i`；非 hotbar：容器内 `SWAP` 点击 | `missing_item` | 记录切换前后 selectedSlot |
| `drop` | `item, count?` | `gameMode.handleInventoryMouseClick(player.inventoryMenu.containerId, slot, button, ClickType.THROW, player)` | `missing_item` | button=0 单个 / 1 整叠；`times` 循环 |
| `pickup` | `radius?` | 找最近 `ItemEntity` → Baritone `GoalNear` 走过去 → 等 `ItemEntity.isRemoved()` | `unsupported` | 1.20.1 拾取是碰撞自动，不能“点击拾取” |
| `sleep` | `position?` | 找床方块 → `useItemOn` → 等 `player.isSleeping()` | `invalid_args`(无床) `timeout` | 夜晚判定交给 Brain；Body 只执行 |
| `craft` | `recipeId, count` | 见 §9 | `missing_item` `no_container`(需工作台却未开) `invalid_args` | 只做工作台/配方书合成，不做 GT 机器 |
| `container_click` | `slot, session, clickType?, button?, hotbarIndex?, times?` | `gameMode.handleInventoryMouseClick(menu.containerId, slot, button, ClickType, player)` | `no_container` `stale_container` `invalid_args` | `ClickType` 映射见 §8.1 |
| `container_close` | `session?` | `player.closeContainer()`（待核对方法名） | `no_container` | 关闭后必须等到 `player.containerMenu` 变回 `inventoryMenu` |
| `gui_click` | `widgetId|label` | 遍历 `screen.children()`，命中 `AbstractWidget` 后 `screen.mouseClicked(cx, cy, 0)` | `unsupported` `invalid_args` | 不对 `AbstractContainerScreen` 的槽位做“猜坐标”点击 |
| `gui_key` | `key` | `InputConstants.getKey("key.keyboard." + key)` → `screen.keyPressed(code, scan, mods)` | `invalid_args` | 文本输入用 `gui_type` |
| `gui_type` | `text` | 逐字符 `screen.charTyped(c, 0)` | `invalid_args` | 仅当 `screen` 有可编辑控件时 |
| `baritone` | `command, position?, block?, blueprint?` | 见 §11 | `unsupported` | 只允许 `goto/mine/build/stop/cancel` |
| `wait` | `ms` | tick 计数延时（不 `Thread.sleep`） | — | 受 `timeoutMs` 上限约束 |
| `screenshot` | `label?` | `Screenshot.grab(...)`（待核对重载） | `unsupported` | 只返回本地路径，不上传 |

### 8.1 `clickType` 映射（契约字符串 → 原版枚举）

| 契约 | `net.minecraft.world.inventory.ClickType` | button 语义 |
|---|---|---|
| `pickup` | `PICKUP` | 0 左键 / 1 右键 |
| `quick_move` | `QUICK_MOVE` | 0 |
| `swap` | `SWAP` | `hotbarIndex`（0..8）；缺省用 `button` |
| `throw` | `THROW` | 0 单个 / 1 整叠 |
| `quick_craft` | `QUICK_CRAFT` | 0..10 的拖拽阶段，M1 只支持单次 `0` |
| `pickup_all` | `PICKUP_ALL` | 0 |

**不实现** `CLONE`（创造模式专用，属于禁止面）。

已验证：
- `MultiPlayerGameMode#handleInventoryMouseClick(int containerId, int slotId, int mouseButton, ClickType, Player)`
  —— `mappings.dev/1.20.1/net/minecraft/client/multiplayer/MultiPlayerGameMode.html`
- `AbstractContainerMenu` 公开字段 `slots` / `containerId`，方法 `clicked(int,int,ClickType,Player)`、`getCarried()`
  —— `mappings.dev/1.20.1/net/minecraft/world/inventory/AbstractContainerMenu.html`
- `AbstractContainerScreen#slotClicked(Slot,int,int,ClickType)` 是 **protected**，所以 Body 不直接调它，
  统一走 `handleInventoryMouseClick`（等价于真实点击的网络路径）。

---

## 9. 容器 session、槽位与 `craft`

### 9.1 session

- `session = "menu-" + menu.containerId + "-" + openSeq`，`openSeq` 每次 `container_open` 自增。
  长度 ≤ 64，满足契约 `isStr(session,1,64)`。
- 为什么带 `openSeq`：原版 `containerId` 只在 0..100 循环复用，重开 GUI 后可能撞号；
  带序号可保证“旧 session 一定被拒”。
- `container_click`：先比对 `args.session` 与当前 session，不符 → 409 `stale_container`；
  再校验 `slot ∈ [0, menu.slots.size())`；再检查 `menu.getSlot(slot)` 是否存在。
- `container_close`：只接受当前 session 或缺省；关闭后等 `containerMenu == inventoryMenu`。

### 9.2 槽位编号

`/state.container.slots[].slot` 与 `container_click.args.slot` 都是 **`AbstractContainerMenu.slots` 的下标**，
不是 `Slot.index`。两者在多数容器里相同，但 `Slot.index` 是物品栏索引，不能混用。

`/state.inventory.slots[].slot` 是**玩家 `inventoryMenu` 的槽位下标**（`player.inventoryMenu.slots`），
映射关系（1.20.1 `InventoryMenu`）：

| `Inventory` 下标 | `inventoryMenu` 槽位 |
|---|---|
| 0–8（hotbar） | 36–44 |
| 9–35（主背包） | 9–35 |
| 36–39（盔甲） | 5–8 |
| 40（副手） | 45 |

`playerSlots` 直接输出 `[36..44]`（契约示例）。

### 9.3 `craft`（仅工作台/配方书）

契约：`craft.args = {recipeId, count}`；GT 机器合成走 Brain 的 `gt_craft` + 容器点击，不在这里。

实现路径（按可靠性排序）：

1. 解析 `recipeId` → `Minecraft.getInstance().level.getRecipeManager().byKey(ResourceLocation)`
   （1.20.1 `RecipeManager#byKey(ResourceLocation)` 公开，已验证）。
2. 前置：`player.containerMenu` 必须是 `CraftingMenu`（工作台）或 `InventoryMenu`（2×2）。
   若是别的容器 → `no_container`。具体菜单类名 1.20.1 为 `net.minecraft.world.inventory.CraftingMenu`
   （待核对：需在真实 jar 上确认，见 §14）。
3. 逐次合成：`gameMode.handlePlaceRecipe(menu.containerId, recipe, false)` → 等 1 tick →
   `handleInventoryMouseClick(menu.containerId, 0, 0, ClickType.QUICK_MOVE, player)`（结果槽 0）
   → 等背包增量。
4. 循环 `count / recipe.getResultItem(registryAccess).getCount()` 次；余数用最后一次不足量处理。
5. 停止条件：背包没有材料（`missing_item`）、配方被服务端拒绝（无增量 → `invalid_args`）、超时。

证据：`before/after` 背包计数 + 每次点击的 `containerId/slot/clickType`；`checks[].source="body"`。
**不**调用 `handlePlaceRecipe` 之外的服务端自动合成接口；`handleCreativeModeItemAdd/Drop` 禁止。

> 已知限制：配方书路径依赖服务端认可配方（玩家需已解锁或配方为无解锁要求）。GT 的
> 工作台配方（`gtceu:crafting_shaped_strict` 等）是否出现在客户端配方书，**未核实**。

---

## 10. 状态采集（`GET /state`）

字段与契约 §2 一一对应。采集代码全部在 client thread。

| 契约字段 | 数据源（1.20.1） |
|---|---|
| `fingerprint` | `sha256`：mc 版本 + Forge 版本 + modlist(`modid@version` 排序) + Body 版本 + Baritone 版本 |
| `body.username` | `player.getGameProfile().getName()` |
| `body.connected` | `Minecraft.getInstance().getConnection() != null && player != null` |
| `body.op` / `permissionLevel` | 客户端只能估算：`player.hasPermissions(n)` 取最大 n（0..4），`op = hasPermissions(2)`；**权威值以 Pack `/players` 为准**（契约 §3.2） |
| `body.dimension` | `level.dimension().location().toString()` |
| `body.position` | `player.position()`（double，输出保留 3 位） |
| `body.yaw/pitch` | `player.getYRot()` / `player.getXRot()` |
| `body.health/food/saturation/oxygen` | `player.getHealth()` / `getFoodData().getFoodLevel()` / `getSaturationLevel()` / `getAirSupply()` |
| `body.gameMode` | `player.gameMode()` → `survival|creative|adventure|spectator`（小写）。**待核对**：`Player#gameMode()` 在 1.20.1 的可用性；退路是 `isCreative()/isSpectator()/isSurvival()` 组合，但会失真 |
| `body.onGround` | `player.onGround()` |
| `world.timeOfDay/weather` | `level.getDayTime()`；`isThundering()?"thunder":isRaining()?"rain":"clear"`（**仅提示**） |
| `inventory.selectedSlot` | `player.getInventory().selected` |
| `inventory.slots[]` | `player.inventoryMenu.slots`（§9.2 映射）；M1 输出该菜单 0..45 全部槽位，crafting/armor 槽为空也照实输出 |
| `inventory.slots[].item` | `ItemCodec.of(ItemStack)`：`id`、`count`、`nbtHash`（`nbtHash = sha256(nbt.toString())` 或 `null`） |
| `container` | 若 `player.containerMenu != player.inventoryMenu`：`id = type + "@" + blockPos`（无 BlockPos 时用 `session`）、`type`、`title`、`slots[]`、`playerSlots`、`session` |
| `container.title` | `menu.getSlot(0)` 不行；用 `player.containerMenu` 对应 `Screen` 的 `getTitle().getString()`；无 Screen 时用 `type` 的最后一段 |
| `nearby.blocks` | 以玩家为中心 `radius<=16`，逐 `BlockPos` 调 `level.getBlockState`，跳过空气；**每请求上限 256 条**，只作提示 |
| `nearby.entities` | `level.getEntities(player, player.getBoundingBox().inflate(16))`，输出 `id/type/name/distance`；上限 64 |
| `machines` | **`[]`**。理由：客户端 TE 不可信，机器事实归 Pack；契约允许 Body 的 machines 只作提示，M1 不实现提示 |
| `events` | 最近 N 条事件摘要（`id/type/seq`），不重复 SSE 全量 |

`ItemCodec` 的 `nbtHash` 规则必须与 Pack 一致（同一 Stack 在两侧 hash 相同），否则 Brain 无法比对。
建议：`nbtHash = null` 当 `!stack.hasTag()`，否则 `sha256(stack.getTag().toString())` 前 16 hex。
**该规则需要与 `gtm-pack` 对齐并在契约之外单独约定**（契约只要求字符串或 null）。

---

## 11. Baritone 接入

已验证 API（`bar@1.20.1`）：

- `baritone.api.BaritoneAPI#getProvider()` → `IBaritoneProvider`
  （`BaritoneAPI.java` 静态初始化用 `Class.forName("baritone.BaritoneProvider")`，因此缺 Baritone 时**引用该类即抛异常**，必须隔离）。
- `IBaritoneProvider#getPrimaryBaritone()` / `getBaritoneForPlayer(LocalPlayer)`（`IBaritoneProvider.java:45,62`）。
  单人/单客户端用 `getPrimaryBaritone()` 即可；多账号同机时用 `getBaritoneForPlayer(player)`。
- `IBaritone#getCustomGoalProcess()`(`:83`)、`#getMineProcess()`(`:59`)、`#getBuilderProcess()`(`:65`)、
  `#getPathingBehavior()`(`:41`)、`#getPlayerContext()`(`:122`)。
- `ICustomGoalProcess#setGoal(Goal)`(`:29`)、`#setGoalAndPath(Goal)`(`:51`)。
- 目标：`new GoalBlock(BlockPos)`（`GoalBlock.java:47`）、`new GoalNear(BlockPos,int)`（`GoalNear.java:34`）。
- `IMineProcess#mineByName(int, String...)`(`:39`)、`#mine(int, BlockOptionalMetaLookup)`(`:49`)、`#cancel()`(`:113`)。
- `new BlockOptionalMeta(String selector)`（`BlockOptionalMeta.java:89`），selector 用注册名，如 `gtceu:copper_ore`。
- `IBuilderProcess#build(String name, File schematic, Vec3i origin)`(`:52`) → 返回是否成功加载文件。
- `IPathingBehavior#isPathing()`(`:79`)、`#cancelEverything()`(`:98`)。

契约子命令映射：

| 子命令 | 实现 |
|---|---|
| `goto` | `setGoalAndPath(new GoalNear(pos, 1))`；完成 = `!isPathing()` 且水平距离 ≤ 2 |
| `mine` | `block` 给了 → `mineByName(1, block)`；只给 `position` → 读该位置方块注册名再 `mineByName(1, id)`（**位置只用于取方块类型，不保证挖的就是那一个**，标 待核对） |
| `build` | `blueprint` → `<gamedir>/schematics/<blueprint>.schem`（依次尝试 `.schem`/`.schematic`/`.litematic`）→ `build(blueprint, file, 玩家当前 BlockPos)`；文件不存在 → `unsupported` |
| `stop` | `getPathingBehavior().cancelEverything()` |
| `cancel` | `getMineProcess().cancel()` + `cancelEverything()` |

- 完成判定：`baritone` 动作不是一次调用就 done；`goto/mine/build` 要在 job 里轮询
  `isPathing()`/进程状态，最长 `timeoutMs`。
- 绝不能把 `baritone` 当成“任意命令执行器”：不调用 Baritone 的命令系统、不发送聊天命令。

---

## 12. 禁止面与审计

### 12.1 硬性禁止（代码级断言 + 审计）

| 禁止项 | 具体 API/行为 | 处理 |
|---|---|---|
| 作弊命令 | `ClientPacketListener#sendCommand`、`sendUnsignedCommand`、任何 `/give` `/tp` `/gamemode` `/setblock` `/fill` | 不调用；`chat` 拒绝以 `/` 开头；字符串扫描二次拦截 |
| 创造模式取物 | `handleCreativeModeItemAdd`、`handleCreativeModeItemDrop`、`ClickType.CLONE` | 不实现；若 `player.gameMode()!=survival` → 所有世界动作 `failed{code:"unsupported"}` |
| 直接写世界 | `level.setBlock`、`setBlockAndUpdate`、`BlockEntity` 任意 setter、`ServerLevel` 类 | 不引用服务端类；客户端只发包 |
| 瞬移/加速 | 直接改 `player.setPos`、`player.setDeltaMovement` 用于位移、`tickRate` 修改 | 移动只走 Baritone/按键 |
| 伪造证据 | 手写 `checks[].source="pack"` | Body 的 check `source` 只能是 `"body"`；常量表之外的值直接抛错 |
| 越权读取 | 读服务器文件、读 Pack 端口、改 config 绕过 | 不实现 |

代码层用一张 `ForbiddenApiGuard` 白名单表：动作 handler 只能调用表内方法（编译期靠 review、
运行期靠 `assert` 与审计）。

### 12.2 审计

`<gamedir>/config/gtm-body/audit.jsonl`，每行：

```json
{"at":1734500000000,"jobId":"act_01H...","kind":"container_click","args":{"slot":36,"clickType":"quick_move","times":1},
 "session":"menu-42-3","result":"ok","durationMs":35,"before":{"selectedSlot":0,"containerHash":"sha256:..."},
 "checks":[{"name":"slot_changed","ok":true,"source":"body"}]}
```

- 记录：谁（固定 `body`）、什么（kind+args）、token 是否通过、前后摘要、耗时、结果。
- 不记录 token 明文；`args` 中的文本（chat）保留原文但截断 256。
- 每行 `force(true)`；10 MB 轮转，保留 5 份。

---

## 13. M1 最小端点与最小动作集

M1 必须跑通（其余可 `unsupported`）：

```text
GET  /health
GET  /state
GET  /events            (hello/chat/container_open/container_close/job)
POST /act               chat goto mine place use_block container_click container_close wait craft
GET  /job/{id}
POST /cancel
POST /chat
```

M1 验收脚本要能证明：非 OP 生存登录 → 走 50 格 → 正确工具挖 1 块并捡起 → 放 1 块 →
合成 1 个原版物品 → 开关箱子存取 → 吃/睡。所有 `done` 只有 `source:"body"` 的 check，
世界动作的 pack/server 证据由 Brain 调 Pack `/block` `/world` `/players` 生成。

---

## 14. 未核实清单（必须先在真实 1.20.1 jar 上确认）

1. **`container_close` 的客户端方法**：`LocalPlayer#closeContainer()` 的确切名字/可见性未在源码核实；
   若不存在，改用发送 `ServerboundContainerClosePacket(containerId)`（1.20.1 包名待核对）。
2. **`CraftingMenu` / `RecipeBookMenu` 类型**：契约 `craft` 需要判断“当前菜单是否支持配方书放置”；
   1.20.1 的具体接口名（`RecipeBookMenu`? `AbstractRecipeBookMenu`?）未核实。
   建议实现时用 `menu instanceof CraftingMenu || menu == player.inventoryMenu` 的保守判定。
3. **`handlePlaceRecipe` 的服务端接受条件**：是否需要玩家已解锁配方、GT 工作台配方是否可见，未核实。
4. **`Screenshot.grab` 重载**：1.20.1 参数（`File`, `RenderTarget`, `Consumer<Component>`）未核实。
5. **`gui_key`/`gui_type` 的调用链**：`Screen#keyPressed/charTyped` 对容器 Screen 的副作用
   （是否会触发原版快捷键）未核实；M1 建议只在非容器 Screen 启用。
6. **`player.getAttackStrengthScale(float)`**：1.20.1 方法名未核实；若不确定，用固定 20 tick 间隔攻击。
7. **Baritone 编译依赖来源**：jitpack 坐标未核实；优先用本地提取的 API jar。
8. **`nearby.blocks` 的性能**：16 半径逐方块读取在客户端是否有明显开销，未实测。
9. **`/state` 的 `container.title`**：无 Screen 时拿不到本地化标题，只能退回 type 末段。
10. **`nbtHash` 与 Pack 的一致性**：契约未定义算法，需两 mod 共同约定（见 §10）。
11. **`stale_container` 未列入契约 §1 拒绝码**：按 §2 实现，待契约统一。
12. **HTTP 状态码**：契约只定义 `ok/error.code`，未定义 HTTP 码；本文的 4xx/5xx 映射为提案。
13. **`Player#gameMode()`**：1.20.1 客户端可用性未核实（见 §10），需在真实 jar 上确认后决定退路。
14. **`InventoryMenu` 槽位映射**（hotbar 36–44 / armor 5–8 / offhand 45）：按 1.20.1 原版布局书写，
    未在本仓库用真实 jar 验证；首次联调时用 `/state` 对照 F3+I 截图确认。

---

## 参考（检索日期 2026-12-17）

- Forge 1.20.1 入门与 Java 17 / FG6：https://docs.minecraftforge.net/en/1.20.1/gettingstarted/
- Forge 1.20.1 `mods.toml` 字段：https://docs.minecraftforge.net/en/1.20.1/gettingstarted/modfiles/
- Forge maven（1.20.1-47.4.29）：https://maven.minecraftforge.net/net/minecraftforge/forge/maven-metadata.xml
- ForgeGradle maven（6.0.54）：https://maven.minecraftforge.net/net/minecraftforge/gradle/ForgeGradle/maven-metadata.xml
- 1.20.1 映射：`MultiPlayerGameMode` https://mappings.dev/1.20.1/net/minecraft/client/multiplayer/MultiPlayerGameMode.html
- 1.20.1 映射：`ClientPacketListener`（`sendChat`/`sendCommand`） https://mappings.dev/1.20.1/net/minecraft/client/multiplayer/ClientPacketListener.html
- 1.20.1 映射：`AbstractContainerMenu` https://mappings.dev/1.20.1/net/minecraft/world/inventory/AbstractContainerMenu.html
- 1.20.1 映射：`AbstractContainerScreen` https://mappings.dev/1.20.1/net/minecraft/client/gui/screens/inventory/AbstractContainerScreen.html
- 1.20.1 映射：`RecipeManager`（`byKey`） https://mappings.dev/1.20.1/net/minecraft/world/item/crafting/RecipeManager.html
- Forge `TickEvent`（1.20.1 分支）：https://github.com/MinecraftForge/MinecraftForge/blob/1.20.1/src/main/java/net/minecraftforge/event/TickEvent.java
- Baritone 1.20.1：https://github.com/cabaletta/baritone/tree/1.20.1
- 本地契约：`../../contract/CONTRACT.md`、`../../contract/v1/types.mjs`
