# brain-v7 — Body/Brain Task Kernel

这是 2026-12-17 在生产 DaFeiYu 上跑通的 v7 大脑。目标不是“再写一个 prompt”，而是把
**聊天 → 任务 → 技能 → 世界校验 → checkpoint** 做成一个可恢复的运行时。

- 架构说明：[../docs/ARCHITECTURE-V7.md](../docs/ARCHITECTURE-V7.md)
- 技能库 / 插件转换层：[../docs/SKILL-LIBRARY.md](../docs/SKILL-LIBRARY.md)
- 审计报告：[../docs/ARCHITECTURE-AUDIT-2026-12-17.md](../docs/ARCHITECTURE-AUDIT-2026-12-17.md)
- 线上复审（双话/任务链/熔炉/安全）：[../docs/ARCHITECTURE-REVIEW-2026-12-17-V7.md](../docs/ARCHITECTURE-REVIEW-2026-12-17-V7.md)

## 目录

```
next/brain-v7/
  brain_v7.mjs         # 入口：Dialogue + Planner + Safety + HTTP + SSE
  task_runner.mjs      # 任务状态机 / checkpoint / generation 隔离
  skills.mjs           # 技能汇总：SKILLS / plannerCatalog / planToolSchema
  skills/              # 技能族：mining/tools/movement/combat/farming/storage/crafting/plugins
  skill_library.mjs    # 技能库：向量检索 + 成功率先验 + 落盘
  body_client.mjs      # MCP client + BodyBus（单写者/优先级/抢占）
  mc_memory_store.mjs  # SQLite 记忆（复用 v6 的表结构）
  test/                # 离线单测 + fake body/model e2e
  deploy/              # systemd unit / drop-in
```

## 本地测试

```bash
cd next/brain-v7
npm install            # 只装 openai
npm test               # = node --test（Node 24 自动发现 test/*.test.mjs）
npm run conformance    # 聊天框指令本地验收（fake body + fake model，不需要 MC 服）
```

当前 360 项离线测试全绿（160 个技能、假成功拒绝、注册表、任务状态机、e2e）。
e2e 会起一个 fake body（MCP + SSE）和一个 fake OpenAI，不需要 Minecraft 服务器。

### 聊天框指令本地验收

`tools/chat_conformance.mjs` 起真实 brain 进程 + fake body + fake model，从 `/say`
模拟游戏聊天框输入，覆盖：闲聊不建任务、状态/为什么直接答、动作建任务、
“现在马上”立即执行并把“过来/回来/吃饭”映射成目标、“停下”取消、纠正写规则、
任务中闲聊不替换、两玩家并发、trace 审计。2026-12-18 本地 **14/14 通过**，
状态类延迟约 5–10ms。

## 运行

```bash
# 需要一个已经连上 MC 的 body（MCP HTTP）
BODY_MCP_URL=http://127.0.0.1:38765 \
BRAIN_HTTP_PORT=38769 \
OPENAI_BASE_URL=http://127.0.0.1:3425/v1 \
BRAIN_MODEL=auto/deepseek-v4.1-flash \
MC_MEMORY_DIR=/opt/mc/memory \
BRAIN_STATE_DIR=/opt/mc/state/brain-v7 \
BRAIN_LOG=/opt/mc/logs/brain-v7.jsonl \
node --experimental-sqlite brain_v7.mjs
```

`/opt/mc/mindcraft/keys.json` 存在时会自动读 `OPENAI_API_KEY`；否则用环境变量。

## HTTP API

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/health` | 存活 + body/model |
| GET | `/status` | 任务状态、安全状态、记忆统计 |
| GET | `/dashboard` | 状态 + 计划 + 排班表 + 最近对话（大肥鱼单页中控台数据源） |
| GET | `/schedule` | 动态排班表：优先级、条件、下次到期、上次结果 |
| GET | `/trace?n=50` | JSONL trace 尾部 |
| POST | `/say` | `{from,message}` → `{replies}`；游戏内/QQ 都走这里 |
| POST | `/goal` | `{goal,owner}` → 玩家任务，抢占后台计划 |
| POST | `/stop` | 取消任务并暂停排班，直到下一条玩家命令 |

Bridge（8777）已指向本服务；QQ 的 `/mc 问 ...` 最终走 `/say`。

## 关键行为

- **玩家优先**：玩家命令走 `scheduler.playerGoal`，先取消当前后台任务；玩家任务结束后，按动态排班表恢复最高优先级的后台计划。
- **动态排班**：`scheduler.mjs` 是 ONI 风格优先级表（优先级、间隔、世界条件、失败退避）；“停下”会暂停排班，下一条玩家命令恢复。
- **单写入者**：body 支持 `BODY_WRITER_TOKEN`；只有带令牌的大脑能 `chat`/移动/采集。
  没有令牌的 SSH 隧道客户端、旧 brain、测试脚本只能读状态，不能驱动身体，避免“两个大脑同时回话”。
- **聊天有手**：对话模型有 `start_task` / `stop_task` / `get_status` 三个工具；明显动作请求还有确定性兜底。
- **每步校验**：skill 的 `verify(before, after, args, result)` 看背包/位置/血量/方块/结果，模型不能自称完成。
- **单写者**：`BodyBus` 串行化 body 调用；safety 优先级 100，任务 50，聊天 40。
- **换任务隔离**：generation + task identity；旧 step 返回 `superseded`，不写新任务。
- **重启续跑**：每步写 `state/brain-v7/task.json`；`kill -9` 后重启会 `resume checkpoint`。
- **routine 快路径**：吃/睡/看地形/过来/收小麦 一次计划 + 自动完成，不再每步问 LLM。
- **空计划修复**：planner 空计划 → 自动 repair；连续空才 fail。
- **重复只读防护**：连续相同 `goto`/`scan`/`terrain`/`chest list` 判失败，逼它做实质动作。
- **熔炉可指定**：`clear_furnace` 支持 x/y/z，并返回成品/输入/燃料；不会再出现“最近的是空炉，真正有货的炉子没看到”。
- **烧炼等满额**：`smelt` 会等本次请求的数量全部产出或超时，不再拿到第一块就跑去挖新矿。

## 单写入者令牌

```bash
# /etc/mc-body-writer.env (root:mc 0640)
BODY_WRITER_TOKEN=$(openssl rand -hex 24)
```

把 `deploy/40-writer-token.conf` 同时装到 `mc-body-mcp.service.d/` 与
`mc-brain-v7.service.d/`，`daemon-reload` 后重启两个服务。程序会自动读取同一个环境变量；
匿名客户端仍可 `get_state`，但 `chat`/动作会得到 403。详见 [body-mcp/README.md](../body-mcp/README.md)。

## 部署到百度云（实际使用）

```bash
# 1. 文件
scp next/brain-v7/{brain_v7.mjs,task_runner.mjs,skills.mjs,body_client.mjs,mc_memory_store.mjs,package.json} \
    baidu:/opt/mc/brain-v7/
ssh baidu 'ln -sfn /opt/mc/mindcraft/node_modules /opt/mc/brain-v7/node_modules; chown -R mc:mc /opt/mc/brain-v7'

# 2. service
scp next/brain-v7/deploy/mc-brain-v7.service baidu:/etc/systemd/system/
ssh baidu 'systemctl daemon-reload; systemctl enable --now mc-brain-v7; systemctl status mc-brain-v7 --no-pager'

# 3. bridge 指向 38769；如果原 unit 还 Wants=mc-brain.service，先从主 unit 删掉
scp next/brain-v7/deploy/30-bridge-v7.conf baidu:/etc/systemd/system/mc-bridge.service.d/
ssh baidu 'sed -i "s/ mc-brain.service//g" /etc/systemd/system/mc-bridge.service; systemctl daemon-reload; systemctl restart mc-bridge'

# 4. body 关闭小脑/自改（会短暂断开 DaFeiYu）
scp next/brain-v7/deploy/30-body-v7.conf baidu:/etc/systemd/system/mc-body-mcp.service.d/
ssh baidu 'systemctl daemon-reload; systemctl restart mc-body-mcp'
```

`mc-paper.service` 已加 wants，paper 启动时会拉起 body/brain/bridge；paper 重启时 `PartOf` 会停掉它们再随 paper 启动。

## 验收清单

```bash
curl -s http://127.0.0.1:38769/health
curl -s -X POST http://127.0.0.1:38769/say -H 'Content-Type: application/json' \
  -d '{"from":"Steve","message":"你好，报一下状态"}'
curl -s -X POST http://127.0.0.1:38769/goal -H 'Content-Type: application/json' \
  -d '{"goal":"把背包里的圆石存进箱子","owner":"Steve"}'
curl -s http://127.0.0.1:38769/status
tail -f /opt/mc/logs/brain-v7.jsonl
```

2026-12-17 已验证：聊天回复、吃苹果、走到玩家身边、种子/小麦/圆石存箱（含满桶换箱）、游戏内聊天触发、`kill -9` 后续跑、任务替换不串线。

## 已知限制

- 单 active task；新目标替换旧目标（下一步做队列/优先级）。
- 复杂建造还没有 blueprint → skill 序列编译器。
- 记忆是 SQLite + 关键词，没有向量检索。
- body 35 个工具里只把一部分纳入了 planner 白名单。
- 没有 24h 长跑/TPS/内存曲线。

## 回滚

见 `docs/ARCHITECTURE-AUDIT-2026-12-17.md` §8。关键：

```bash
systemctl stop mc-brain-v7 && systemctl disable mc-brain-v7
systemctl enable --now mc-brain          # 旧 brain
# bridge drop-in 改回 38766，或删 30-brain-v7.conf 后 restart mc-bridge
```
