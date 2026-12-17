# 长周期生存规划（Survival Campaign）

2026-12-18。给 brain-v7 加一层**确定性的长周期里程碑**，让 TaskRunner 只做
“短任务”，后台持续推进生存发育。

## 1. 它是什么

```text
SurvivalCampaign（里程碑表 + 持久化 cursor）
  -> 选一个当前可执行的短目标
  -> TaskRunner（LLM 只规划 1-5 步）
  -> 类型化 skill + 世界状态验收
  -> 回读背包/时间/血量，推进或重试
```

不是另一个 LLM 循环，也不是“模型说完成就算完成”。每个里程碑的完成条件都来自
`GET /state` 的背包/血量/时间等真实字段；任务失败会退避，连续失败会标 `blocked`，
不会无限刷计划。

## 2. 启用

默认关闭。部署/测试时显式打开：

```bash
Environment=SURVIVAL_CAMPAIGN=1
```

关闭：不设置或 `SURVIVAL_CAMPAIGN=0`。

状态：

```bash
curl -s http://127.0.0.1:38769/campaign | jq
curl -s http://127.0.0.1:38769/status | jq .campaign
```

持久化文件：`$BRAIN_STATE_DIR/survival_campaign.json`。

## 3. 当前里程碑

| 里程碑 | 执行 | 完成条件 |
|---|---|---|
| `first_night` | 天黑/黄昏时建临时避难所或挖洞封口 | 经历夜晚后到白天且存活；死亡会作废 |
| `food` | 收集/烤熟 8 个食物 | 背包食物 ≥8 |
| `wood` | 先查基地箱子；不够就扫描/走出去找任意原木，砍 8 个，做工作台/木工具 | 原木 ≥8 |
| `stone` | 挖 32 圆石，做石镐/石剑 | 圆石 ≥32 + 石镐 + 石剑 |
| `iron` | 挖铁、烧 9 个铁锭，做铁镐/铁剑/盾 | 铁锭 ≥9 + 铁镐 + 铁剑或盾 |
| `diamond` | Y=-58 分支挖 3 钻石，做钻石镐 | 钻石 ≥3 + 钻石镐 |
| `nether_ready` | 挖 10 黑曜石、打火石、建门 | 黑曜石 ≥10 + 打火石 |
| `nether` | **blocked** | body `/state` 没有可信 dimension |
| `blaze_rods` | **blocked** | 缺少下界要塞/刷怪笼导航 |
| `ender_pearls` | **blocked** | 缺少安全末影人狩猎 |
| `eyes` | **blocked** | 依赖前两项 |
| `stronghold` | **blocked** | 缺少末影之眼投掷/要塞定位 |
| `end` | **blocked** | 缺少末影龙/水晶完整战斗 |

“blocked” 会出现在 `/campaign` 和 `/status` 里，**不会被执行，也不会被标完成**。
这就是当前“有限生存可以，完整到末地还不行”的诚实边界。

## 4. 抢占顺序

1. 安全反射（低血/溺水/被怪贴脸）
2. 玩家命令 `playerGoal`（会取消当前 campaign 任务）
3. 日程 job 与 campaign 按优先级比较：高优先级 chore（吃、收获、存物、火把）先跑；
   campaign 的 `urgency` 高于当前 chore 时才开工（第一晚 9、食物 8、木头 5、石器 4…）。
4. SurvivalCampaign

玩家任务结束后，campaign 在下一个 10s tick 继续；被打断的任务算一次失败并退避。

## 5. 测试

```bash
cd next/brain-v7
node --test test/survival_campaign.test.mjs
node --test
```

测试覆盖：空背包从食物开始、背包证据推进科技树、第一晚/死亡、blocked 不被执行、
失败三次退避并 block、任务成功但状态未达成的循环上限、重启后 cursor 恢复。

## 6. 执行规划器：服务器 Claude Code

`CAMPAIGN_CLAUDE=1` 时，只有 `owner=campaign:*` 的任务交给服务器上的 Claude Code：

```text
campaign milestone
  -> claude -p "<state + skill catalog>" --max-turns 1 --output-format json --allowedTools ""
  -> 解析 result 里的 1-5 步 JSON
  -> schema 校验（非法技能/参数直接丢弃）
  -> TaskRunner 执行 + 世界状态验收
```

Claude Code 不直接拿 body/RCON 权限，只产出计划；执行仍由 TaskRunner 和类型化技能完成。Claude 调用失败、超时或返回无效计划时回退到原来的 OpenAI-compatible planner。当前生产已在
`/etc/systemd/system/mc-brain-v7.service.d/70-campaign-claude.conf` 开启。

## 7. 部署边界

- 先在**自己的私服/白名单测试服**开；公开服是否允许 bot 要先看服务器规则。
- 当前 body 仍是 Mineflayer，不是 GT/Forge 客户端；GT Modern 路线已冻结。
- `first_night` 依赖 `GET /state` 的 `isDay/timeOfDay`；没有这些字段时不会假装完成。
- `nether` 之后 blocked 的原因是缺少真实能力，不是“暂未排期”；补能力后再放开。
