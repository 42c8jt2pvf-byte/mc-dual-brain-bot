# GT Modern M0 → M2 路线

> 首版目标 = M1（身体/适配器/基础生存）+ M2（第一台 GT 机器）合起来。
> 没有 M0 的真实环境，M1/M2 只能算“模拟器通过”，不能对外说“已适配”。

## M0 · 环境与决策（必须先做）

| 项 | 要求 | 证据 |
|---|---|---|
| 整合包 | 确认具体包名/版本（GT Modern 是 mod，不是包；任务 provider 由包决定） | `pack.json` / modlist 哈希 |
| 服务端 | Forge 1.20.1，GTCEu Modern，Java 17，独立测试服 | 启动日志、TPS/RAM 基线 |
| 客户端 | 同一包的真实客户端；Baritone 1.20.1；可 24/7 的 Windows/VM | 客户端日志、F3 截图 |
| 账号 | 非 OP、生存模式、白名单；独立于真人存档 | `ops.json` 无该账号、`/gamemode` 回读 |
| 备份 | 世界快照 + 回滚脚本；测试服与现网隔离 | 备份文件 hash、恢复演练 |
| 端口 | Body/Pack 只绑 loopback；token 不落仓库 | `ss -ltnp`、配置文件权限 |
| 基线 | 空载/1 bot 的 TPS、MSPT、RSS、区块加载 | 10 分钟采样 |

**M0 的硬阻塞**：现在百度云 3.9 GB 总内存/约 0.5 GB 可用，阿里云约 1.9 GB 总内存；GT Modern 服务端 + 客户端放不下。需要一台 8 GB+ 的测试机，或停掉 Paper 后单独跑 GT Modern 服务端（仍不推荐与现网混跑）。

## M1 · 身体 + 适配器 + 基础生存

**Body（客户端 mod）**
- 真实玩家登录、`/health` `/state` `/act` `/job` `/events`。
- 动作：chat、goto（Baritone）、mine、place、use_block、container_click、equip、drop、sleep、wait。
- 证据：每个 done job 带 before/after/checks；无证据视为失败。

**Pack（服务端只读 mod）**
- `/pack` `/registry/items` `/registry/fluids` `/registry/tags` `/recipes` `/recipe/{id}` `/machines` `/machine` `/coverage`。
- fingerprint 绑定 MC/Forge/GT Modern/modlist/config；不一致拒绝。
- 先只覆盖 M1 需要的 item/fluid/tag/recipe/machine；quests 可先 `unavailable`。

**Brain**
- `MissionQueue`：长目标/子任务/优先级/恢复。
- `PackClient`：只读快照 + 指纹拒绝。
- `BodyClient`：job 幂等、超时对账、不重放。
- `GTSkills`：open/insert/extract/wait/power/craft/quest（先最小集）。
- `GTPlanner`：确定性配方 DAG（M1 可只用于“第一台机器”的材料清单）。

**M1 验收**
- 非 OP 登录；走 50 格；正确工具挖 1 块并捡起；放 1 块；合成 1 个原版物品；开/关箱子存取；吃/睡。
- 1 小时 soak，TPS ≥ 19.5；无回弹/卡死/崩服；动作日志与背包/方块差分一致。
- 负测：错误工具、材料不足、容器未打开、超距、非生存模式都必须明确失败。

## M2 · 第一台 GT 机器

- 由 pack/任务书选出“第一台机器”，不硬编码 GTNH 的机器名。
- 流程：读配方 → 算材料 → 采集/合成 → 放置 → 接电/蒸汽 → 放输入 → 等进度 → 取产物。
- 证据：机器 TE 的 EU/进度/输入输出槽 + 玩家背包增量 + 方块状态三者一致。
- 负测：缺料拒绝、电压不足停机、无凭空产物、无 OP/创造/直接写 TE。
- 通过后，才允许把 M2 标成“首版全链路打通”。

## 发布门禁（M1/M2 共用）

| 门禁 | 通过条件 | 证据 |
|---|---|---|
| G1 拓扑 | 客户端主机能 curl 本机 Body 38780 与经 SSH -L 的 Pack 38781；服务端只绑 loopback | 两端 `/health` 原始响应 + `ss -ltnp` |
| G2 契约单源 | `CONTRACT.md` 与 `types.mjs` 字段一致；`validateMachine` 存在 | 逐字段 diff 记录；contract 测试全绿 |
| G3 权限 | Pack `/players` 返回 `op=false`、`permissionLevel<2`、`gameMode=survival` | 服务端 ops.json + Pack 响应 |
| G4 证据 | 每个 done 的 checks 是具名断言（block_air/item_delta/te_progress），世界动作至少一条 pack/server check；四项负测各留 failed 证据 | job JSONL + 负测日志 |
| G5 soak | 1 小时服务端 MSPT/TPS 采样；服务端背包/位置差分；不靠 Body 自报 | Pack `/server` 采样 + 服务端日志 |

**最大风险**：R1 双 host 拓扑未落地；R2 客户端自证真值；R3 GT 配方/机器模型（蒸汽、电路、超频）不足；
R4 GTCEu 机器菜单槽位 ↔ NBT handler 映射未在真实版本核实（Pack 拿不到映射时不输出条目，
M2 的 insert/extract 会直接失败）；R5 Baritone/FTB Quests 的实际 modId 与 API 需以整合包 jar 为准。
这五条不解决，M1/M2 只能算模拟器通过，不能对外说“已适配”。

## 与现有 v7 的关系

- 复用：TaskRunner 的 checkpoint/generation 思路、Dialogue 的 start/stop/status、Safety 的抢占、单写入者 token。
- 不直接改 `next/brain-v7/`；通过 `brain/` 的稳定接口接入，避免与并行重构冲突。
- 旧 Paper/GTNH 路线保留为历史；GT Modern 主线用本树。
