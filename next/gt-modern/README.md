# GT Modern 1.20.1 · 全链路（M1 骨架）

> 2026-12-17。目标：在 **GregTech Modern（GTCEu，MC 1.20.1 Forge）** 上，让陪玩 Bot
> 走完“玩家聊天 → 任务 → 配方/机器计划 → 游戏内动作 → 世界/机器回读”的完整链路。
> 首版只做 **基础生存 + 第一台 GT 机器**，不把多方块/魔法/任务书塞进 M1。

## 为什么不是现有 v7 身体

- v7 的身体是 Mineflayer + Paper 1.21.6，能连原版服，但 **不能进入带 GT 模组的 Forge 服**：
  Mineflayer 不实现 Forge/GT 的注册表与自定义包，即便握手成功，物品/方块/GUI 语义也是错的。
- GT Modern 的 GUI、槽位、配方、机器状态都在模组里；用协议 Bot 去“猜”会得到假状态。
- 因此 M1 用 **真实 Forge 1.20.1 客户端 + 控制 mod** 做身体；服务端只放一个**只读**的
  pack adapter，提供配方/任务/机器事实，不提供动作。

## 目标架构

```text
玩家聊天 / QQ
      │
      ▼
Brain (Node, 复用 v7 的 TaskRunner / Dialogue / Safety / checkpoint)
  ├─ MissionQueue：长目标、子任务、优先级、恢复
  ├─ GTPlanner：确定性配方 DAG + 机器/电力/流体约束
  ├─ GTSkills：machine / power / fluid / craft / quest（全部可回读）
  └─ PackClient：只读快照 + fingerprint 拒绝陈旧数据
      │  typed action / job
      ▼
GTM Body (Forge 1.20.1 客户端控制 mod，真实玩家)
  ├─ Baritone：移动 / 挖矿 / 建造
  ├─ Container/GUI Driver：按真实槽位与控件点击
  ├─ StateCollector：背包/位置/打开容器/附近机器
  └─ loopback HTTP + SSE + 单写入者 token
      │
      ▼
GTM Pack (Forge 1.20.1 服务端只读 mod)
  ├─ item / fluid / tag 注册表
  ├─ GTCEu RecipeManager / GTRecipeTypes 快照
  ├─ 机器 BlockEntity 状态（EU、进度、槽位、维护）
  ├─ 任务书（FTB Quests 等，按整合包实际情况）
  └─ coverage + packFingerprint
```

## 两个硬约束

1. **写走玩家入口，读走权威状态。** 输入/输出必须通过真实容器槽位/控件完成；不允许
   直接改 `BlockEntity` 内部、不允许 `/give`、创造、瞬移、加速。验证再读 Pack 的
   服务端权威状态（机器 TE、玩家背包、TPS）。否则“什么都能做”只是作弊。
2. **单一写入者。** Body 只有一个 brain 能发动作；token 只在本机；所有动作带 job id，
   未知结果先对账、不重放物理写入。Pack adapter 只读，不提供动作。

## 拓扑（两台机器）

- **客户端主机**：真实 GT Modern 客户端 + Body（`127.0.0.1:38780`）+ Brain。
- **服务端主机**：GT Modern 测试服 + Pack（`127.0.0.1:38781`，只读）。
- 客户端用 `ssh -N -L 38781:127.0.0.1:38781 user@server` 把 Pack 拉到本机 loopback；
  Brain 只连本机 `127.0.0.1:38781`。不开放公网端口，不做“差不多”回退。

## M1 验收（必须真实回读）

**基础生存**
- 非 OP 真实玩家登录；走 50 格；用正确工具挖 1 个方块并捡起掉落；放 1 个方块；
  合成 1 个原版物品；开/关 1 个箱子并存取；吃 1 次食物；睡 1 次觉。
- 1 小时 soak：无崩服、无回弹、无卡死；TPS ≥ 19.5（以 Pack `/server` 为准）；背包/方块差分与动作日志一致（背包以 Pack `/players` 的服务端权威值为准，不以 Body 自报为准）。

**第一台 GT 机器**
- 由整合包/任务书指定“第一台机器”（不硬编码 GTNH 的机器）。
- 从真实背包材料合成（或按测试服给定的初始物资），放到真实坐标；
- 接电/蒸汽（按该机器要求），放入 1 个配方输入，等待完成，取出产物；
- 回读：机器 TE 的 EU/进度/输入输出槽（Pack）、玩家背包增量（Pack `/players`）、方块状态三者一致。
- 负测：材料不足必须拒绝；电压不足必须停机；不能凭空出现产物；不能 OP/创造。

**M1 权威动作边界**：`mine/place/craft/container_click/goto/sleep/baritone/drop/pickup`
有 pack/server 前后态证据；`attack/use_item/equip` 在 Pack 没有实体血量/装备槽/物品效果端点前
**直接 fail-closed**，不会用 body 自报冒充成功。加这些端点后再放开。
`goto_player` 在 M1 也没有玩家位置对账，同样 fail-closed。
`container_close` 是客户端菜单动作，Pack 看不到菜单，验收只用 body 的前后容器状态 +
Pack 玩家在线，**不把它算作服务端证据**。

## 工作流（互不重叠）

| 工作流 | 目录 | 产出 |
|---|---|---|
| 契约 | `contract/` | v1 类型、校验器、语义 |
| 任务队列 | `brain/mission_queue.mjs` | 长目标/子任务/优先级/恢复 |
| GT 规划 | `brain/gt_planner.mjs` | 配方 DAG、替代配方、电力/流体约束 |
| GT 技能 | `brain/gt_skills.mjs` | machine/power/fluid/craft/quest 的类型化技能 |
| Body 桥 | `body/` | HTTP/SSE/job 客户端 + 假身体模拟器 |
| Pack 适配 | `pack/` | 快照、fingerprint、coverage、只读客户端 |
| Forge mod 规格 | `mods/` | 1.20.1 客户端/服务端 mod 的类与端点规格（先不编译） |
| 验收 | `test/` | 契约、规划、技能、端到端模拟 |

## 当前实现状态（2026-12-18，离线）

| 模块 | 文件 | 测试 |
|---|---|---|
| 契约 | `contract/CONTRACT.md`、`contract/v1/types.mjs` | 15/15 |
| 长任务队列 | `brain/mission_queue.mjs` | 23/23 |
| 配方 DAG | `brain/gt_planner.mjs` | 22/22 |
| GT 技能 | `brain/gt_skills.mjs` | 44/44 |
| 编排器 | `brain/gt_orchestrator.mjs` | 19/19 |
| Body 客户端 + 模拟器 | `body/client.mjs`、`body/simulator.mjs`、`body/adapter.mjs` | 18/18 |
| Pack 只读客户端 | `pack/client.mjs`、`pack/snapshot.mjs` | 24/24 |
| 第一台机器 E2E（模拟） | `test/first_machine_sim.test.mjs` | 3/3 |
| 第一台机器 E2E（真 PackClient） | `test/first_machine_packclient.test.mjs` | 1/1 |
| 编排器 + 真 PackClient E2E | `test/orchestrator_packclient.test.mjs` | 1/1 |
| 规划器 → gt_craft → 机器 E2E | `test/planner_to_machine_sim.test.mjs` | 2/2 |

合计 `node --test` **173/173 通过**（172 个断言用例 + `test/fixtures/machine-sim.mjs`
被 runner 计入的一个文件级条目）。这些是**离线契约/模拟测试**，不是
真实 GT Modern 服上的验收；`mods/` 目前是集成规格，尚未编译/进服。
第一台机器 E2E 用的是 `createSimulator` + 一个由模拟器状态驱动的假 Pack；真实 GTCEu
的槽位、GUI、TE 字段仍需在 M0 环境里钉死。

## 独立审计后修掉的假成功

2026-12-17 的一次只读逻辑验收最初判“不通过”，指出：PackClient 返回信封而技能读裸对象、
`done` 只查证据存在、`machineProof` 把 body 机器标成 pack、第一台机器预置产物、并发
`runOnce` 可重放。已修：

- PackClient 的 `machine/block/recipe/quest` 返回裸 payload，并加了真实 PackClient 的
  第一台机器 E2E；
- `machineProof` 不再回退 `state.machines`；`validateAcceptance` 要求所有 check 为真，
  世界动作必须有通过的 pack/server 证据；
- 编排器对 mine/place/craft/container_click/goto/sleep/baritone/drop/pickup 做
  before/after 语义比较；attack/use_item/equip 在 M1 直接 fail-closed；
- 加 `stepBusy` 锁和稳定 action id；`completeStep/failStep` 返回 null 时判 `stale_generation`；
- 技能内部 job id 由 `mission.id + cursor + step + 序号` 派生，pause/resume 重试会命中
  body 的幂等表而不是重放点击；BodyClient 与服务端/模拟器都按 `{kind,args}` 判重，
  `expect/timeoutMs` 变化不会把同一动作误判成冲突，id 相同但参数不同则明确拒绝；
- `gt_craft` 的机器路径绑定完成时的 Pack 快照：机器 id/可读的 `recipeId` 要对上，
  输入要回到动作前数量，产物 id 要出现在输出槽；只取配方声明的产物，M1 只支持
  `count=1`（不做“插一批只等一次进度”的假批量）；
- 熔炉/冶炼配方在 planner 与 `gt_craft` 两侧一致拒绝（`unsupported_furnace`），
  因为 body `craft` 只驱动工作台，Pack 也没有熔炉 BlockEntity 的权威回读；
- `gt_craft` 机器路径校验机器身份与供电；planner 允许 vanilla 0 EU 配方；
- PackClient 校验 `/players` 返回名字；模拟器支持右键单件 pickup，部分插入改为
  “取整栈 → 右键 N 次 → 放回余量”；
- 第一台机器不再预置产物：由输入插入 + 轮询后生成，再取出。

第二轮只读审计（2026-12-18）又指出 4 条 P1 与若干 P2，已继续修：

- 工作台 `gt_craft` 不再只信 body 背包自报：编排器补 Pack `/players` 的产物增量与
  材料消耗 check（静态 `recipe_pack` 不能顶替效果证据）；
- 机器 `gt_craft` 保存每次插入后的 Pack 机器快照，要求输入确实 `+need`、加工后回到
  动作前数量，并要求看到 `progress < max → 完成` 的跃迁；只有概率产物或含流体的机器
  配方在 M1 直接拒绝；
- planner 的 `crafts` 写回 step 的 `count`；机器批量在 `stepsFromPlan` 拆成多个
  `count=1` 步骤，不再“规划 4 次、实际只做 1 次还报成功”；
- `machineProof` 透传 body 的 `dimension`，Pack 返回的机器维度不一致时判失败；
- `MissionQueue.completeStep/failStep` 现在**必须**带当前 generation，缺 token 直接
  拒绝；`gt_quest` 去掉 body 回落，不再把 body 缓存标成 Pack；sleep 改为要求
  Pack 世界从夜间（或雷暴）跳到早晨；body 没有 `job()` 时不再合成 `done`；
  熔炉判定补上 `blast_furnace`/`smoker`。

第三轮复核（2026-12-18）又抓到批量执行时序与边界问题，已继续修：

- 机器可能在“最后一次点击”和“插入后 Pack 快照”之间就抽走输入；`machine_inserted`
  现在接受“输入仍在”或“声明产物已出现在输出槽”两种证据，同时要求 body 背包出现
  net 材料消耗，并补了同一台机器连续两次 `count=1` 合成的 E2E；
- 验收失败时不再把技能的成功文案（“已按 … 合成”）写进 mission.reason；技能自己
  返回的精确失败原因（如“机器仍在加工”）优先，其次才是派生 check 明细；
- 原版工作台批量超过 64 时按 64 拆步；机器批量超过 512 步直接 `plan_failed`，
  避免按 goal 数量分配巨大步骤数组；`goto_player` 在 M1 也 fail-closed；
- 机器开工前要求空闲且输入/输出槽为空，拒绝在别人正在加工或已有物料的机器上开工；
  机器合成同样用 Pack `/players` 的净材料消耗与产物增量做权威对账；
- `restore` 拒绝“非终态但 cursor 已在末尾”的任务，避免恢复后永远 `empty_step`。

这些仍然是**离线**证据；真实 GT Modern 的 M1/M2 必须按 `ROADMAP.md` 的 G1–G5 重跑。

## 本地跑法

```bash
cd "next/gt-modern"
node --test test/*.test.mjs
```

最小接线（真实环境）：

```js
import { BodyClient } from './body/client.mjs';
import { BodyAdapter } from './body/adapter.mjs';
import { PackClient } from './pack/client.mjs';
import { GTOrchestrator } from './brain/gt_orchestrator.mjs';

const body = new BodyAdapter(new BodyClient({
  url: 'http://127.0.0.1:38780',
  token: process.env.BODY_WRITER_TOKEN,
}));
const pack = new PackClient({
  url: 'http://127.0.0.1:38781',
  expectedFingerprint: process.env.PACK_FINGERPRINT,
});
const q = new GTOrchestrator({ body, pack });
q.enqueueGoal('做第一台 LV 磨粉机', { recipes, inventory, machines });
await q.runUntilIdle();
```

注意：真实环境里 `recipes/inventory/machines` 要来自 `PackClient` 的实际快照，
不能用手写推测。

## 非目标（M1）

- 不覆盖多方块、AE2/物流、魔法、研究台小游戏。
- 熔炉/冶炼与机器批量合成（`count>1`）先显式拒绝；等 Pack 有对应 BlockEntity 回读、
  body 有熔炉驱动后再放开。
- 不追求 24h 无人值守；先做可解释、可恢复、可回读。
- 不碰现有 `next/brain-v7/` 的未提交重构；新树通过稳定接口复用其 TaskRunner/Dialogue。
- 不在没有真实 GT Modern 环境时宣称“已适配”；本树先交付契约、模拟器与可编译规格。
