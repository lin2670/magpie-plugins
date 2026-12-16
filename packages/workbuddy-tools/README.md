# magpie-workbuddy-tools

WorkBuddy 桌面客户端的「联网深度搜索」与「网页读取」，做成 magpie 的工具插件（tool 钩子，走 magpie 的 MCP `/mcp/magpie/tools`），给每个 agent 用。

复用 magpie 里已登录的 `workbuddy` / `workbuddy-ai`（官方 `workbuddy-auth` 插件登录的账号）：本插件**只读** `plugin-auth.json`，不导出 provider、auth、config 钩子，也不续期 token。

## 安装

```
magpie plugin add ./packages/workbuddy-tools
magpie tools            # 应列出 workbuddy_search / workbuddy_fetch / workbuddy_search_web
```

前置：先在 magpie 里登录过 WorkBuddy：`magpie plugin login workbuddy`（国际站是 `workbuddy-ai`）。

## 能力

| 工具 | 做什么 | 上游 | 耗时 |
|---|---|---|---|
| `workbuddy_search` | 深度搜索：WorkBuddy 的 agent 循环（多轮 websearch + 读页 + 综合），返回最终答案正文 | `POST {site}/agenttool/v1/agentic_search`，SSE | 10-60 秒 |
| `workbuddy_fetch` | 读一个 http(s) 网页，返回服务端清洗后的 Markdown 正文（国内直连，不吃本机证书问题） | `POST {site}/agenttool/v1/webfetch`，JSON | 0.3-2 秒 |
| `workbuddy_search_web` | 常规网页搜索：薄封装 Magpie 宿主 `web_search`，返回带 URL 和摘要的结果列表 | Magpie MCP `/mcp/magpie/web-search` | 2-8 秒 |

`workbuddy_search` 返回的格式：综合答案正文，然后一行分隔线，再一行元信息（进度 / 站点 / 耗时 / 用了哪个账号键 / credits 变化）。`workbuddy_fetch` 返回 `# 标题` + 正文；没有标题时只有正文。

`workbuddy_search_web` 返回宿主 `web_search` 的原始文本结果（编号、标题、URL、摘要），适合快速检索；需要多轮读页和综合答案时使用 `workbuddy_search`。

### 参数

`workbuddy_search`

| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `query` | string | 必填 | 要搜索的问题 |
| `site` | `workbuddy` \| `workbuddy-ai` | `workbuddy` | 国内站 / 国际站 |
| `account` | string | 自动选号 | 完整账号键，如 `workbuddy#abc123` |
| `timeout_seconds` | integer | 120 | 上限 300 |

`workbuddy_fetch`

| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `url` | string | 必填 | 须 http/https |
| `prompt` | string | 提取并返回该网页的主要正文内容 | 抓取意图 |
| `site` / `account` | 同上 | | |
| `max_length` | integer | 50000 | 正文上限，最多 100000 |
| `timeout_seconds` | integer | 30 | 上限 120；body 里的 `timeout` 传 `min(30, timeout_seconds)` |

`workbuddy_search_web`

| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `query` | string | 必填 | 搜索词 |
| `count` | integer | 6 | 返回结果数，1-20 |
| `allowed_domains` / `blocked_domains` | string[] | 无 | 只保留 / 排除指定域名 |
| `recency_days` | integer | 无 | 只返回最近 N 天的页面 |
| `images` | boolean | false | 搜索图片 |
| `search_context_size` | `low` / `medium` / `high` | 宿主默认 | 每个页面返回的上下文量 |
| `timeout_seconds` | integer | 120 | 上限 120 |

`workbuddy_search_web` 默认连接 `http://127.0.0.1:3425/mcp/magpie/web-search`；可用环境变量 `WORKBUDDY_TOOLS_WEB_SEARCH_URL` 覆盖（测试镜像）。

## 风控与节流

这两个接口是 WorkBuddy 桌面客户端自己的功能，请求头按客户端原样固化（`workbuddy_fetch` 带桌面 CLI 全套指纹：`X-Wb-Uid`、`X-IDE-Type: workbuddy-desktop` 等；`agentic_search` 只带 Bearer）。即便如此，实测教训是一次深度搜索内部约 5 个上游请求，半小时内约 200 次会触发 403 / 11140 的整号限制，所以：

- **搜索按账号节流**：每个账号每小时最多 6 次搜索（一次搜索算 1 次，不按内部请求数算）。超限直接返回「该站点全部账号本轮已用尽，N 分钟后重置」，不排队、不等待，由 agent 自己决定怎么办。
- **选号**：同一插件实例内按「最少最近使用」轮询，把压力摊到多账号；首次按稳定排序取第一个（裸 id `workbuddy` 优先，其余按键字典序）。选号与节流时间戳只在内存里，magpie 重启即归零。
- **401 / 403 换号**：先强制重读 `plugin-auth.json`（官方插件可能刚续过期），再换下一个可用账号重试**一次**；全部失败才报错。403 且 body 含 `11140` 或 `PermissionDenied` 时，提示「该账号疑似被风控限制（整号级），建议去官方 App 检查」——**只提示，不重试、不绕**。
- **网页读取不节流**（单次 0.3-2 秒，行为同普通网页请求），但同一账号并发上限 2。
- 不写 `plugin-auth.json`（不续期、不排序、不导入），不解验证码，不绕风控。

## 额度快照（防御性）

agenttool 上的 search / webfetch 实测不扣 credits（扣费的是 chat）。为防上游口径变化，每次 `workbuddy_search` 前后各查一次 `POST /billing/meter/get-user-resource-summary`，把 `TotalCredits` 与时间追加到 `<magpie 配置目录>/workbuddy-tools-credits.jsonl`（一行一条：`{at, site, account, credits}`）。查询失败也记一行、`credits` 为 `null`，静默跳过，**永远不阻塞搜索**。前后差值非 0 时只在元信息行写「credits 变化 +Δ」。

## 环境变量

| 变量 | 默认 | 用途 |
|---|---|---|
| `WORKBUDDY_TOOLS_HOURLY` | `6` | 每账号每小时搜索上限（旧名 `WORKBUDDY_SEARCH_HOURLY` 也认） |
| `WORKBUDDY_TOOLS_CN_BASE` | `https://www.workbuddy.cn` | 国内站基址（测试指向 fake） |
| `WORKBUDDY_TOOLS_AI_BASE` | `https://www.workbuddy.ai` | 国际站基址（测试指向 fake） |

magpie 配置目录的来源依次是：插件入参里的配置目录 → `MAGPIE_CONFIG_DIR` → `XDG_CONFIG_HOME` → `~/.config/magpie`。

## 错误处理

工具的 `execute` **绝不 throw**，一切失败都折成 `执行失败：<短消息>`（消息截 300 字符，`Bearer` 后的 token 打码成 `<token>`）。典型消息：

| 场景 | 消息 |
|---|---|
| 没有可用账号 | 没有已登录的 WorkBuddy 账号。在 magpie 里登录：magpie plugin login workbuddy |
| 站点额度用尽 | 该站点全部账号本轮已用尽，N 分钟后重置 |
| 流断了 / 没答案 | 未返回结果（可能超时或问题无结果） |
| 账号被风控 | 深度搜索失败：HTTP 403 …；该账号疑似被风控限制（整号级），建议去官方 App 检查 |
| 指定账号不存在 | 账号 `workbuddy#xxx` 不存在（可用：workbuddy, workbuddy#…） |

## 测试

```
bun test
```

测试全部打 `fake.mjs`（`Bun.serve` 起本地 SSE / JSON / 计费 fake），并在临时目录里现造 `plugin-auth.json`（假 token）；不触网，不读写真实 `~/.config/magpie`。

## 许可

MIT。
