# gtm-pack · GT Modern 1.20.1 服务端只读 mod 规格

> 状态：**规格，未编译、未运行**。本文件描述工程结构与读取路径，不代表代码已存在或已通过测试。
> 契约以 [`../../contract/CONTRACT.md`](../../contract/CONTRACT.md) 与
> [`../../contract/v1/types.mjs`](../../contract/v1/types.mjs) 为准。
> 外部代码引用记号：`gt@7.5.3:<相对路径>:<行>` = `GregTechCEu/GregTech-Modern` tag `v7.5.3-1.20.1`
> 下 `src/main/java/com/gregtechceu/gtceu/` 的相对路径；`ftb@1.20.1:<相对路径>:<行>` =
> `FTBTeam/FTB-Quests` 分支 `1.20.1/main` 下 `common/src/main/java/` 的相对路径。

---

## 0. 范围与铁律

Pack 是**服务端只读** mod：只回答“世界/注册表/配方/机器/任务现在是什么”，不提供任何动作。

铁律：

1. **没有 POST/PUT/DELETE/PATCH**：除 `GET`/`HEAD` 外一律 405。不注册任何能改状态的端点。
2. **只读 GT/原版对象**：不调用 `setBlock`、不写 `BlockEntity`、不调用 `GTRecipe` 的 setter、
   不改任务状态、不 `setChanged()`。
3. **只在 server thread 读世界**：所有世界读取 `CompletableFuture.supplyAsync(sup, server)` 回主线程，
   超时 5s 返回 504，绝不从 HTTP 线程直接摸 `Level`。
4. **只绑 loopback**：`127.0.0.1:38781`；通过 `ssh -L` 给客户端主机用（契约 §0.1）。
5. **机器事实只由 Pack 提供**，且区块未加载必须报 `machine_unloaded`，不能返回空值冒充“完成”。

---

## 1. 拓扑

| 主机 | 组件 | 监听 |
|---|---|---|
| 服务端主机 | Pack | `127.0.0.1:38781` |
| 客户端主机 | Brain → `127.0.0.1:38781`（经 SSH 隧道） | `ssh -N -L 38781:127.0.0.1:38781 user@server` |

Brain 不得直连服务端公网地址；端口不对公网开放。

---

## 2. 工程结构

### 2.1 版本钉死

| 项 | 值 | 依据 |
|---|---|---|
| Minecraft | `1.20.1` | 目标环境 |
| Forge | `1.20.1-47.4.29` | Forge maven 1.20.1 分支当前最高（检索 2026-12-17） |
| ForgeGradle | `[6.0,6.2)`（实测取 `6.0.54`） | ForgeGradle maven metadata（检索 2026-12-17） |
| Java | 17 | Forge 1.20.1 要求 |
| GTCEu Modern | **`7.5.3`**（`gtceu-1.20.1-7.5.3`）；`1.20.1` 分支当前为 `8.0.0-SNAPSHOT` | GitHub Releases：`v7.5.3-1.20.1`；分支 `gradle.properties` `mod_version = 8.0.0` |
| FTB Quests（若整合包使用） | `2001.4.x`（1.20.1），modId `ftbquests` | `ftb@1.20.1:../../gradle.properties` `mod_id=ftbquests`、`mod_version=2001.4.22`、`forge_version=47.2.19` |

**必须钉 7.5.3**，因为 8.0.0-SNAPSHOT 已发生包移动：
`RecipeLogic` 在 7.5.3 位于 `api/machine/trait/RecipeLogic.java`，在 1.20.1 分支（8.0.0）移到
`api/machine/trait/recipe/RecipeLogic.java`。编译期依赖写死版本，运行期再用 `ModList` 校验版本一致。

### 2.2 目录

```text
mods/gtm-pack/
├── settings.gradle
├── build.gradle
├── gradle.properties
└── src/main/
    ├── java/dev/gtm/pack/
    │   ├── GtmPackMod.java            # @Mod 入口 + 生命周期
    │   ├── PackConfig.java            # 端口、半径上限、快照 TTL
    │   ├── http/HttpApi.java          # 只读路由 + 405
    │   ├── http/Json.java
    │   ├── snapshot/PackSnapshot.java # 版本信息 + 注册表 + 配方索引 + fingerprint
    │   ├── snapshot/RegistryReader.java
    │   ├── snapshot/RecipeReader.java
    │   ├── snapshot/MachineReader.java
    │   ├── snapshot/QuestReader.java
    │   ├── snapshot/Coverage.java
    │   └── server/TickSampler.java    # /server 的 TPS/MSPT
    └── resources/META-INF/mods.toml
```

`build.gradle` 与 `gtm-body` 同构，只改依赖与运行配置：

```groovy
minecraft {
    mappings channel: 'official', version: '1.20.1'
    runs {
        server { workingDirectory project.file('run-server') }
    }
}
dependencies {
    minecraft "net.minecraftforge:forge:1.20.1-47.4.29"
    // GTCEu 编译期依赖：用官方发布 jar（deobf）或 maven 坐标；二选一并写进 README-lock
    compileOnly files('libs/gtceu-1.20.1-7.5.3.jar')
    compileOnly files('libs/ftbquests-forge-1.20.1-2001.4.22.jar') // 可选，缺失时应编译为“无 quest 实现”分支
}
```

> 运行期：GTCEu 与 FTB Quests 由整合包提供，本 mod **不打包也不重定位**它们；
> 用 `ModList.get().getModContainerById("gtceu")` / `"ftbquests"` 判定是否存在再启用对应 provider。

`mods.toml` 要点：

```toml
modLoader="javafml"
loaderVersion="[47,)"
license="All Rights Reserved"

[[mods]]
modId="gtm_pack"
version="${mod_version}"
displayName="GTM Pack"

[[dependencies.gtm_pack]]
    modId="forge"
    mandatory=true
    versionRange="[47,)"
    ordering="NONE"
    side="SERVER"

[[dependencies.gtm_pack]]
    modId="minecraft"
    mandatory=true
    versionRange="[1.20.1,1.20.2)"
    ordering="NONE"
    side="SERVER"

[[dependencies.gtm_pack]]
    modId="gtceu"
    mandatory=true
    versionRange="[7.5.3,8.0.0)"
    ordering="AFTER"
    side="BOTH"

[[dependencies.gtm_pack]]
    modId="ftbquests"
    mandatory=false
    versionRange="[2001,)"
    ordering="AFTER"
    side="SERVER"
```

> `gtceu` 的 modId 以整合包实际为准（GTCEu Modern 使用 `gtceu`，见 `GTCEu.id(...)` 用法）；
> 若整合包改名或使用 fork，`mods.toml` 必须在 M0 现场核对。见 §12。
>
> 版本注入与 `gtm-body` 一致：`version="${mod_version}"` 配合 `processResources.expand`；
> 若改用 `${file.jarVersion}`，必须删掉 `expand`（Groovy 模板会吞掉该占位符）。

### 2.3 启动时机

```java
@Mod("gtm_pack")
public final class GtmPackMod {
    public GtmPackMod() {
        MinecraftForge.EVENT_BUS.addListener(this::onServerStarted);
        MinecraftForge.EVENT_BUS.addListener(this::onServerStopping);
        MinecraftForge.EVENT_BUS.addListener(TickSampler::onTick); // ServerTickEvent
    }
    private void onServerStarted(ServerStartedEvent e) { /* 建快照 + 启动 HTTP */ }
    private void onServerStopping(ServerStoppingEvent e) { /* 停 HTTP + flush */ }
}
```

- **不能在** `FMLCommonSetupEvent` / `FMLDedicatedServerSetupEvent` 建快照：那时数据包与 `RecipeManager`
  还没就绪。`ServerStartedEvent` 是“注册完成 + 配方加载完成”之后的最早安全点。
- 快照**懒重建**：记录构建时的 `RecipeManager` 引用与 `ServerQuestFile.INSTANCE` 引用；
  每次请求前比较引用，变化（`/reload` 或数据包重载）→ 重建。这比依赖不确定的 reload 事件可靠。
- 停止：关闭 `HttpServer`（`stop(0)`），flush 快照缓存；不写世界。

---

## 3. HTTP 面（只读）

| 方法 | 路径 | 契约 | 输出要点 |
|---|---|---|---|
| GET | `/health` | §3 | `{ok, fingerprint, mc, forge, gtceu, tps, mspt, onlinePlayers, uptimeMs}` |
| GET | `/pack` | §3 | `{mc, forge, gtceu, mods:[{modId,version}], generatedAt, fingerprint}` |
| GET | `/registry/items?q=&limit=` | §3 | `{items:[{id}]}`；`limit` 默认 100，上限 1000 |
| GET | `/registry/fluids` | §3 | `{fluids:[{id}]}` |
| GET | `/registry/tags` | §3 | `{tags:[{tag, items:[id...]}]}`；每 tag 上限 256 物品 |
| GET | `/recipes?type=&output=&input=&limit=` | §3 | `{recipes:[recipe...]}`，见 §5 |
| GET | `/recipe/{id}` | §3 | 单条 recipe；不存在 → 404 `{ok:false,error:{code:"recipe_not_found"}}` |
| GET | `/machines?dimension=&radius=&x=&y=&z=` | §3 | `{machines:[machine...]}`，`radius` ≤ 8 区块，条数 ≤ 200 |
| GET | `/machine?dimension=&x=&y=&z=` | §3 | 单台 machine，见 §6 |
| GET | `/server` | §3.2 | `{tps:[1m,5m,15m], mspt:[...], onlinePlayers, maxPlayers, source:"server"}` |
| GET | `/players?name=` | §3.2 | 权威 `op/permissionLevel/gameMode/position`（+可选 `inventory`） |
| GET | `/block?dimension=&x=&y=&z=` | §3.2 | `{id, state, position, dimension, source:"server"}` |
| GET | `/blocks?dimension=&radius=&x=&y=&z=&limit=` | §3.2 | `{blocks:[block...]}`；`radius` ≤ 32，`limit` ≤ 4096 |
| GET | `/world?dimension=` | §3.2 | `{timeOfDay, weather, dimension, source:"server"}` |
| GET | `/quests?player=` `/quest/{id}?player=` | §5 | 静态任务 + （可选）玩家状态 |
| GET | `/coverage` | §6 | 每 provider 的覆盖、原因、内容哈希 |

非 `GET`/`HEAD` → HTTP 405，body `{ok:false,error:{code:"method_not_allowed"}}`，并记一条“有人尝试写”的日志。

所有响应 `schemaVersion:"gtm.v1"`，并带当前 `fingerprint`；`fingerprint` 不一致的消费者必须拒绝
（契约 §6）。Pack 自身在 `/health` 里也回报该值。

错误码（Pack 侧，契约未定义，作为实现约定）：

| HTTP | code | 场景 |
|---|---|---|
| 400 | `invalid_args` | 缺参数/坐标非法/`radius` 超限 |
| 404 | `recipe_not_found` / `machine_not_found` / `player_not_found` / `block_not_found` | 查询不到 |
| 409 | `machine_unloaded` | 目标区块未加载（契约 §3.1 明确要求） |
| 405 | `method_not_allowed` | 任何写方法 |
| 500 | `internal` | 读取异常（附 `detail` 但**不带堆栈到公网**，只本地日志） |
| 504 | `timeout` | 主线程调度超时 |

---

## 4. 注册表读取

| 数据 | API（1.20.1） | 备注 |
|---|---|---|
| 物品 | `ForgeRegistries.ITEMS.getKeys()` / `getValues()` | 输出注册名 `namespace:path` |
| 流体 | `ForgeRegistries.FLUIDS.getKeys()` | **独立命名空间**：名称含 `flowing`/`still` 的都列出，不合并（契约 §4“流体独立命名空间”） |
| item tags | `ForgeRegistries.ITEMS.tags()` → `getTagNames()` | `TagKey<Item>` → `registryName`；`getTag(key)` 取成员（具体返回类型见 §12 未核实） |
| 方块 | `ForgeRegistries.BLOCKS` | `/block` 解析用 |

- 所有列表按 id 排序后输出，保证同 fingerprint 下输出稳定（便于 Brain 做差分与哈希）。
- 不允许在响应里输出 `ItemStack` 的完整 NBT（体积/隐私）；只输出 `id`（注册名）。
- `q` 只做大小写不敏感子串匹配，不做正则（防 ReDoS）。

---

## 5. 配方读取（GTCEu 7.5.3）

### 5.1 入口与枚举

- `GTRecipeType implements RecipeType<GTRecipe>`（`gt@7.5.3:api/recipe/GTRecipeType.java:42`），
  且每个类型都注册进原版/Forge 的 `RECIPE_TYPE` 与 `RECIPE_SERIALIZER`
  （`GTRegistries.register` 对 `Registries.RECIPE_TYPE` 走 `ForgeRegistries.RECIPE_TYPES`
  `gt@7.5.3:api/registry/GTRegistries.java:81`；类型注册见 `GTRecipeTypes.register`
  `gt@7.5.3:common/data/GTRecipeTypes.java:667`）。
- 因此枚举 GT 类型**不依赖** `RecipeMap.ALL_RECIPE_MAPS`（那是 GT5U 的 API，GTCEu Modern 没有）：
  - 方式 A（推荐）：`ForgeRegistries.RECIPE_TYPES.getValues()` 过滤 `instanceof GTRecipeType`；
  - 方式 B：遍历 `GTRegistries.RECIPE_TYPES`（`GTRegistry implements Iterable<V>`
    `gt@7.5.3:api/registry/GTRegistry.java:22`，`values()` 在 `:132`；`RECIPE_TYPES` 字段在
    `GTRegistries.java:48`）。
- 配方本体：`MinecraftServer#getRecipeManager()` → `RecipeManager#getRecipeIds()`（`Stream<ResourceLocation>`）
  → `byKey(id)`（`Optional<? extends Recipe<?>>`）→ `instanceof GTRecipe`。
  这两个方法在 1.20.1 是公开 API（见 mappings.dev，§13）。GT 的序列化器在反序列化时写入
  `recipe.setId(id)`（`gt@7.5.3:api/recipe/GTRecipeSerializer.java:65-68`），所以 `GTRecipe.id` 可靠。
- **已知覆盖缺口**：GT 把部分原版配方转成 GT 代理配方（如 `FURNACE_RECIPES` 的 smelting 代理），
  这些代理只进入内部 `RecipeAdditionHandler`（`gt@7.5.3:api/recipe/lookup/RecipeAdditionHandler.java:15,26,39,50`）
  与 `RecipeDB`（`.../RecipeDB.java:30`），**没有公开的枚举接口**；`RecipeManager` 里也看不到。
  → 这些配方标 `recipe_map_unmodeled`，计入 `coverage.recipes.reasons`，不得凭 Wiki 补。

### 5.2 `GTRecipe` 字段映射（契约 §4）

`GTRecipe` 结构：`gt@7.5.3:api/recipe/GTRecipe.java:30`（class）、`:35`（`id`）、`:36`（`inputs`）、
`:52`（`duration`）、`:53`（`parallels`）、`:51`（`data`）。

| 契约字段 | 来源 |
|---|---|
| `id` | `recipe.id.toString()`；为 null 时用 `RecipeManager` 的 map key |
| `type` | `recipe.recipeType.registryName.toString()`（如 `gtceu:macerator`） |
| `machine` | 反查表（§5.3）；查不到 → `gtceu:unknown` 并把该条标 `machine_unresolved`（reason `recipe_map_unmodeled`） |
| `tier` | 机器反查结果的 `MachineDefinition.getTier()` → `GTValues.VN[tier]`（`gt@7.5.3:api/GTValues.java:147`） |
| `euPerTick` | 取 `tickInputs` 中 `EURecipeCapability.CAP` 的 `EnergyStack`：`voltage`。无 EU 输入 → `0` |
| `amperage` | 同上 `EnergyStack.amperage()` |
| `durationTicks` | `recipe.duration`（>0） |
| `steamPerTick` | 从 `fluidInputs` 里找 `gtceu:steam`；**单位（总计 vs 每 tick）未核实 → 输出 `0` 并在 `raw.special` 标 `steam_unverified`**，不推算 |
| `parallel` | `recipe.parallels` |
| `circuit` | GT 的“电路”是 `gtceu:programmed_circuit` 物品输入 + NBT 配置；NBT 键未核实 → 输出 `0`，`raw.special` 标 `circuit_unverified` |
| `overclock` | 超频是机器/能源仓行为，不在配方上 → 恒 `false`，`raw.special` 标 `overclock_not_on_recipe` |
| `chanceBoost` | 未核实来源 → `0` |
| `maxChancedOutputs` | `outputs` 中 `chance < maxChance` 的条目数 |
| `inputs[]` | `recipe.getInputContents(ItemRecipeCapability.CAP)`：每个 `Content.content` 若为 `ItemStack` → `{item:id,count,chance,catalyst}` |
| `outputs[]` | `recipe.getOutputContents(ItemRecipeCapability.CAP)`，`chance` 归一化 |
| `fluidInputs[]` | `FluidRecipeCapability.CAP` 的 contents → `{fluid, count, chance?}` |
| `fluidOutputs[]` | 同上（输出侧） |
| `raw.chanceScale` | 该条目 `Content.maxChance()`（默认 `ChanceLogic.getMaxChancedValue()` = **10000**，`gt@7.5.3:api/recipe/chance/logic/ChanceLogic.java:264`） |
| `raw.special` | 上面各“未核实”标记组成的字符串数组或 null |
| `source` | `"gtceu:recipe_manager"` |
| `fingerprint` | 当前 pack fingerprint |

- `Content` 是 `record Content(Object content, int chance, int maxChance)`
  （`gt@7.5.3:api/recipe/content/Content.java:21`）——**chance 是 int，scale 由 maxChance 给出**，
  不是全局 10000；归一化 `chance = chance / maxChance`，两者都保留原始 int 到 `raw`。
- 催化剂：`tickInputs` 里出现的同一物品（不消耗）→ `catalyst:true`；仅凭 `inputs` 无法区分，
  所以“找不到 tick 输入但有同名物品”时保守给 `catalyst:false` 并在 `raw.special` 标 `catalyst_unverified`。
- 契约要求 `inputs`/`outputs` 非空（`types.mjs` `validateRecipe`）；**没有物品输出的纯流体配方**
  不能硬塞假物品：这类条目在 `/recipes` 里返回 `outputs: []` 会被校验器拒，
  因此 `RecipeReader` 应把它们从 `/recipes` 列表中排除并计入 coverage（reason `mod_opaque`），
  **不要伪造占位物品**。

### 5.3 类型 → 机器反查（必须显式声明为启发式）

GTCEu 的 `GTRecipeType` 本身**不记录**“由哪台机器执行”；映射来自 `MachineDefinition`：

1. 遍历 `GTRegistries.MACHINES`（`Iterable`，`GTRegistry.java:22`）；
2. 每台 `def.getId()`（`MachineDefinition.java:50-51` `@Getter private final ResourceLocation id`）、
   `def.getTier()`、`def.getRecipeTypes()`；
3. 建立 `recipeTypeRegistryName -> List<MachineDefinition>`，按 tier 升序；
4. 选机器：按配方电压求 tier（`GTValues.V[tier]` 与 `euPerTick*amperage` 比较），
   取 **tier ≥ 配方 tier 的最小机器**；都不满足则取最小 tier 的机器；
5. `machine = def.getId().toString()`。

该启发式对单方块机器基本成立，对多方块（`large_chemical_reactor` 等）不一定唯一 →
在 `coverage.recipes.reasons` 记 `multiblock_structure_unmodeled`，并在 `raw.special` 标
`machine_heuristic`。**不要**把反查结果说成“官方映射”。

---

## 6. 机器状态（`validateMachine`）

### 6.1 取对象

```java
ServerLevel level = server.getLevel(ResourceKey.create(Registries.DIMENSION, new ResourceLocation(dim)));
if (level == null || !level.hasChunkAt(pos)) return machineUnloaded();
MetaMachine m = MetaMachine.getMachine(level, pos);   // gt@7.5.3:api/machine/MetaMachine.java:492
if (m == null) return machineNotFound();
```

- `MetaMachine.getMachine` 内部 `level.getBlockEntity(pos) instanceof IMachineBlockEntity`
  （同文件 `:493`），不写、不 tick、不强制加载区块。
- **不得**用 `level.getChunkAt(pos)` 触发加载；只有 `hasChunkAt` 为真才读。
- 读取在 server thread；HTTP 线程只做参数解析与 JSON 序列化。

### 6.2 字段映射

| 契约字段 | 来源 | 备注 |
|---|---|---|
| `id` | `m.getDefinition().getId().toString()`（`MetaMachine.java:567`；`MachineDefinition.java:50`） | 如 `gtceu:lv_macerator` |
| `dimension` / `position` | 请求参数 + `m.getBlockPos()` | |
| `tier` | `((ITieredMachine) m).getTier()`（`gt@7.5.3:api/machine/feature/ITieredMachine.java:12`，默认实现取 `definition.getTier()`）→ `GTValues.VN[tier]`（`GTValues.java:147`）；越界时输出 `"ULV"`，并在 `maintenance.problems` 追加 `"tier_unverified"`（`maintenance` 是开放 object，允许附加字符串） | |
| `euStored` / `euCapacity` | `GTCapabilityHelper.getEnergyContainer(level,pos,null)`（`gt@7.5.3:api/capability/GTCapabilityHelper.java:44`）→ `getEnergyStored()` / `getEnergyCapacity()`（`IEnergyContainer.java:71,76`）；无→ `0/0` | 不写能量 |
| `progress` / `maxProgress` | `m instanceof IRecipeLogicMachine rlm` → `rlm.getProgress()` / `rlm.getMaxProgress()`（`IRecipeLogicMachine.java:44,163,168`；`RecipeLogic.getMaxProgress` 见 `trait/RecipeLogic.java:484`） | `IWorkable` 契约（`IWorkable.java:17,22`） |
| `recipeId` | `rlm.getRecipeLogic().getLastOriginRecipe()`（字段 `lastOriginRecipe` 在 `trait/RecipeLogic.java:116`，Lombok `@Getter`）→ `recipe.id`；null → `null` | 用 **origin** 配方（“safe, findable from RecipeManager”），不要用可能被修改的 `lastRecipe`（`:103`） |
| `inputs[]` / `outputs[]` | 内容：`m.getItemHandlerCap(null,false)`（`MetaMachine.java:785`）→ `getSlots()`/`getStackInSlot(i)`；菜单槽位：GT 机器 UI 的槽位顺序（**未核实**，见下方约定） | `slot` = `AbstractContainerMenu` 菜单槽位（Brain 直接用于 `container_click`）；`handlerSlot` = handler 下标（只读展示用）。映射拿不到时**不输出该条目**，不允许假造 `slot` |
| `fluidInputs[]` / `fluidOutputs[]` | `m.getFluidHandlerCap(null,false)`（`MetaMachine.java:809`）→ `getTanks()`/`getFluidInTank(i)` | `{fluid, count}`，`count` 为 mB |
| `maintenance` | 若 `m instanceof MultiblockControllerMachine c`：遍历 `c.getParts()`（`MultiblockControllerMachine.java:130`），取 `instanceof IMaintenanceMachine` 的部件 → `hasMaintenanceProblems()`（`IMaintenanceMachine.java:114`）、`getMaintenanceProblems()` 位掩码（`:49`） | `problems` 输出 `maintenance_problem_0..5` 的位名；**具体问题名称未核实**（§12）。无维护仓 → `{ok:true,problems:[]}` |
| `structure` | 同上 controller：`isFormed()`（字段 `isFormed` 在 `MultiblockControllerMachine.java:65`，Lombok `@Getter`）、`getMultiblockState().hasError()` | `{formed:boolean, errors:[...]}`；错误细节（缺块坐标等）M1 不输出，`errors:["pattern_error"]` |
| `source` | 固定 `"gtceu"` | |

单方块机器的 `maintenance`/`structure` 缺省输出 `{ok:true,problems:[]}` / `{formed:true,errors:[]}`
并在文档注明“单方块无结构语义”，不要编造错误。

**槽位语义（与 `gt_skills` / 契约对齐，二者选一后固定）**：

- **选定：`inputs[].slot` / `outputs[].slot` 一律是 `AbstractContainerMenu` 菜单槽位**，
  Brain 原样传给 Body 的 `container_click`；另加可选 `handlerSlot`（NBT handler 下标）只用于阅读/对账。
  这样 `gt_skills` 不需要知道 GT 的内部 handler 布局。
- 风险：GTCEu 1.20.1 的机器 UI 由 ModularUI 构建，**服务端能否稳定拿到“菜单槽位 ↔ handler”映射未核实**。
  因此 M1 的实现要求是：
  1. 有映射 → 输出 `{slot: <menuSlot>, handlerSlot: <i>, empty, item}`；
  2. 无映射 → 该条目**整体不输出**（不是输出 `slot: -1`），同时 `/coverage` 的 `machines` 记
     `mod_opaque`，Brain 只能改用 Body `/state.container.slots`（那是真实菜单槽位）。
- 禁止做法：把 handler 下标直接写进 `slot`（会让 Brain 点错槽位）；也禁止在契约里再加
  `menuSlot` 字段——那会导致两套槽位语义并存。
- `fluidInputs`/`fluidOutputs` 的槽位同理：有菜单映射才给 `slot`，否则只给 `tank` 索引。

---

## 7. 服务端权威状态

### 7.1 `/server`

- 数据来自 `TickSampler`：监听 `TickEvent.ServerTickEvent`（`Phase.START/END`），
  记录每 tick 纳秒差，维护 1m/5m/15m 三个窗口的环形数组（各 1200/6000/18000 个 tick 太贵 →
  实际用分段桶：每秒一个桶，保留 900 秒，取窗口平均）。
- `mspt[i] = 平均毫秒/tick`；`tps[i] = min(20, 1000/mspt[i])`。
- `onlinePlayers = server.getPlayerList().getPlayerCount()`；`maxPlayers = server.getPlayerList().getMaxPlayers()`。
- **不要**反射 `MinecraftServer#tickTimes`（私有/受保护）；自己采样更稳。

### 7.2 `/players?name=`

```java
ServerPlayer p = server.getPlayerList().getPlayerByName(name);  // 大小写敏感，先精确后忽略大小写扫描
boolean op = server.getPlayerList().isOp(p.getGameProfile());
int level = 0; for (int n = 1; n <= 4; n++) if (p.hasPermissions(n)) level = n;
```

| 字段 | 来源 |
|---|---|
| `op` | `PlayerList#isOp(GameProfile)` |
| `permissionLevel` | 依次探测 `hasPermissions(1..4)`（最稳，避免 `getProfilePermissions` 版本差异） |
| `gameMode` | `p.gameMode.getGameModeForPlayer()` → 小写 `survival` |
| `position` | `p.position()` |
| `inventory`（可选） | `p.inventoryMenu.slots`，槽位编号与 Body `/state.inventory` **完全同一映射**（hotbar = 36..44 等），`selectedSlot = p.getInventory().selected` |

契约 `validatePlayerAuthority` 要求 `op===false && permissionLevel<2`；不满足时 Pack 照实返回，
由 Brain 判定失败（Pack 不替 Brain 拒绝）。

### 7.3 `/block` `/blocks` `/world`

- `/block`：
  ```java
  BlockState st = level.getBlockState(pos);
  id = BuiltInRegistries.BLOCK.getKey(st.getBlock()).toString();
  state = st.getProperties() 每个 Property -> state.getValue(prop) 的字符串
  ```
  未加载区块 → 409 `machine_unloaded`（复用同一语义，避免两套“未加载”码）。
- `/blocks`：以中心点 + `radius` 遍历，**只输出非空气方块**，按 `limit` 截断并返回 `truncated:true`；
  单请求最多读 `(2r+1)^3` 次，`radius ≤ 32` 时约 274k 次读——必须在 server thread 且**分片**
  （每 tick 最多 8k 次读取，跨 tick 继续），超时返回已读部分 + `partial:true`，不得卡主线程。
- `/world`：`level.getDayTime()`；`isThundering()?"thunder":isRaining()?"rain":"clear"`。
- 这三个端点用于 mine/place/sleep 的**权威验收**；Body 的 `nearby.blocks`/`world` 只作提示
  （契约 §3.2）。

---

## 8. 任务书（provider 按整合包）

**M0 必须先确认整合包用哪个任务 provider。** 本树不预设 GTNH 的任务体系；M1 的默认答案是
“如果整合包没有可读 API → `quests: unavailable`”。

### 8.1 探测顺序

1. `ModList.get().isLoaded("ftbquests")` → FTB Quests provider；
2. 其他 provider（Better Questing / HQM / 自定义）→ 未实现，`providerStatus:"unsupported_provider"`；
3. 都没有 → `/quests` 返回
   ```json
   {"schemaVersion":"gtm.v1","fingerprint":"sha256:...","provider":"none","providerStatus":"unavailable","quests":[],"source":"server"}
   ```
   并在 `/coverage` 的 `quests` 项写 `supported:0, reasons:{"no_provider":1}`。

### 8.2 FTB Quests（1.20.1，modId `ftbquests`）

已验证 API：

| 用途 | API |
|---|---|
| 单例 | `dev.ftb.mods.ftbquests.quest.ServerQuestFile.INSTANCE`（`ftb@1.20.1:dev/ftb/mods/ftbquests/quest/ServerQuestFile.java:40`） |
| 全部章节 | `BaseQuestFile#getAllChapters()`（`BaseQuestFile.java:1201`） |
| 按 id 取 | `BaseQuestFile#getQuest(long)`（`:261`） |
| 全部对象 | `getAllObjects()`（`:1192`） |
| 任务 | `Quest#getTasks()`（`Quest.java:143`）、`Quest#getRewards()`（`:151`） |
| 标题 | `QuestObjectBase#getRawTitle()`（`:89`）、`getTitle()`（`:285`，返回 `Component`，服务端可能无本地化） |
| id 串 | `QuestObjectBase#getCodeString()`（`:69`/`:131`） |
| 前置 | `Quest#streamDependencies()`（`Quest.java:1042`）→ `Stream<QuestObject>` |
| 物品任务 | `ItemTask#getItemStack()`（`task/ItemTask.java:87`）、`getMaxProgress()`（`:77`） |
| 玩家状态 | `TeamData#isCompleted(QuestObject)`（`:559`）、`isStarted`（`:555`）、`getProgress(Task)`（`:141`） |

映射：

```json
{"schemaVersion":"gtm.v1","id":"quest:1A2B3C","provider":"ftbquests","scope":"player",
 "providerStatus":"ok","title":"...","prerequisites":["quest:..."],
 "tasks":[{"kind":"item","item":"gtceu:...","count":1}],"rewards":[],
 "status":"locked|available|active|completed"}
```

- `id = "quest:" + quest.getCodeString()`。
- `status` 需要 `TeamData`：**只读**获取（`getNullableTeamData(...)`，`BaseQuestFile.java:1004`），
  找不到就不创建；拿不到 TeamData 时 `providerStatus:"team_data_unavailable"`，并**不猜状态**。
  （FTB Teams 的“按玩家取 team”API 未核实，见 §12——这是本 provider 的唯一阻塞项。）
- 任务类型映射：`ItemTask` → `{"kind":"item",...}`；其他 Task 类型 → `{"kind":"unsupported","type":<taskTypeId>}`，
  并计入 coverage reason `unsupported_class`。
- 奖励只读：`Reward` 类型 id + 显示文本，不领取、不写 `TeamData`。
- 静态结构（标题/前置/任务/奖励）与玩家状态分开缓存：结构随 `ServerQuestFile` 引用变化重建；
  状态每次请求按玩家实时读。

---

## 9. Fingerprint 与 coverage

### 9.1 fingerprint

`sha256` over 规范化 JSON（键排序、无空白）：

```json
{"mc":"1.20.1","forge":"47.4.29","gtceu":"7.5.3",
 "mods":["modid@version", "..."],
 "configs":{"config/gtceu/...":"sha256:...", "...": "..."},
 "quests":{"world/ftbquests/quests/chapters/...":"sha256:..."},
 "schema":"gtm.v1"}
```

- `mods` 取 `ModList.get().getMods()` 的 `modId@version` 排序；至少包含 `forge`、`minecraft`、`gtceu`。
- `configs`：`config/gtceu/*.toml`（若存在）、本 mod 配置；文件不存在则不写该键（不伪造）。
- `quests`：FTB Quests 数据目录下文件逐个哈希；provider 不存在时该键为 `{}`。
- 生成时机：每次快照重建；`/health` `/pack` 返回同一值。
- 一致性：Brain 发现 `/health.fingerprint` 变化 → 丢弃缓存快照（契约 §6，不做“差不多”回退）。

### 9.2 coverage

```json
{"schemaVersion":"gtm.v1","fingerprint":"sha256:...","providers":[
 {"name":"items","supported":4123,"referenceTotal":4123,"reasons":{},
  "declaredCoverage":1.0,"referenceCoverage":1.0,"contentHash":"sha256:..."},
 {"name":"recipes","supported":1580,"referenceTotal":1622,
  "reasons":{"recipe_map_unmodeled":42},
  "declaredCoverage":0.97,"referenceCoverage":0.974,"contentHash":"sha256:..."},
 {"name":"machines","supported":0,"referenceTotal":0,
  "reasons":{"dynamic_at_runtime":1},"contentHash":"sha256:..."},
 {"name":"quests","supported":0,"referenceTotal":0,
  "reasons":{"no_provider":1},"contentHash":"sha256:..."}
]}
```

- `referenceTotal` 的定义必须写进响应附近的文档/字段说明（本文 §9.3），否则覆盖率无意义。
- `machines` 是**运行时**数据：`referenceTotal` 只能统计“构建快照时已加载的 GT 机器数”，
  `declaredCoverage` 缺省不填（`types.mjs` 允许缺省）。
- 每个 skip 必须用契约 §6 的原因码，不允许自造。

### 9.3 referenceTotal 口径（固定，别改）

| provider | referenceTotal |
|---|---|
| `items` | `ForgeRegistries.ITEMS.getKeys().size()` |
| `fluids` | `ForgeRegistries.FLUIDS.getKeys().size()` |
| `tags` | item tag 数量 |
| `recipes` | `RecipeManager#getRecipeIds().count()`（全部配方，含非 GT） |
| `machines` | 快照构建时已加载的 `MetaMachine` 数量（动态） |
| `quests` | provider 存在时为 quest 数量，否则 0 |

---

## 10. 只读保证（实现检查单）

- [ ] 路由表只有 GET/HEAD；其余方法统一 405，且**不**先解析 body。
- [ ] 没有任何 `POST` 处理器；没有 `/admin` `/reload` `/give` 之类端点。
- [ ] 所有 `Level` 访问经 `server` 线程 + 超时。
- [ ] 代码中不存在：`setBlock`、`setBlockAndUpdate`、`BlockEntity#setChanged`、`GTRecipe` setter、
      `TeamData#setCompleted`、`QuestFile#markDirty`、`server.getCommands()` 执行。
- [ ] 机器读取不改 `RecipeLogic` 状态、不调 `setWorkingEnabled`、不触发 `checkAndFormStructure`。
- [ ] `/blocks` 扫描有上限与分片，不触发区块加载。
- [ ] 日志不输出完整 NBT、不输出玩家 UUID 以外的隐私。

---

## 11. M1 最小端点

```text
GET /health
GET /pack
GET /registry/items
GET /registry/fluids
GET /registry/tags
GET /recipes            (仅 GTRecipe，带 id/type/machine/inputs/outputs)
GET /recipe/{id}
GET /machine            (单台，validateMachine 形状)
GET /server
GET /players            (非 OP/生存/TPS 验收)
GET /block              (mine/place 验收)
GET /world              (sleep 验收)
GET /coverage
```

`/machines`（范围扫描）、`/blocks`、`/quests`、`/quest/{id}` 可以 M1 后置，但**必须存在并返回
`providerStatus`/原因码**，不能静默 404。

---

## 12. 未核实清单

1. **`gtceu` modId**：按 GTCEu 代码里 `GTCEu.id(...)` 推断为 `gtceu`，未从 `mods.toml` 原文核实。
2. **`MachineDefinition#getRecipeTypes()`**：7.5.3 字段存在（`@Getter`），但字段名/返回类型未逐行核对
   （8.0.0 分支为 `public GTRecipeType[] recipeTypes`）；编译前必须核对。
3. **`machine.inputs[].slot` 的菜单槽位映射**：已定为 `AbstractContainerMenu` 菜单槽位（§6.2），
   但“服务端从 `MetaMachine` 推出菜单槽位”的 GT API 未核实（ModularUI 布局在客户端/定义侧）；
   M1 若拿不到映射，按 §6.2 的规则不输出条目并记 `mod_opaque`，不得退回 handler 下标。
4. **维护问题名称**：`IMaintenanceMachine#getMaintenanceProblems()` 返回位掩码，位 → 人类可读
   问题名的映射未核实；M1 只输出 `maintenance_problem_N`。
5. **多方块结构错误细节**：`MultiblockState` 的错误列表/缺块坐标 API 未核实；M1 只给
   `formed` 与 `pattern_error` 布尔。
6. **FTB Teams 取玩家队伍**：`ServerQuestFile#getNullableTeamData(UUID)` 需要 team id；
   从 `ServerPlayer` 到 team 的只读 API（FTB Teams 2001.3.0）未核实 → `status` 可能只能给
   `providerStatus:"team_data_unavailable"`。
7. **FTB Quests 物品任务字段**：`ItemTask#getItemStack()` 已核实存在，但 `count` 语义
   （`getMaxProgress()` 是否为所需数量）未核实。
8. **`ForgeRegistries.ITEMS.tags()` 的返回类型与 `getTag(key)` 成员枚举**未逐行核实。
9. **GT 代理配方枚举**：`RecipeAdditionHandler` 是 `@ApiStatus.Internal` 且无 getAll；
   代理配方（electric furnace ← smelting 等）无法通过公开 API 列出，已按 `recipe_map_unmodeled` 处理。
10. **配方 `steamPerTick`/`circuit`/`chanceBoost` 的权威来源**：未核实，全部输出 0 + `raw.special` 标记。
11. **`GTRecipe` 无物品输出的纯流体配方**：契约 `validateRecipe` 要求 `outputs` 非空，
    本规格选择“排除 + 覆盖原因”，未与契约作者确认是否要放宽。
12. **`/blocks` 的分片扫描性能**：未实测；`radius` 上限 32 是保守值。
13. **`IRecipeLogicMachine#getProgress()` 在 7.5.3 是否为接口默认方法**：源码 `:163` 显示
    委托 `getRecipeLogic().getProgress()`，但 `getProgress()` 由 Lombok `@Getter` 生成（`progress` 字段
    `RecipeLogic.java:121`）——若 8.0.0 移除了该 getter，需改回 `IWorkable` 反射/接口。
14. **`ModList` 版本号格式**：`gtceu` 的 version string 是否等于 `7.5.3`（还是带 `-1.20.1` 后缀）未核实；
    `versionRange` 依赖此项。

---

## 13. 参考（检索日期 2026-12-17）

- GTCEu Modern 仓库与分支：https://github.com/GregTechCEu/GregTech-Modern
- GTCEu 7.5.3 发布：https://github.com/GregTechCEu/GregTech-Modern/releases/tag/v7.5.3-1.20.1
- `GTRecipeTypes`（7.5.3）：`common/data/GTRecipeTypes.java`（`register` 在 `:667`，`MACERATOR_RECIPES` 在 `:139`）
- `GTRecipeType` / `GTRecipe` / `Content` / `ChanceLogic`：分别见 §5 行号
- 配方查找内部实现：`api/recipe/lookup/RecipeDB.java`、`RecipeAdditionHandler.java`、`RecipeManagerHandler.java`、
  `core/mixins/RecipeManagerMixin.java`
- 机器：`api/machine/MetaMachine.java`、`api/machine/MachineDefinition.java`、
  `api/machine/multiblock/MultiblockControllerMachine.java`、`api/machine/trait/RecipeLogic.java`、
  `api/machine/feature/IRecipeLogicMachine.java`、`api/machine/feature/multiblock/IMaintenanceMachine.java`
- 能量/物品/流体能力：`api/capability/GTCapabilityHelper.java`、`IEnergyContainer.java`
- 1.20.1 映射：`RecipeManager` https://mappings.dev/1.20.1/net/minecraft/world/item/crafting/RecipeManager.html
- Forge 1.20.1：https://docs.minecraftforge.net/en/1.20.1/gettingstarted/
- FTB Quests 1.20.1：https://github.com/FTBTeam/FTB-Quests/tree/1.20.1/main
- 本地契约：`../../contract/CONTRACT.md`、`../../contract/v1/types.mjs`
