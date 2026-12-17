# v7 skill modules — contract

体层已经有 Minecraft 机制（mineflayer-pathfinder / collectblock / tool /
armor-manager / pvp / auto-eat）。这一层只做三件事：

1. **类型化**：每个技能有 JSON Schema、前置条件、真实参数。
2. **MC 规则**：工具等级、方块硬度、掉落物、危险环境、库存/耐久。
3. **可证伪验收**：`verify(before, after, args, result)` 必须看世界/背包变化，
   不能只信工具返回的中文文本。

## 文件约定

- 一个技能族一个文件：`next/brain-v7/skills/<family>.mjs`
- 导出：

```js
import { defineSkill } from './_core.mjs';

export const miningSkills = {
    mine: defineSkill({
        id: 'mine',
        tool: 'collect_blocks',      // 可选：单工具技能
        description: '……',
        tags: ['mining', '挖矿', '采集'],
        risk: 'medium',              // low | medium | high
        schema: { type: 'object', properties: {}, required: [], additionalProperties: false },
        precheck(args, state) { return null; },       // 返回字符串 = 拒绝原因
        async run(ctx, args, { signal } = {}) {},      // 可选；返回 {text} 或字符串
        verify(before, after, args, result) { return { ok: true, reason: '……' }; },
    }),
};
```

- 多个文件用不同导出名；`skills.mjs` 统一合并。
- 不要改 `skills.mjs`、`brain_v7.mjs`、`task_runner.mjs`、`package.json`。
- 不要 git commit / push，由汇总方统一提交。

## ctx

```js
ctx.body.getState({ fresh: true })  // 世界快照
ctx.bus.run(toolName, args, { priority: 50, timeoutMs: 60000, signal })
ctx.log(msg)
```

`body.getState` 快照字段（只依赖这些，不要假设有方块网格）：

```json
{
  "position": {"x":0,"y":64,"z":0},
  "health": 20, "food": 20, "freeSlots": 10,
  "inventory": {"iron_pickaxe":1,"raw_iron":3},
  "heldItem": "iron_pickaxe",
  "env": {"inWater":false,"oxygen":20,"time":"day"},
  "nearbyEntities": [{"name":"zombie","type":"hostile","dist":6}],
  "knownChestsSummary": ["chest(1,64,2)"]
}
```

## body 工具（已有，直接调用）

`get_state, scan_area, get_terrain_map, go_to_position, go_to_player,
stop_action, collect_blocks, craft_item, equip_item, give_to_player,
attack_entity, sleep_in_bed, chat, place_block, dig_block, use_on_block,
interact_entity, chest_action, smelt_item, eat_food, toss_item,
clear_furnace, pickup_nearby_items, till_and_sow, place_torch_here,
move_away, follow_player, defend_self, go_to_surface, go_to_land, dig_down,
villager_trade, list_plugins, use_plugin`

## 测试

- `node:test` + `node:assert/strict`
- fake `ctx.body.getState` 按调用顺序返回 before/after
- fake `ctx.bus.run` 记录调用并返回 `{text}`
- 至少覆盖：正常路径、前置条件拒绝、verify 拒绝假成功
- 文件名：`next/brain-v7/test/skills_<family>.test.mjs`
