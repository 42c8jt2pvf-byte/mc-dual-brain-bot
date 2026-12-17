# 多服务器 / 多实例链路（Fleet）

2026-12-18。目标：几十个大肥鱼分别进入不同 MC 服务器做测试/交互；
**每个服务器完全隔离，插件代码共用，聊天/记忆/身体不串。**

## 1. 当前链路（单实例）

```
MC server A
  ↕ Mineflayer
body-mcp (38765, one bot)
  ↕ MCP / SSE
brain-v7 (38769: Dialogue + TaskRunner + 160 skills + plugin router)
  ├─ state/brain-v7/task.json
  ├─ memory/mc_memory.db
  └─ plugins/library (hot-load, shared on this host)
```

单实例的边界是清楚的：body 只连一个服，brain 只订阅这个 body 的 SSE，
`BodyBus` 单写者，记忆/checkpoint 在自己的 state 目录。

## 2. 扩到多服时的四个真问题

### 2.1 硬编码路径会串服

`body-mcp/server.mjs` 目前写死：

- `PLUGIN_LIB_DIR = /opt/mc/mindcraft/plugins/library`
- `CHEST_LEDGER_FILE = /opt/mc/logs/known_chests.json`
- forge 的 Claude 路径/工作目录

如果同一台机起两个 body，它们会共写同一个箱子账本和插件 registry，
A 服的箱子会被 B 服的大脑当成自己的。**不能只改端口就复制实例。**

### 2.2 `registry.json` 是共享可变状态

插件代码可以共用，但 registry 是“这个实例装了哪些插件、版本多少”的写状态。
几十个实例同时 forge 会互相覆盖。正确做法：

- 共享插件库只读（代码/版本/校验和）；
- 每实例一份自己的 registry + hot-load 结果；
- forge 先写“候选区”，通过校验后由发布器升版，再通知实例拉取；
- 绝不让两个 body 直接写同一个 registry。

### 2.3 聊天与身体必须按服隔离

每个 body 只连一个 MC 服；每个 brain 只订阅自己的 body SSE。
不设“全局聊天总线”，否则 A 服玩家说话，B 服的大肥鱼会回答。
QQ/控制台按 `instance_id` 路由，不能只按“大肥鱼”这个名字。

### 2.4 容量与模型并发

单实例实测：body 约 110–150 MB，brain 约 110–180 MB。
百度机是 **2 vCPU / 3 GB**，现在单实例已接近满内存，**不可能在本机跑几十个**。

粗算：

| 实例数 | body+brain 内存 | 建议主机 |
| ---: | ---: | --- |
| 2–3 | 0.5–0.9 GB | 当前 3 GB 机（只做验证） |
| 10 | 2.5–3.5 GB | 8 GB / 4 vCPU |
| 30 | 7–10 GB | 16–32 GB / 8 vCPU，分 2–3 台 |
| 50+ | 12–18 GB | 多台 + 集中控制面 |

模型侧：每个 brain 同时只允许 1 个 planner 调用；Fleet 级加 token/并发配额，
否则几十个 planner 会把网关打满。

## 3. 推荐拓扑

```
                 fleet-controller (一台小机/本机)
                 ├─ instances.json（id/server/账号/端口/状态目录）
                 ├─ 健康检查 + 重启 + 日志索引
                 ├─ 插件发布器（共享库只读 + 版本/校验和）
                 └─ 聊天路由（按 instance_id，不按名字）

   host-1 / container 1                host-2 / container 2
   ┌──────────────────────┐           ┌──────────────────────┐
   │ body-mcp (bot-01)    │           │ body-mcp (bot-11)    │
   │ brain-v7 (bot-01)    │           │ brain-v7 (bot-11)    │
   │ state/ memory/ logs/ │           │ state/ memory/ logs/ │
   │ plugins/ (实例副本)   │           │ plugins/ (实例副本)   │
   └──────────┬───────────┘           └──────────┬───────────┘
              │ MC server A                       │ MC server B
```

每个实例一个容器（或 systemd 模板 unit），只挂载：

- 自己的 `state/`、`memory/`、`logs/`、`plugins/`；
- 共享插件代码只读挂载；
- 不挂别的实例目录，不挂 Paper 目录。

## 4. 实例契约

`next/fleet/fleet.example.json`：

```json
{
  "root": "/srv/mc-fleet",
  "sharedPlugins": "/srv/mc-fleet/shared/plugins",
  "instances": [
    {
      "id": "dfy-01",
      "username": "DaFeiYu01",
      "server": { "host": "mc-a.example.com", "port": 25565, "version": "1.21.6" }
    }
  ]
}
```

生成的环境变量（每实例独立）：

```
MC_HOST / MC_PORT / MC_VERSION / MC_USERNAME
MCP_HTTP_PORT              # body
BODY_MCP_URL               # brain -> 自己的 body
BRAIN_HTTP_PORT
BRAIN_STATE_DIR            # <root>/<id>/state
MC_MEMORY_DIR              # <root>/<id>/memory
BRAIN_LOG                  # <root>/<id>/logs/brain.jsonl
BODY_WRITER_TOKEN          # 每实例唯一，不共享
```

`node next/fleet/plan.mjs --check fleet.json` 会拒绝：

- 重复 id / 重复 username；
- 同一服务器上同一账号重复登录；
- 端口冲突 / 端口越界；
- 实例目录逃出 root。

`--emit <dir>` 会生成每实例的 `instance.env` 和一份 `plan.json`，供
systemd/容器编排使用（不生成密钥）。

## 5. 上线顺序（必须先过本地聊天验收）

1. **本地聊天验收**：`npm run conformance`，14/14；新增实例配置后重跑。
2. **单服 canary**：只加 `dfy-01`，观察 30 分钟：健康、任务完成率、聊天误触发、
   内存、模型调用数。
3. **同服第二只**：验证两个 brain 的聊天/任务不串（不同 username、不同 state）。
4. **跨服第二台**：验证 A 服聊天不会被 B 服回答；插件代码共用、registry 隔离。
5. 通过后再按 5→10→30 扩容；每次扩容前跑一遍 conformance + 端口/路径校验。

## 6. 不能对外说的话

- 现在没有“几十个实例”的现成编排；只有单实例生产 + 本文件的设计。
- 没有容器化/隔离的实测；当前百度机 3 GB 跑不了几十个。
- 插件“通用”指代码/版本共用，不是 registry/运行态共用；后者必须隔离。
- 聊天验收目前是 fake body/model 的 14 项，不等于真实服务器玩家行为的全部。
