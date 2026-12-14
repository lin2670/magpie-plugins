# magpie-catpaw-auth

妙手（CatPaw，美团 `ai.catpaw.meituan.com`）的 magpie provider 插件：登录、模型清单、聊天转发、余额查询。

0.3.0 起支持**工具调用与续接、图片输入、跨请求会话复用**。会话状态机的协议事实整理自 aimod-cc/agent2api（MIT），在本包内按 magpie 插件接口重新实现；请求形态沿用 2026-10-09 抓包验证过的 `catpaw-proxy.mjs`。协议细节见 `docs/specs/2026-12-12-catpaw-upstream-*.md`。

> **0.3.1 修复（2026-12-14）**：会话注册表丢失（插件重启、进程切换等）后收到工具结果时，不再把以 `tool` 结尾的全量历史直接发给 `round`；会补一条明确的 user 继续提示，真实上游已验证可继续回答。

> **真机验证（2026-12-12）**：通过 magpie 网关实测——工具调用与结果续接、流式对话、32×32 纯色图（红/蓝）识别、`x-session-id` 会话记忆均通过。终态上报与停止生成未单独验证。

## 安装（本地自用）

```
magpie plugin add ./packages/catpaw-auth
magpie plugin login catpaw     # 选「网页登录」/「妙手桌面端登录态」/「手动粘贴 token」
```

## 能力

- **登录**：`网页登录`（无需妙手桌面端、无需 agent2api：插件问 `login-config` 取官方登录页，浏览器完成登录后插件按官方客户端同款 **poll-token 兜底通道**每秒轮询 `?sid` 直接拿 token——服务端对服务端，无监听端口、不受浏览器 PNA 拦截；再问一次 `current-user` 补 uid/昵称，失败不影响登录。登录完成时浏览器会跳到 `127.0.0.1:9` 的打不开页面，**属预期行为**：token 走的是后台轮询通道，不依赖浏览器跳转成功）、`妙手桌面端登录态`（每次请求前实时读 `~/.meituan-catpaw/auth.json`，mtime 缓存 5 分钟内；重开妙手即自动刷新）或 `手动粘贴 token`。
- **凭据归属（0.2.3 修复）**：只有 `妙手桌面端登录态` 的凭据存在客户端 auth.json 里；`网页登录` / `手动粘贴` 的账号**始终花自己存的 token**（0.2.2 及以前 `source === "manual"` 门会让网页登录回落读 auth.json——文件不存在时每请求必 401，token 明明有效也被 magpie 标成已退出登录）。
- **无续期接口**：token 过期后 401，网页登录的重新发起一次即可；桌面端登录态则在妙手里重新登录（下一请求自动读新 token）。
- **导入登录文件**：粘贴妙手 `auth.json` 的全文，或只含 `token` 的 JSON。只接受 `passport` 登录类型，其它类型会说明原因。
- **聊天**：`round → event(running) → turn(SSE) → 终态事件`。上游 SSE 帧为累积式，插件做差分转 OpenAI delta（`content` + `reasoning_content`），流式与非流式都支持；`message.finished` 只表示消息完成，流会一直读到上游关闭。
  - **工具调用**：`tools` 转成上游的 `toolConfigs`，`tool_choice` 支持 `auto` / `none` / `required` / 指定函数。上游的工具帧转成 OpenAI 的 `tool_calls` 增量，`finish_reason` 为 `tool_calls`。
  - **工具续接**：历史末尾是工具结果、且对应的调用由本插件发起时，只向上游补发一条 `turn`（不新建会话、不重复 `running`）。插件重启后找不到原会话，则带全量历史新建。
  - **图片输入**：`image_url` 块，支持 png / jpeg / gif / webp / bmp 的 data URI 和 http(s) 地址，单条上限 8MB。**不压缩**：当前运行环境没有图片编解码能力，大图按原样发送。
  - **会话复用**：请求带 `x-session-id` 时，同一账号、同一模型且历史与上次衔接的请求只提交新增消息。换账号、换模型或历史被改动都会新建会话；上游报「会话执行中」时作废重建一次。
- **模型**：静态表（妙手桌面端的 8 个模型）加上账号自己的在线目录（`POST /api/agent/maas/model-types`，缓存 15 分钟，按账号区分）。目录读取失败时保留原有列表。纯数字的模型名直接作为上游模型编号使用。
- **余额（usage）**：`GET https://catx.nocode.cn/api/gateway/credit/balance`，鉴权头是 **`X-Auth-Token: <auth.json 的 accessToken>`**。
  - ⚠️ 这个接口与聊天网关**不是同一个鉴权头**：它只认 `X-Auth-Token`，把聊天用的 `Cookie: X-Passport-Token` 发到这里会稳定 401（body `code 4010 "Authentication token is required"`）。发错头的后果不只是余额查不到 —— magpie 把 usage 的 401 当作「登录态失效」，账号卡片会显示「已退出登录」，直到手动重新登录。响应形态 `{code, message, data:{availableCredits, userPlan}}`。
  - 读成功后**不带 `signIn` 字段**：magpie 以此把「已退出登录」的标记撤掉（带 `kept` 会保留标记，一次瞬时 401 就会永久显示未登录）。
  - 套餐到期时间以 `expiresAt`（ISO 时间）报告，上游给的北京时间会换算成 UTC；到期时间无法解析时不输出该字段。自动续费只有在上游明确给出布尔值时才以 `renews` 报告。
- **无签到**：CatPaw 没有每日签到活动（agent2api 与逆向均确认）。

## 协议细节（来自 catpaw-proxy.mjs 实测）

- 必须头：`m-appkey: com.sankuai.mcopilot.cli`、`source: CatX`（请求体内）、`x-agent-version: 1.2.0-beta.6`、`Cookie: X-Passport-Token=...`；账号有 uid 时另带 `user-uid`。
- **注意**：上表是**聊天网关**（`ai.catpaw.meituan.com`）的头；**余额接口**（`catx.nocode.cn`）改用 `X-Auth-Token`（见上）。
- turn SSE 总超时：15 分钟（参照实现 `SSE_TIMEOUT_MS`，插件同值——带工具循环的长回答全程在推流，更短会把长回答掐断；README 旧版写 120s 是 catpaw-proxy.mjs 早期实测口径，已废弃）
- `mode=CATX_APP` 时全部模型可用；`mode=CLI` 只有小部分
- **两套客户端标识**：上面这组来自 2026-10-09 的抓包，是插件 0.3.0 之前验证过的。参照实现 agent2api 发的是另一组（`m-appkey: fe_com.sankuai.catpaw.external.front`、`x-agent-version: 1.0.1`）。两套来源不同，哪一套现在仍被上游接受只能真机判断。设置 `CATPAW_CLIENT_IDENTITY=reference` 可切到参照那一组。

## 环境变量

| 变量 | 默认 |
|---|---|
| `CATPAW_AUTH_PATH` | `~/.meituan-catpaw/auth.json`（妙手桌面端登录态） |
| `CATPAW_BALANCE_URL` | `https://catx.nocode.cn/api/gateway/credit/balance`（余额接口，测试用） |
| `CATPAW_PASSPORT_BASE` | `https://catx.nocode.cn`（网页登录的 passport 域，测试用） |
| `CATPAW_CLIENT_IDENTITY` | 不设置时用 2026-10-09 抓包的客户端标识；设为 `reference` 时用 agent2api 参照实现的那一组 |

## 测试

```
cd packages/catpaw-auth && bun test
```

测试打到本地 fake 上游（`fake.mjs`），不触网、不使用真实 token。

## 许可

MIT。请求形态移植自 catpaw-proxy.mjs（安安 2026-10-09 实测验证）；会话状态机的协议事实整理自 aimod-cc/agent2api（MIT），代码在本包内重新实现。
