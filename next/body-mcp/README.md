# body-mcp — DaFeiYu 的身体层

这是线上 `/opt/mc/body-mcp/server.mjs` 的版本化副本。它只做三件事：

1. 用 Mineflayer 维持一个长期在线的 MC 连接（Paper 1.21.6，offline auth）。
2. 把身体能力暴露成 MCP tools（移动、采集、存取、熔炼、战斗、聊天、状态）。
3. 把世界事件通过 SSE（`/events`）推给大脑：chat / death / spawn / hurt。

大脑不直接碰 Mineflayer；它只通过 `POST /mcp` 调工具、`GET /state` 读快照、`GET /events` 订阅事件。

## 端点

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/health` | 连接状态与 RSS |
| GET | `/state` | 结构化世界/背包/附近实体快照 |
| GET | `/events` | SSE：`hello` / `spawn` / `chat` / `death` / `hurt` |
| POST | `/mcp` | JSON-RPC 2.0：`initialize` / `tools/list` / `tools/call` |

## 单写入者令牌（必须）

历史上 body 只监听 `127.0.0.1`，但本机 SSH 隧道、旧 brain、测试脚本都能连进来。
结果是一个身体同时被两个大脑驱动：两边都收 `chat` 事件、都发游戏聊天，玩家会看到
同一句话被回两次，甚至两条互相矛盾的回复。

现在 body 支持 `BODY_WRITER_TOKEN`：

- 未设置：保持旧的宽松行为（只适合单机调试）。
- 设置后：`get_state` / `scan_area` / `get_terrain_map` / `list_plugins` 仍可匿名读；
  `chat` 和所有动作工具必须带 `x-writer-token` 头，否则 HTTP 403。
- 大脑 `BodyClient` 会自动从同名环境变量读取并带上该头。

部署时两个 unit 都要加载同一个 env 文件：

```bash
# /etc/mc-body-writer.env  (root:mc 0640)
BODY_WRITER_TOKEN=<openssl rand -hex 24>

# 两个 drop-in 都放同一行
[Service]
EnvironmentFile=/etc/mc-body-writer.env
```

对应 drop-in 见 `../brain-v7/deploy/40-writer-token.conf`。

## 自修改 / 写插件（已按 owner 明确授权开启）

生产 unit 已加载 `deploy/50-self-modify.conf`：`ALLOW_SELF_MODIFY=1`。
这放开两个工具：

- `forge_plugin(plugin_name, requirement)`：派无头 Claude Code 在
  `/opt/mc/mindcraft/plugins/library/` 写一个纯生存插件，`node --check` 后热加载。
- `request_claude_fix(symptom)`：派 `mc_watchdog.py --manual-fix` 审计并最小修复
  body/插件；有备份、语法门禁、15 分钟冷却，失败会回滚。

`DISABLE_CEREBELLUM` 仍保持 `1`：小脑不是权限问题，它是第二个写入者，会和大脑抢身体。

回滚：删掉 drop-in，`daemon-reload` 后重启 body；插件库备份在 `/opt/mc/backups/`。
2026-12-17 实测：无头 Claude 在约 3 分钟内写出并热加载 `self_test_probe`，
`use_plugin` 返回“自检通过：self-test plugin ok”。

## 关键工具语义

- `go_to_surface`：沿当前水柱上浮到露天位置；不会再假装“到地表”。
- `go_to_land`：从水里脱困，扫描最近的干燥可站立陆地并走过去；找不到则原地向上游。
- `clear_furnace`：可传 `x/y/z` 精确指定炉子；返回成品/输入/燃料三个槽位。
  不传坐标时才找最近熔炉。指定坐标不是熔炉会直接报错，不会静默换炉。
- `smelt_item`：放入原料后立即返回；成品要由 `clear_furnace` 取。大脑的 `smelt`
  技能会轮询到本次请求的数量全部产出或超时。
- `chat`：发公屏；纯生存模式禁止斜杠命令。

## 部署

```bash
scp next/body-mcp/server.mjs baidu:/opt/mc/body-mcp/
ssh baidu 'chown mc:mc /opt/mc/body-mcp/server.mjs; systemctl restart mc-body-mcp'
```

依赖来自 `/opt/mc/mindcraft/node_modules`（unit 里 `NODE_PATH` 已指向它）。
`DISABLE_CEREBELLUM=1`、`ALLOW_SELF_MODIFY=0` 是生产默认值，不要随手打开。
