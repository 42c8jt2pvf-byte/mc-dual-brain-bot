# v7 技能库 / 插件转换层

2026-12-17。目标不是再写一遍 Minecraft 机制，而是把 body 已有的
mineflayer 插件能力**转换**成大脑能规划、能验收、能自主选择的技能。

## 1. 为什么要转换

旧结构是「35 个 body 工具 + 一个大 prompt」。工具是机械动作，
规划器要自己记住 MC 规则（什么镐挖什么矿、什么时候吃、箱子满了怎么办），
于是出现三类问题：

- 模型把「采集」当「挖掉」，挖完不捡掉落物；
- 模型自称「存好了」，但背包没变；
- 关键词路由把「挖矿还是如此硬核」当成任务。

体层其实已经装了成熟的 mineflayer 插件。转换层只做三件事：

1. **类型化**：JSON Schema + 前置条件 + 真实参数；
2. **MC 规则**：工具等级、方块硬度、掉落物、燃料、危险环境；
3. **可证伪验收**：`verify(before, after)` 看背包/位置/实体，不看模型嘴。

## 2. 转换表

| 已有插件 / 体层能力 | body 工具 | 技能 |
| :--- | :--- | :--- |
| mineflayer-pathfinder | `go_to_position`, `go_to_player`, `move_away`, `go_to_surface`, `go_to_land` | `goto`, `goto_player`, `follow`, `flee`, `surface`, `land` |
| mineflayer-collectblock | `collect_blocks` | `collect`, `mine`, `ore`, `harvest` |
| mineflayer-tool | `equip_item` | `equip`, `auto_tool`, `armor`, `tool_report` |
| mineflayer-pvp | `attack_entity`, `defend_self` | `attack`, `defend`, `fight_or_flee` |
| mineflayer-auto-eat | `eat_food` | `eat` |
| mineflayer-armor-manager | `equip_item`（护甲槽） | `armor` |
| 箱子/熔炉工具 | `chest_action`, `smelt_item`, `clear_furnace` | `chest`, `store`, `withdraw`, `smelt`, `clear_furnace` |
| 合成/种植工具 | `craft_item`, `till_and_sow` | `craft`, `till_sow`, `fuel_plan` |
| 热加载插件库 | `list_plugins`, `use_plugin` | `plugin_list`, `use_plugin`, `plugin_for` |
| 纯计算 / 只读 | `get_terrain_map`, `scan_area` | `terrain`, `scan`, `build_check`, `build_row` |

## 3. 目录

```
next/brain-v7/
  skills.mjs                 # 汇总：SKILLS / plannerCatalog / planToolSchema
  skills/_core.mjs           # 契约：schema、状态读取、defineSkill、verify 助手
  skills/misc.mjs            # eat/sleep/terrain/scan/pickup/toss/give/say
  skills/build.mjs           # place/torch/build_row/build_check
  skills/mining.mjs          # collect/dig/mine/ore
  skills/tools.mjs           # equip/auto_tool/armor/tool_report
  skills/movement.mjs        # goto/goto_player/follow/flee/surface/land
  skills/combat.mjs          # attack/defend/fight_or_flee
  skills/farming.mjs         # till_sow/harvest/breed
  skills/storage.mjs         # chest/store/withdraw/organize
  skills/crafting.mjs        # craft/smelt/clear_furnace/fuel_plan
  skills/plugins.mjs         # plugin_list/use_plugin/plugin_for
  skills/gathering2.mjs      # chop_tree/fish/shear/milk/gather_*
  skills/husbandry.mjs       # bonemeal/plant_*/tame/ride/feed
  skills/processing.mjs      # craft_chain/高炉/铁砧/附魔/酿造/切石
  skills/combat2.mjs         # ranged_attack/shield/kite/raid_defense
  skills/building2.mjs       # door/gate/ladder/stairs/bridge/pillar
  skills/redstone2.mjs       # button/redstone/repeater/piston/rail
  skills/logistics.mjs       # shulker/hopper/boat/minecart/portal/trade
  skills/survival2.mjs       # fire/lava/drown/regen/shelter/raid_hide
  skill_library.mjs          # Voyager 风格：向量检索 + 成功率先验 + 落盘
```

当前 **160 个技能 / 18 个模块**；完整动作覆盖表见
[VANILLA-SKILL-COVERAGE.md](VANILLA-SKILL-COVERAGE.md)。

## 4. MC 规则（写死在技能里，不靠 prompt）

- **工具等级**：手 0 / 木 1 / 石 2 / 铁 3 / 钻 4 / 下界合金 5。
  铁/铜/青金石矿需要石镐；金/红石/钻石/绿宝石矿需要铁镐；黑曜石/远古残骸需要钻石镐。
- **正确工具**：石头/矿石用镐，原木用斧，土/沙/砂砾用锹，耕地/作物用锄，
  树叶/羊毛用剪刀。剑是武器，不是挖矿工具。
- **自动切换**：`auto_tool` 按目的选「正确工具类 + 最高等级 + 不接近损坏」，
  战斗时剑优先于斧，苦力怕不近战。
- **掉落物**：铁矿→粗铁、金矿→粗金、铜矿→粗铜、石头→圆石；
  采集按掉落物算背包增量，避免「挖了但没捡」被当成功。
- **安全**：血≤6、怪≥3、苦力怕贴脸先跑；水里缺氧先上浮；
  6 格内敌对不种田、不盖房。
- **熔炉**：煤/木炭烧 8 个，木板/原木 1.5 个，木棍 0.5 个；
  `destination full` 先取成品或换炉，不重复烧。
- **箱子**：满箱换下一个；工具、食物、种子、火把不当作垃圾清掉。

## 5. 自主选择，而不是关键词开关

三层，从固定到动态：

1. **固定技能目录**：`SKILLS` 全量给 planner，模型按当前状态挑。160 个技能
   的目录约 16 KB；继续增长时应切到 `SkillLibrary.search(goal)` 的 top-k 描述，
   `submit_plan` 的 enum 仍保持全量，运行时照样拒绝未知技能。
2. **热加载插件目录**：`list_plugins` → `plugin_for(goal)` 按相似度 +
   历史成功率排序，只把前 5 个名字/描述放进 prompt；`use_plugin` 执行前
   再用实时目录校验，插件不存在就明说，不编造。
3. **学到的技能**：`SkillLibrary` 把一次成功的目标→步骤序列存成程序，
   `search(query)` 用确定性哈希向量（中英混合 2-gram）+ 成功率先验检索。
   目前是零依赖实现，日后可注入 OpenAI/本地 embedding，不改调用方。

关键词路由只保留在**会话控制面**（停手/状态/为什么/纠正），不用于选插件。

## 6. 验收与诚实边界

每个技能都有 `precheck` 和 `verify`：

```js
verify(before, after, args, result) -> { ok: boolean, reason: string }
```

- 背包类：看 `inventory` 差值；数量目标只完成一部分时 `ok=true` 但
  reason 写「部分完成 x/y」。
- 移动类：看 `position` 与目标距离，不看「已到达」文本。
- 战斗类：看附近实体数量/距离/血量，不看「正在攻击」。
- 无法回读的状态（护甲槽、方块网格）必须在 reason 里标注
  「body 未回读」，不能假装已验证。

## 7. 本地测试

```bash
cd next/brain-v7
node --test test/*.test.mjs
```

覆盖：技能注册表完整性、旧技能 id 兼容、fake body 的端到端任务、
各族技能的正常路径/前置拒绝/假成功拒绝。

## 8. 上线记录

2026-12-17 23:11 已上线到百度机：

- 备份：`/opt/mc/brain-v7/backups/skills-20261217-231003/`（旧 43 技能版）、
  `/opt/mc/mindcraft/plugins/library/registry.json.bak-20261217-231003`。
- 同步 `skills/`、`skills.mjs`、`skill_library.mjs`，服务器 import 校验 160 个技能。
- 重启 `mc-brain-v7`（body 不断线），健康检查通过，插件目录 10 个。
- 实机只读验证：/say 状态回复正常；/goal 执行 `hunger_manage` 并 `task.done`。
- 6 个新插件已放入 `plugins/library/` 并合并 registry，body 未重启（热加载）。
  GUI/载具类动作仍需游戏内逐个实测。
