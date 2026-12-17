# body hot-load plugins — vanilla action gaps

这些插件补的是 body 核心 35 个 MCP 工具没有覆盖的原版动作。它们和
`/opt/mc/mindcraft/plugins/library/` 里的现有插件同契约：

```js
export const meta = { name, version, description, params };
export async function run(bot, params = {}, ctx = {}) {
    // bot = mineflayer bot；ctx.signal 可中止；返回一句简体中文结果
    return '结果';
}
```

- `registry.json` 是本目录的注册片段。部署时把插件文件与条目合并到
  body 的 `plugins/library/registry.json`，`use_plugin` 会按需 `import()` 热加载，
  不需要重启 body。
- 插件只做纯生存动作，不调用命令、RCON、`/give`、`/setblock`。
- 所有失败都要返回中文原因，不抛异常；需要 GUI 的动作在版本不支持时明确说
  「当前 mineflayer 版本不支持」，不能假装成功。

## 插件清单

| name | 覆盖动作 | 关键参数 |
| :--- | :--- | :--- |
| `fish` | 钓鱼：抛竿、等待上钩、收竿、重抛 | `{count, radius}` |
| `station` | 附魔台/铁砧/酿造台/切石机/锻造台/砂轮/织布机/制图台/高炉/烟熏炉/药水 | `{kind, action, ...}` |
| `shoot` | 弓/弩射击、三叉戟投掷、盾牌格挡 | `{action, target, weapon, count, duration_ms}` |
| `container` | 潜影盒/末影箱/漏斗/投掷器/发射器/箱子/木桶存取与分类 | `{kind, action, item, count, x,y,z}` |
| `vehicle` | 船/矿车/马/猪/炽足兽的放置、上载具、短途驾驶、下马 | `{kind, action, x,y,z}` |
| `portal` | 走进下界门/末地门并等待维度切换 | `{kind, x,y,z}` |

## 部署记录

2026-12-17 23:11 已部署到百度机：6 个插件文件复制到
`/opt/mc/mindcraft/plugins/library/`，registry 合并为 10 个插件（保留原有 4 个），
body 未重启，`/plugins` 已能看到全部 10 个；插件模块在服务器环境 `import()` 通过。
备份：`registry.json.bak-20261217-231003`。

以下命令保留作回滚/复现参考。

```bash
# 1. 复制插件文件（不要覆盖服务器现有 registry）
scp next/body-mcp/plugins/library/{fish,station,shoot,container,vehicle,portal}.mjs \
    baidu:/opt/mc/mindcraft/plugins/library/

# 2. 在服务器合并 registry 片段（保留现有 3 个插件）
ssh baidu 'node -e "
const fs=require(\"fs\");
const p=\"/opt/mc/mindcraft/plugins/library/registry.json\";
const cur=JSON.parse(fs.readFileSync(p,\"utf8\"));
const add=JSON.parse(fs.readFileSync(\"/tmp/registry.fragment.json\",\"utf8\"));
fs.writeFileSync(p, JSON.stringify({...cur,...add},null,2));
"'

# 3. 热加载验证（不重启 body）
curl -s -X POST http://127.0.0.1:38765/mcp ...   # 或让 brain 调 use_plugin
```

部署前先在本地跑 `node --test test/plugin_*.test.mjs`；部署后用真实 body 逐个
`list_plugins` + 一次小动作验证。GUI 类（`station`）依赖 mineflayer 版本的
window API，必须实机验证，不能只凭单测。
