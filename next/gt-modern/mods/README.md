# mods/ · GT Modern 1.20.1 的两个 Forge mod 规格

> 状态：**规格，未编译、未运行**。本目录只交付“下一个工程师能直接开 Gradle 工程”的说明，
> 不含 Java 源码，也不代表任何代码已通过编译或已在真实 GT Modern 环境跑过。
> 契约以 [`../contract/CONTRACT.md`](../contract/CONTRACT.md) 与
> [`../contract/v1/types.mjs`](../contract/v1/types.mjs) 为准；本文与子规格冲突时以契约为准。

| 文件 | 内容 |
|---|---|
| [`gtm-body/README.md`](gtm-body/README.md) | 客户端控制 mod：真实玩家动作、状态采集、HTTP/SSE、job 幂等、审计、禁止面 |
| [`gtm-pack/README.md`](gtm-pack/README.md) | 服务端只读 mod：注册表/配方/机器/任务/服务端权威状态、fingerprint、coverage |

两份子规格各自带「未核实清单」；本文件只做汇总与交叉约定。

---

## 1. 角色与拓扑（契约 §0 / §0.1）

| 组件 | 主机 | 监听 | 权限 |
|---|---|---|---|
| `gtm-body` | 客户端主机（真实 GT Modern 客户端） | `127.0.0.1:38780` | **唯一写入者**，动作/聊天必须带 `x-writer-token` |
| `gtm-pack` | 服务端主机（GT Modern 测试服） | `127.0.0.1:38781` | **只读**，无 POST |
| Brain | 客户端主机 | 无 | 只经 HTTP 调 Body/Pack |

隧道（契约 §0.1）：

```bash
ssh -N -L 38781:127.0.0.1:38781 user@server
```

- Brain 连 `127.0.0.1:38781`；**不直连服务端公网地址**，38780/38781 都不对外开放。
- 没有隧道时只能拿 Pack 的启动快照，`machines`/实时进度不可用，M2 不算通过。

---

## 2. 版本钉死（两边必须一致）

| 项 | 值 | 说明 |
|---|---|---|
| Minecraft | `1.20.1` | |
| Forge | `1.20.1-47.4.29` | Forge maven 1.20.1 分支当前最高（检索 2026-12-17） |
| ForgeGradle | `[6.0,6.2)`（实测 `6.0.54`） | 1.20.1 文档只写 `fg-6.x` |
| Java | 17 | toolchain |
| Mappings | `official` / `1.20.1` | Parchment 可选 |
| GTCEu Modern | **`7.5.3`** | 1.20.1 分支当前是 `8.0.0-SNAPSHOT`，已移动包，见下 |
| Baritone（仅客户端） | `1.10.5`，Forge modId 为 **`baritoe`** | 上游 `forge/src/main/resources/META-INF/mods.toml:16` 原文 `modId="baritoe"`（1.20.1 与 1.19.4 分支一致，非笔误）；运行时检测见 `gtm-body/README.md` §2.5 |
| FTB Quests（若整合包使用） | `2001.4.x`，modId `ftbquests` | 没有则 `quests: unavailable` |

**为什么 Pack 必须钉 7.5.3**：`RecipeLogic` 在 7.5.3 位于
`com.gregtechceu.gtceu.api.machine.trait.RecipeLogic`，在 1.20.1 分支（8.0.0-SNAPSHOT）已移到
`...api.machine.trait.recipe.RecipeLogic`。本规格的行号引用均来自 tag `v7.5.3-1.20.1`；
升级到 8.0.0 时需重新核对（`gtm-pack/README.md` §12）。

---

## 3. 共同实现约束

1. **loopback only**：两个 mod 启动时断言绑定地址是 loopback；否则拒绝启动。
2. **无依赖 HTTP**：用 JDK `com.sun.net.httpserver.HttpServer`，不引第三方框架，
   避免与整合包里的 Netty/Jackson 版本冲突。
3. **线程边界**：HTTP 线程只解析/序列化；客户端动作在 client thread，世界读取在 server thread
   （`CompletableFuture.supplyAsync(..., server)`，5s 超时）。
4. **`schemaVersion:"gtm.v1"`**：所有响应带；缺省即拒绝（契约头部）。
5. **fingerprint**：Body 的 `/health.fingerprint` 是“身体指纹”（mc+forge+modlist+Body+Baritone），
   Pack 的 `fingerprint` 是“包指纹”（契约 §6）；两者**不是同一个值**，Brain 分别校验。
6. **不伪造证据**：Body 的 check `source` 只能是 `"body"`；世界动作的 `pack`/`server` 证据由
   Brain 的 `validateAcceptance` 生成（契约 §1 Job 生命周期）。
7. **token 不落仓库**：放 `<gamedir>/config/gtm-body/writer.token`；日志/响应里不回显。
8. **不打包 GTCEu/FTB Quests**：只 `compileOnly`，运行期由整合包提供。

---

## 4. M1 最小端点矩阵

| 路径 | 组件 | 契约 | M1 |
|---|---|---|---|
| `GET /health` | Body | §1 | 必须 |
| `GET /state` | Body | §2 | 必须（`container.session`、`world` 提示） |
| `GET /events` | Body | §1 | 必须（`hello/chat/death/hurt/container_open/container_close/job`，`seq`+`Last-Event-ID`） |
| `POST /act` | Body | §1 | 必须 |
| `GET /job/{id}` | Body | §1 | 必须（持久化，重启可对账） |
| `POST /cancel` | Body | §1 | 必须 |
| `POST /chat` | Body | §1 | 必须 |
| `GET /health` `/pack` | Pack | §3 | 必须 |
| `GET /registry/items` `/registry/fluids` `/registry/tags` | Pack | §3 | 必须 |
| `GET /recipes` `/recipe/{id}` | Pack | §3 | 必须（仅 `GTRecipe`，见 §5） |
| `GET /machine` | Pack | §3.1 | 必须（`validateMachine` 形状） |
| `GET /machines` | Pack | §3 | 后置（范围扫描有上限） |
| `GET /server` | Pack | §3.2 | 必须（TPS/MSPT 验收） |
| `GET /players?name=` | Pack | §3.2 | 必须（非 OP/生存/背包验收） |
| `GET /block` `/blocks` `/world` | Pack | §3.2 | `/block` `/world` 必须；`/blocks` 后置 |
| `GET /quests` `/quest/{id}` | Pack | §3 / §5 | 可 `unavailable`，但必须返回 `providerStatus` |
| `GET /coverage` | Pack | §3 / §6 | 必须 |

Body 的 M1 动作集：`chat goto mine place use_block container_click container_close wait craft`；
其余动作允许 `unsupported`，但必须在 `/act` 返回里明确，不得静默无响应。

---

## 5. 两个 mod 的交叉约定（契约之外，必须两边一致）

1. **槽位编号（统一为菜单槽位）**：
   - `container_click.args.slot` 与 `/state.container.slots[].slot` 都是 `AbstractContainerMenu.slots` 的下标。
   - **Pack `/machine.inputs[].slot` / `outputs[].slot` 也一律是 `AbstractContainerMenu` 菜单槽位**，
     Brain 可以原样传给 `container_click`；GT 的 NBT handler 下标只放在可选字段 `handlerSlot`。
     二选一已定案为“菜单槽位优先”，不再引入 `menuSlot` 字段（避免两套语义并存）。
   - 服务端能否推出菜单槽位**未核实**：推不出时 Pack 不输出该条目并记 `mod_opaque`，
     Brain 退回用 Body `/state.container.slots`（真实菜单槽位），**不得**把 `handlerSlot` 当 `slot` 用。
   - `/players.inventory.slots[].slot` 与 Body `inventory.slots[].slot` 都按
     `inventoryMenu.slots` 编号（hotbar = 36..44）。
   - 细节：`gtm-pack/README.md` §6.2、§12 第 3 条。
2. **`nbtHash`**：契约只要求字符串或 null，未定义算法。两边必须用同一规则，建议
   `null`（无 tag）或 `sha256(tag.toString())` 的前 16 hex。**这是待共同确认项**。
3. **机器事实**：只有 Pack 提供；Body 的 `state.machines` 只作提示，M1 固定返回 `[]`。
4. **世界动作验收**：Body `done` 只代表“身体动作结束”；Brain 必须再取
   Pack `/block` `/world` `/players` 至少一条 `source:"pack|server"` 的 check 才能推进任务。
5. **未加载区块**：Pack 统一用 409 `machine_unloaded`，不能返回空对象。
6. **错误码**：Body 沿用契约 §1 的拒绝码（另有 §2 的 `stale_container`）；Pack 的错误码是本目录
   自定的（契约未定义 Pack 错误码），见 `gtm-pack/README.md` §3。

---

## 6. 未核实清单（汇总；细节见各子文件）

**共享**

1. `gtceu` 的 Forge modId 是否为 `gtceu`（推断自 `GTCEu.id(...)`，未读 `mods.toml` 原文）。
2. GTCEu 7.5.3 与整合包实际版本的 `versionRange` 写法（version string 是否带 `-1.20.1` 后缀）。
3. 契约 §1 拒绝码未列 `stale_container`（§2 已用）；本目录按 §2 实现，待契约统一。
4. HTTP 状态码映射（契约只定义 `ok/error.code`，未定义 HTTP 码）；本目录的 4xx/5xx 是提案。
5. `nbtHash` 算法未在契约定义，两个 mod 必须自行约定。

**Body 专属**（详见 `gtm-body/README.md` §14）

- `container_close` 的客户端调用（`LocalPlayer#closeContainer()` 待核对）；
- `craft` 依赖的 `CraftingMenu`/配方书类型与 `handlePlaceRecipe` 的服务端接受条件；
- `Screenshot.grab` 重载、`gui_key/gui_type` 副作用、`getAttackStrengthScale`；
- Baritone 的编译期依赖来源（本地 jar 优先，jitpack 坐标未核实）。

**Pack 专属**（详见 `gtm-pack/README.md` §12）

- 配方代理（electric furnace ← smelting）无公开枚举 API，已按 `recipe_map_unmodeled` 处理；
- `MachineDefinition#getRecipeTypes()` 字段名/返回类型、机器 handler 槽位与 GUI 槽位顺序；
- `steamPerTick`/`circuit`/`chanceBoost` 的权威来源（全部输出 0 + `raw.special` 标记）；
- 维护问题位掩码 → 可读名称；多方块结构错误细节；
- FTB Teams 只读取玩家队伍的 API（决定 `quests.status` 能否给出）。

---

## 7. 验收边界（不要越界声明）

- 本目录**没有**编译产物、**没有**运行日志。任何“已适配/已通过”的说法都必须等 M0 的真实环境
  （见 [`../ROADMAP.md`](../ROADMAP.md)）与 M1 的回读证据。
- M1 的“通过”必须有服务端权威证据：Pack `/players`（非 OP、survival）、`/server`（TPS ≥ 19.5）、
  `/block`（mine/place 前后差分）、`/world`（sleep）。Body 自报不作为验收依据。

---

## 8. 参考（检索日期 2026-12-17）

- Forge 1.20.1 入门：https://docs.minecraftforge.net/en/1.20.1/gettingstarted/
- Forge 1.20.1 `mods.toml`：https://docs.minecraftforge.net/en/1.20.1/gettingstarted/modfiles/
- Forge maven：https://maven.minecraftforge.net/net/minecraftforge/forge/maven-metadata.xml
- ForgeGradle maven：https://maven.minecraftforge.net/net/minecraftforge/gradle/ForgeGradle/maven-metadata.xml
- GTCEu Modern：https://github.com/GregTechCEu/GregTech-Modern （7.5.3 tag：`v7.5.3-1.20.1`）
- Baritone 1.20.1：https://github.com/cabaletta/baritone/tree/1.20.1
- FTB Quests 1.20.1：https://github.com/FTBTeam/FTB-Quests/tree/1.20.1/main
- 1.20.1 映射查询：https://mappings.dev/1.20.1/
