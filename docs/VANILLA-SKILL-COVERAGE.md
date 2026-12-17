# 原版 MC 动作覆盖矩阵

2026-12-17。目标不是把每个方块/配方都写成独立技能，而是把原版生存里
**玩家会做的动作**做成可规划、可执行、可验收的技能。当前 160 个技能，
18 个模块；6 个缺失的体层能力用热加载插件补齐。

## 1. 覆盖总表

| 动作域 | 模块 | 技能数 | 代表技能 |
| :--- | :--- | ---: | :--- |
| 基础生存 / 社交 | `skills/misc.mjs` | 8 | `eat` `sleep` `terrain` `scan` `pickup` `toss` `give` `say` |
| 建造放置 | `skills/build.mjs` | 4 | `place` `torch` `build_row` `build_check` |
| 挖矿 | `skills/mining.mjs` | 4 | `collect` `dig` `mine` `ore` |
| 工具 / 装备 | `skills/tools.mjs` | 4 | `equip` `auto_tool` `armor` `tool_report` |
| 移动 | `skills/movement.mjs` | 6 | `goto` `goto_player` `follow` `flee` `surface` `land` |
| 近战 | `skills/combat.mjs` | 3 | `attack` `defend` `fight_or_flee` |
| 农牧基础 | `skills/farming.mjs` | 3 | `till_sow` `harvest` `breed` |
| 储存 | `skills/storage.mjs` | 4 | `chest` `store` `withdraw` `organize` |
| 合成 / 烧炼 | `skills/crafting.mjs` | 4 | `craft` `smelt` `clear_furnace` `fuel_plan` |
| 插件路由 | `skills/plugins.mjs` | 3 | `plugin_list` `use_plugin` `plugin_for` |
| 采集 / 渔猎 | `skills/gathering2.mjs` | 16 | `chop_tree` `fish` `shear` `milk` `harvest_honey` `gather_*` |
| 种植 / 驯养 | `skills/husbandry.mjs` | 13 | `bonemeal` `plant_*` `compost` `tame_animal` `ride_animal` `feed_animal` |
| 加工 / 工作站 | `skills/processing.mjs` | 15 | `craft_chain` `blast_furnace` `smoker` `anvil_*` `enchant` `brew` `stonecutter` |
| 远程战斗 / 防御 | `skills/combat2.mjs` | 12 | `ranged_attack` `shield_block` `trident_throw` `kite` `raid_defense` |
| 建筑 / 交互 | `skills/building2.mjs` | 14 | `door` `trapdoor` `gate` `ladder` `stairs` `bridge` `pillar_up` `descend_safe` |
| 红石 / 装饰 | `skills/redstone2.mjs` | 17 | `button` `lever` `redstone_wire` `repeater` `piston` `note_block` `rail` `item_frame` |
| 容器 / 物流 / 探索 | `skills/logistics.mjs` | 15 | `shulker_box` `ender_chest` `hopper_transfer` `boat_travel` `nether_portal` `villager_trade` |
| 灾害 / 环境自救 | `skills/survival2.mjs` | 15 | `extinguish_fire` `escape_lava` `avoid_drowning` `wait_regen` `set_spawn` `raid_hide` |
| **合计** | | **160** | |

## 2. 新增的 6 个体层热加载插件

体层核心 35 个工具没有这些原语，因此按 `plugins/library/` 契约补插件；
大脑技能通过 `use_plugin` 调用。**2026-12-17 23:11 已部署到百度机**：
brain 重启加载 160 技能，6 个插件已进 registry（共 10 个），body 未重启。

| 插件 | 补的动作 | 依赖 |
| :--- | :--- | :--- |
| `fish` | 抛竿、等上钩、收竿、重抛 | `bot.fish()`（mineflayer 4.39.1 已核） |
| `station` | 附魔/铁砧/酿造/切石/锻造/砂轮/织布/制图/高炉/烟熏/药水 | `bot.openBlock` + `clickWindow`，无专用 API |
| `shoot` | 弓/弩蓄力、三叉戟投掷、副手盾牌 | `equip` + `activateItem/deactivateItem` |
| `container` | 潜影盒/末影箱/漏斗/投掷器/发射器存取与分类 | `bot.openBlock` + `window.deposit/withdraw` |
| `vehicle` | 船/矿车/马/猪/炽足兽；盔甲架/展示框/画 | `bot.placeEntity` / `mount` / `setControlState` |
| `portal` | 走进下界门/末地门并等维度切换 | pathfinder + `bot.game.dimension` |

## 3. 明确的能力边界（不假装覆盖）

这些动作在原版存在，但当前体层/快照不支持，技能里已写明「未回读/需玩家/GUI」：

- **成书写作** `book_write`：体层没有成书 GUI，技能恒失败，建议用告示牌/聊天。
- **信标效果选择**：只能放置信标，效果选择需要 GUI/玩家。
- **告示牌文字**：只能放置，文字输入需要 GUI/玩家。
- **发射器/投掷器装填**：只能放置，装填需要 GUI。
- **附魔/酿造/铁砧/切石/锻造/砂轮/织布/制图**：依赖 `station` 插件和
  mineflayer 版本；本地只有契约测试，必须实机验证。
- **船/矿车行驶、骑乘转向**：依赖 `vehicle` 插件；物理/碰撞需实机验证。
- **末影龙/凋灵 Boss 实战**：只有 `boss_prepare` / `blaze_fight` 级准备与
  局部战斗，没有完整 Boss 流程。
- **红石计算**（逻辑门/时序/大型电路）：只有元件放置和简单时钟，不做电路设计。
- **村民繁殖/铁傀儡/雪傀儡**：未覆盖。
- **鞘翅/烟花飞行**：未覆盖（体层无 firework/elytra 控制）。
- **袭击全流程**：只有 `raid_defense`（撤退/防守），没有触发和收尾。
- **地图/制图**：`map_create` 依赖 `station` 的制图台支持，属于部分覆盖。

## 4. 验收分层

1. **本地契约测试**：每个技能都有 fake body 的正常路径、前置拒绝、假成功拒绝；
   `node --test` 全绿才提交。
2. **插件契约测试**：fake bot 验证参数、错误路径、控制状态释放；
   不代表真实 mineflayer 行为。
3. **真机验证**（待部署）：`list_plugins` 能看到 6 个插件 → 每个插件一次小动作
   → `get_state`/背包差值复核。GUI 类（station）和载具类必须在这一层过。

## 5. 维护约定

- 新动作先查是否已有 mineflayer 插件/体层工具；有就包装，没有才写插件。
- 每个技能必须有 `precheck`、真实执行、`verify`；verify 看世界/背包，不看文案。
- 技能 id 一旦进入 planner 就保持稳定；废弃用 `status: retired` 的约定后续再加。
- 体层快照没有的字段（durability/armor/dimension/block grid）必须在 reason
  标注「未回读」，不能编造。
