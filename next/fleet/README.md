# fleet — 多服务器实例规划器

这不是一个能直接启动几十只 bot 的 supervisor，而是**启动前的隔离校验器**：
读 fleet manifest，检查 id/账号/端口/目录冲突，生成每实例的 env 文件。

完整设计与容量估算见 [../../docs/FLEET-MULTI-SERVER.md](../../docs/FLEET-MULTI-SERVER.md)。

## 用法

```bash
node next/fleet/plan.mjs next/fleet/fleet.example.json --check
node next/fleet/plan.mjs my-fleet.json --emit /srv/mc-fleet/env
node --test next/fleet/test/plan.test.mjs
```

`--emit` 生成：

```
<srv>/<id>/instance.env
<plan.json>
```

`BODY_WRITER_TOKEN` 故意留空，由 secret store 注入，不写进仓库或 plan 输出。

## 校验项

- id 合法且唯一（同时防止 `../evil` 逃出 root）
- username 唯一
- 同一 `host:port` 不允许同一 username 重复登录
- body/brain 端口互不冲突且在 1024–65535
- 实例目录必须在 root 下

## 还缺什么

- 真正的 supervisor/容器编排（一个实例一个容器，挂自己的 state/memory/logs/plugins）；
- 共享插件库只读 + 每实例 registry 覆盖；
- forge 发布器（候选区 → 校验 → 升版 → 通知实例）；
- 按 instance_id 的聊天路由与健康聚合。

在这些补齐前，不要直接复制 systemd unit 起几十个实例。
