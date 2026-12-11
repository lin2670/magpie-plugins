# Spec: magpie-workbuddy-tools

把 WorkBuddy 桌面客户端的「联网深度搜索」与「网页读取」做成 magpie 工具插件：tool 钩子形态，复用 magpie 已登录的 workbuddy / workbuddy-ai 账号，不声明 provider。

- 日期：2026-12-11
- 状态：已确认实施
- 前置侦察结论见本文「背景与依据」；本 spec 是实施唯一依据，与本文冲突的实现以本文为准。

## 背景与依据（全部真机实测，2026-12-11）

1. **接口**（源：chengguo1/workbuddy-webfetch，`wb_search_gui.py:12-14,107-202`；本机实测复跑通过）：
   - 深度搜索：`POST https://www.workbuddy.{cn,ai}/agenttool/v1/agentic_search`，body `{"query", "search_mode": 2, "stream": true, "biz_via": "public"}`，SSE 返回；`event: done` 的 `data` JSON 里 `synthesis.content` 是最终答案；`tool_result` 事件含进度（tool 名 / status / items_count）。耗时 10-40s。
   - 网页读取：`POST https://www.workbuddy.{cn,ai}/agenttool/v1/webfetch`，body `{"url", "format": "markdown", "prompt", "timeout": 20, "max_length": 100000}`，JSON 返回 `{title, content}`。耗时 0.3-2s。
   - 请求头：webfetch 要桌面 CLI 指纹全套（`X-Wb-Uid`、`X-IDE-Type: workbuddy-desktop`、`X-IDE-Name: WorkBuddy` 等，见下「头模板」）；agentic_search 只需 `Authorization: Bearer` + `Content-Type`。
2. **凭据**：`~/.config/magpie/plugin-auth.json`（OpenCode auth.json 形状）里 `workbuddy`（domain `www.workbuddy.cn`）与 `workbuddy-ai`（domain `www.workbuddy.ai`）两 id 多账号，每条含 `access/refresh/expires/uid/domain`。.cn 4 个、.ai 9 个（本机 2026-12-11）。**插件只读，绝不写**（写回 token 由官方 workbuddy-auth 插件负责）。
3. **计费**：实测 search/webfetch 前后 `POST /billing/meter/get-user-resource-summary` 的 `TotalCredits` 变化 Δ=0.00000——agenttool 免费内置工具，不扣 credits（扣费的是 chat）。但要防御性监控：每次 search 前后各打一次额度快照，落本地状态文件，变化即写明。
4. **风控**：接口是桌面客户端正常功能，`X-Wb-Uid` 只出现在桌面 CLI 的 WebFetch 与 knowledge-search 上（官方插件源码 index.mjs:661-664 注释），指纹与客户端一致。历史教训（403/11140 整号限制、约半小时 200 次触发线）→ 必须按账号节流。一次深度搜索内部产生 ~5 个上游请求，节流按「搜索次数」计。
5. **形态样板**：`@magpie-community/tools-calc`（tool 钩子 + JSON Schema 参数 + 零依赖 + `main: ./index.mjs`）；minimax 的 `createToolRequest`（读 plugin-auth.json 按账号选号 + 401 换号重试一次，index.mjs:1714-1788）。

## 交付物

`packages/workbuddy-tools/`，包名 `magpie-workbuddy-tools`，MIT，AGENTS 风格与 repo 既有包一致：

- `index.mjs` —— 全部逻辑（单文件，目标 ≤700 行）
- `index.test.mjs` —— bun test，打 fake 上游，不触网不读真 token
- `fake.mjs` —— 本地 SSE/JSON fake 服务
- `package.json` —— 照 tools-calc 的形状（`type: module`、`main: ./index.mjs`、keywords 含 `magpie`、`magpie-tools`、`opencode-plugin`）
- `README.md` —— 中文，含能力 / 使用 / 风控与节流说明 / 环境变量

## 工具契约（对 agent 暴露面）

插件导出一个插件函数（magpie 把每个导出函数当插件跑），返回 `{ tool: {...} }`。**不声明 auth/config/provider 钩子**。

### 1. `workbuddy_search`（深度搜索）

| 项 | 值 |
|---|---|
| description | 联网深度搜索（WorkBuddy agent 循环：多轮 websearch + 读页 + 综合）。适合要准确时效答案的问题；耗时 10-60 秒，非快速检索。返回综合答案正文。 |
| args | `query`（string，必填）；`site`（enum `workbuddy`/`workbuddy-ai`，默认 `workbuddy`）；`account`（string，可选，完整账号键如 `workbuddy#xxxxx`）；`timeout_seconds`（integer，默认 120，上限 300） |
| 返回 | 成功：synthesis 正文（string）+ 末尾一行元信息（来源域名统计 / 耗时 / 用了哪个账号键）。失败：结构化错误消息 |

### 2. `workbuddy_fetch`（网页读取）

| 项 | 值 |
|---|---|
| description | 读取一个 http(s) 网页返回清洗后的 Markdown 正文（WorkBuddy 服务端抓取，国内直连、无本机证书问题）。 |
| args | `url`（string，必填，须 http/https）；`prompt`（string，可选，默认「提取并返回该网页的主要正文内容」）；`site`/`account` 同上；`max_length`（integer，默认 50000，上限 100000） |
| 返回 | 成功：`# title` + 正文。失败：HTTP 状态码 + 上游 msg |

### 头模板（从实测脚本原样固化）

- **agentic_search**：`Content-Type: application/json`、`Authorization: Bearer <access>`、`X-Conversation-Request-ID: <随机 hex>`。
- **webfetch**：`Accept`、`Content-Type: application/json;charset=UTF-8`、`X-Requested-With: XMLHttpRequest`、`User-Agent: CodeBuddy/1.0.0`、`Authorization: Bearer <access>`、`X-User-Id`/`X-Wb-Uid: <uid>`、`X-Agent-Intent: craft`、`X-Agent-Runtime: cli`、`X-Product: ""`、`X-IDE-Type: workbuddy-desktop`、`X-IDE-Name: WorkBuddy`、`X-IDE-Version: 1.0.0`、`X-Conversation-ID`/`X-Conversation-Request-ID`/`X-Conversation-Message-ID`（各自随机）。

## 核心机制

### 账号选择（每插件实例共享一个模块级选择器）

1. 读 `<magpie config dir>/plugin-auth.json`（目录来源：插件入口函数第一参数的 `.config` 目录；minimax 样板 `createToolRequest({client, directory})`；拿不到就试 `~/.config/magpie` 与 `$MAGPIE_CONFIG_DIR`，仍拿不到报错提示「先在 magpie 登录 workbuddy」）。
2. 过滤 `domain === "www.workbuddy.cn"`（site=workbuddy）或 `"www.workbuddy.ai"`（site=workbuddy-ai）的条目，剔除 token 已过期（`expires` < now，毫秒）的。
3. 排序稳定化：裸 id（`workbuddy`）优先，其余按 key 字典序（minimax 同款 `belongs` + sort 逻辑）。
4. 指定 `account` 参数时校验属于该 site（前缀匹配），不存在则报错列出可用键。
5. 未指定时按 **最少最近使用** 选号：模块级 Map 记每账号上次使用时间戳（内存即可，进程重启归零），轮询分散压力。首次按排序取第一个。
6. 401/403 时：强制重读 plugin-auth.json（token 可能被官方插件续期过），换下一个可用账号重试一次；全部失败才向 agent 报错。403 且 body 含 `11140` 或 `PermissionDenied` 时，明确提示「该账号疑似被风控限制（整号级），建议去官方 App 检查」。

### 节流（按账号，搜索专用）

- 模块级内存计数：每账号键一个滑动窗口，`workbuddy_search` 每账号每小时最多 `WORKBUDDY_SEARCH_HOURLY`（默认 **6**）次；超限直接报错「该站点全部账号本轮已用尽，N 分钟后重置」，不排队不等待。
- `workbuddy_fetch` 不节流（单次 0.3-2s、行为同普通网页请求），但同一账号并发上限 2（简单信号量）。
- 常量默认值均可环境变量覆盖（见下）。

### 额度快照（防御性，不阻塞）

- 每次 `workbuddy_search` 前后各查一次 `POST /billing/meter/get-user-resource-summary`（头：官方插件 meterAsked 同款），把 `TotalCredits` 与时间戳追加到 `<config>/workbuddy-tools-credits.jsonl`（不存在则建）。查询失败静默跳过（记一行 null）。
- 快照差异非 0 时不阻止调用，只在返回的元信息行写「credits 变化 +Δ」。

### SSE 解析（agentic_search）

- 按 `\n` 分行状态机：`event:` 前缀设当前事件名，`data:` 前缀收集（多个 data 行拼接），空行 = 事件结束。
- `tool_result` 事件的 `tool`/`status`/`items_count` 收进进度摘要（结果里最多带 5 条）。
- `done` 事件的 `synthesis.content` 为最终答案；连接结束无 done 或 synthesis 为空 → 报错「未返回结果（可能超时或问题无结果）」。
- 解析容错：任何事件的 data JSON 解析失败只跳过该事件，不抛错。
- `ctx.abort`（AbortSignal）接到 fetch signal 上。

### 超时

- search：`AbortSignal.timeout(timeout_seconds*1000)` 与 `ctx.abort` 取 `AbortSignal.any`。
- fetch：`timeout_seconds` 默认 30，上限 120；body 里的 `timeout` 字段传 `min(30, timeout_seconds)`。

## 错误与降级

- 所有工具的 execute **绝不 throw**（照 workbuddy-tasks runTool 约定）：catch 后返回 `执行失败：<短消息>`，消息截 300 字符。
- token/access 等敏感值出现在异常消息时用 `redact`（把 Bearer 后面的串换成 `<token>`）。
- 无可用账号（两站点全空 / 全过期）：返回「没有已登录的 WorkBuddy 账号。在 magpie 里登录：magpie plugin login workbuddy」。

## 环境变量

| 变量 | 默认 | 用途 |
|---|---|---|
| `WORKBUDDY_TOOLS_HOURLY` | `6` | 每账号每小时搜索上限 |
| `WORKBUDDY_TOOLS_CN_BASE` | `https://www.workbuddy.cn` | 测试镜像 |
| `WORKBUDDY_TOOLS_AI_BASE` | `https://www.workbuddy.ai` | 测试镜像 |

## 测试要求（bun test，全部打 fake.mjs）

fake.mjs 起一个 Bun.serve：`/agenttool/v1/agentic_search` 回一段手写 SSE（含 iteration / tool_result / synthesis_delta / done）；`/agenttool/v1/webfetch` 回 JSON；`/billing/...` 回 credits。测试至少覆盖：

1. search 正常链路：SSE 全事件 → 返回含 synthesis 正文与元信息。
2. search SSE 中途断连（fake 只发一半）→ 报「未返回结果」类错误，不 throw。
3. fetch 正常 + 401 换号重试：fake 对第一个账号回 401、对第二个回 200 → 返回第二个账号的内容，且账号选择器换过号。
4. 节流：循环调 search 到默认上限 +1 → 第 N+1 次返回限额提示。
5. 账号过滤：token 过期的条目不被选中；指定不存在 account 报错列出可用键。
6. 403/11140 → 错误消息含「风控」提示。
7. 额度快照：credits jsonl 追加两行（before/after），Δ=0。
8. 无 plugin-auth.json / 空 store → 引导登录的错误文案。

测试自己构造临时 plugin-auth.json（fixture 形状同真实，token 用假串），不动真机文件。

## 验收口径（真机，阶段2）

1. `magpie plugin add ./packages/workbuddy-tools` 成功，`magpie plugin list` 出现，无 provider 卡（不显示「未登录」）。
2. `magpie tools` 列出 `workbuddy_search` / `workbuddy_fetch`（在 tools 区）。
3. `magpie tool workbuddy_search --query "..."` 真机返回综合答案；credits 快照文件出现且 Δ=0。
4. `magpie tool workbuddy_fetch --url https://example.com` 返回正文。
5. `magpie library` 里自动出现工具条目；`magpie library mcp agents <name> zcode,dsh,pi,codex,claude,...` 挂载后 `magpie library sync`。
6. zcode 会话里能调到（人工抽查一轮）。

## 边界（明确不做）

- 不写 plugin-auth.json（不续期、不排序、不导入）。
- 不做 provider / 模型 / chat。
- 不做签到、任务、看板（那是 magpie-workbuddy-tasks 的地盘，契约 §0.1 两个 provider id 不碰）。
- 不解验证码、不绕风控；403/11140 只提示不重试。
- 不做队列等待（超限立即返回，agent 自己决定）。
