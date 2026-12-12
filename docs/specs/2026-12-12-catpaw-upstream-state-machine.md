# CatPaw 上游会话状态机与传输层协议事实

> 状态：协议事实整理（来源 agent2api e8a9d57，MIT）；已在 `catpaw-auth` 0.3.0 实现。2026-12-12 真机验证了工具调用与续接、流式、图片输入、会话记忆；终态上报与停止生成未单独真机验证。整理日期 2026-12-12。

路径约定：下文 `文件:行号` 均相对于参照实现的 `server/src/server/` 目录。`已核实` 表示读过对应代码；`推断` 会单独标注；没有代码依据的写「未找到」。

## A. HTTP 端点表

会话端点的 host 默认是 `https://ai.catpaw.meituan.com`，可由环境变量 `CATPAW_UPSTREAM_BASE_URL` 覆盖，覆盖值会 trim 并去掉末尾 `/`。

| 端点 | 方法 | 完整路径 | host | 额外请求头 | 总超时 |
|---|---|---|---|---|---|
| round | POST | `/api/agent/conversation/round` | `ai.catpaw.meituan.com` | `Accept: application/json`，其余见公共头 | `30_000ms` |
| event | POST | `/api/agent/conversation/event` | 同上 | `Accept: application/json`，其余见公共头 | `30_000ms` |
| turn | POST | `/api/agent/conversation/turn` | 同上 | `Accept: text/event-stream`，其余见公共头 | `15 * 60 * 1000ms` |
| turn/stop | POST | `/api/agent/conversation/turn/stop` | 同上 | `Accept: application/json`，其余见公共头 | `3_000ms` |
| login-config | GET | `/api/gateway/passport/login-config` | `catx.nocode.cn` | `Accept: application/json` | `10_000ms` |
| poll-token | GET | `/api/gateway/passport/poll-token?sid=<sid>` | `catx.nocode.cn` | `Accept: application/json` | `5_000ms` |
| current-user | GET | `/api/gateway/passport/current-user` | `catx.nocode.cn` | `Accept: application/json`、`X-Auth-Token: <token>` | `10_000ms` |

证据：会话 host 与覆盖规则见 `core/providers/catpaw/mod.rs:81`、`core/providers/catpaw/credentials.rs:92`；round 路径见 `core/providers/catpaw/conversation.rs:562-568`；event 见 `core/providers/catpaw/upstream_http.rs:180-195`；turn 见 `core/providers/catpaw/upstream_http.rs:265-280`；turn/stop 见 `core/providers/catpaw/upstream_http.rs:237-251`；登录三个常量见 `core/login/catpaw.rs:66`、`core/login/catpaw.rs:69`、`core/login/catpaw.rs:72`、`core/login/catpaw.rs:75`；超时常量见 `core/providers/catpaw/upstream_http.rs:38`、`core/providers/catpaw/upstream_http.rs:41`、`core/providers/catpaw/upstream_http.rs:48`、`core/login/catpaw.rs:84`、`core/login/catpaw.rs:88`。

公共会话请求头（round / event / turn / turn/stop 共用）：

| 头名 | 取值来源 |
|---|---|
| `Accept` | 调用点传 `application/json` 或 `text/event-stream` |
| `Content-Type` | 固定 `application/json` |
| `M-TRACEID` | 每次请求新生成 UUID，并删掉 `-` |
| `M-APPKEY` | 固定 `fe_com.sankuai.catpaw.external.front` |
| `gray-set` | 固定 `new-agent-sdk` |
| `enableHeartBeat` | 固定 `true` |
| `X-Agent-Version` | 固定 `1.0.1` |
| `Cookie` | 仅当 token trim 后非空：`X-Passport-Token=<token.trim()>` |
| `user-uid` | 仅当 uid trim 后非空：`uid.trim()` |

证据：`core/providers/catpaw/upstream_http.rs:54-78`；常量见 `core/providers/catpaw/mod.rs:92-99`。客户端的 `authorization` / `cookie` 不透传，见 `core/providers/catpaw/upstream_http.rs:50-53`。

补充：

- `post_json` 用 `.timeout(Duration::from_millis(timeout_ms))` 设总超时；turn 单独用 `SSE_TIMEOUT_MS`，见 `core/providers/catpaw/upstream_http.rs:113-116`、`core/providers/catpaw/upstream_http.rs:274-277`。
- 传输层另有全局 connect/read 后备：默认 connect 30 秒，read 取 headers 与 stream_idle 的较大者，默认 300 秒；见 `core/egress.rs:198-204`、`config/types.rs:685-691`、`config/types.rs:745-757`。这里的 read 是逐次读取后备，不等于端点总超时。
- 登录入口 `loginEntryUrl` 由 `login-config` 返回，后端只把它拼上 query 后交给浏览器；后端没有直接请求 `login-entry` 的代码，见 `core/login/catpaw.rs:5-13`、`core/login/catpaw.rs:103-108`。
- 本地回调 `POST /api/session/login/catpaw-callback` 挂在本网关 `127.0.0.1:<gateway_port>`，见 `core/login/catpaw.rs:81`、`api/session.rs:353-355`、`http.rs:109-112`。它是入站请求，没有出站超时。

## B. round 请求体

`round` 的 body 由 `submit_round` 逐字段插入；消息数组来自 `decision.round_messages`。

| 字段 | 类型 | 取值 / 常量 | 证据 |
|---|---|---|---|
| `conversationId` | string | 判定阶段生成的 UUID；复用会话时为记录的 id | `core/providers/catpaw/conversation.rs:520` |
| `source` | string | 固定 `CatX` | `core/providers/catpaw/conversation.rs:521`、`core/providers/catpaw/mod.rs:85` |
| `messages` | array | 全量或增量消息数组 | `core/providers/catpaw/conversation.rs:522` |
| `modelType` | number | 解析后的上游数字模型 ID | `core/providers/catpaw/conversation.rs:523`、`core/providers/catpaw/models.rs:237-286` |
| `mode` | string | 固定 `CATX_APP` | `core/providers/catpaw/conversation.rs:524`、`core/providers/catpaw/mod.rs:88` |
| `permissionMode` | string | 固定 `unsafeBypassPermissions` | `core/providers/catpaw/conversation.rs:82`、`core/providers/catpaw/conversation.rs:525` |
| `toolVersion` | string | 固定 `2.0.2` | `core/providers/catpaw/conversation.rs:526`、`core/providers/catpaw/mod.rs:92` |
| `systemPromptContext` | object，可选 | `{ "systemPromptOverride": <string> }` | `core/providers/catpaw/conversation.rs:527-532` |
| `rulesMessage` | string，可选 | `developer` 消息抽出的文本 | `core/providers/catpaw/conversation.rs:533-535` |
| `requestContext` | object，可选 | 见下方嵌套字段 | `core/providers/catpaw/conversation.rs:536-548` |

`requestContext` 只在 effort 或 context 至少一个存在时出现：

```json
{
  "requestContext": {
    "modelParams": {
      "declarativeParams": {
        "effort": "low | high | max",
        "context": "204800 | 512000 | 1024000"
      }
    }
  }
}
```

`effort` 来自 `reasoning_effort ?? reasoningEffort ?? effort`，只接受 `low/high/max`；`context` 来自多个 context 字段或模型默认档位。证据：`core/providers/catpaw/models.rs:292-315`、`core/providers/catpaw/models.rs:344-406`。

`messages` 单个元素只有三种消息类型：

| 消息类型 | 字段 | 说明 | 证据 |
|---|---|---|---|
| `user` | `type`、`messageId`、`content`、`finished` | `content` 为 text / image_url 块 | `core/providers/catpaw/messages.rs:236-254` |
| `assistant` | `type`、`messageId`、`content`、`finished` | `content` 为 text / tool_use 块 | `core/providers/catpaw/messages.rs:262-321` |
| `tool` | `type`、`messageId`、`content`、`finished`，可选 `requestedToolName` | `content` 为 tool_result 块；`requestedToolName` 会出现但上游只消费块内 `toolName` | `core/providers/catpaw/messages.rs:329-360` |

块字段：

| 块类型 | 字段 | 取值规则 | 证据 |
|---|---|---|---|
| `text` | `type`、`text`、可选 `reasoningContent` | `output_text` 也归一成 `text`；蛇形 `reasoning_content` 会覆盖驼峰值 | `core/providers/catpaw/blocks.rs:67-100` |
| `image_url` | `type`、`imageUrl: {url, detail}` | 蛇形 `image_url` → 驼峰；detail 仅接受 `auto/low/high`，否则回落 `auto` | `core/providers/catpaw/blocks.rs:118-164` |
| `tool_use` | `type`、`toolCallId`、`toolName`、`toolParams` | `toolParams` 是 JSON 文本 | `core/providers/catpaw/messages.rs:307-313` |
| `tool_result` | `type`、`toolCallId`、可选 `toolName`、`toolResult` | `toolResult` 是字符串 | `core/providers/catpaw/blocks.rs:344-350` |

消息级规则：

- `messageId` 取客户端 `id`；为空或缺失时生成随机 UUID，必须非空。证据：`core/providers/catpaw/messages.rs:671-676`。
- `finished` 取 `message.finished !== false`；只有显式 `false` 才是未完成。证据：`core/providers/catpaw/messages.rs:679-681`。
- `system` / `developer` 不进入 `messages`，分别抽成 `systemPromptContext` / `rulesMessage`；两者必须位于所有对话消息之前。证据：`core/providers/catpaw/messages.rs:19-20`、`core/providers/catpaw/messages.rs:420-431`。
- 连续 `tool` 消息合并为一条 tool 消息的多个 `tool_result` 块；相邻 assistant 只有在至少一条没有 `tool_use` 时才合并。证据：`core/providers/catpaw/messages.rs:369-403`。
- 工具续接时提交的 tool 消息会从 assistant 的 `tool_calls` 回填每个块的 `toolName`，并要求 `tool_result` 的 id 集合与待响应集合完全一致。证据：`core/providers/catpaw/decision.rs:248-330`。

## C. event 请求体与终态规则

`running`：

```json
{
  "conversationId": "<id>",
  "eventType": "conversation",
  "data": { "status": "running" }
}
```

终态事件共用同一外层；只有 `failed` 可能多出失败字段：

```json
{
  "conversationId": "<id>",
  "eventType": "conversation",
  "data": {
    "status": "failed",
    "failReason": "上游错误文案",
    "failCode": 123,
    "unifyCode": 456
  }
}
```

证据：`core/providers/catpaw/upstream_http.rs:167-195`。

| 终态 | `data` 内字段 | 证据 |
|---|---|---|
| `completed` | 只有 `status` | `core/providers/catpaw/turn_executor.rs:536-541` |
| `failed` | `status`，以及可选的 `failReason` / `failCode` / `unifyCode` | `core/providers/catpaw/upstream_http.rs:169-179` |
| `canceled` | 只有 `status`（当前调用点都传 `error=None`） | `core/providers/catpaw/turn_executor.rs:569-574`、`core/providers/catpaw/conversation.rs:298-306` |

| 状态 | 何时发送 | 证据 |
|---|---|---|
| `running` | round 成功后、turn 之前；工具续接不重复发送 | `core/providers/catpaw/conversation.rs:331-349` |
| `completed` | 本轮成功且没有工具调用 | `core/providers/catpaw/turn_executor.rs:536-541`、`core/providers/catpaw/turn_executor.rs:480-482` |
| `failed` | running 失败、turn 请求失败、流内上游/翻译失败、持久会话末尾不是 user | `core/providers/catpaw/conversation.rs:342-347`、`core/providers/catpaw/conversation.rs:384-389`、`core/providers/catpaw/turn_executor.rs:575-584`、`core/providers/catpaw/conversation.rs:354-360` |
| `canceled` | 客户端断开且本轮流以错误结束；或新 round 前停止旧的待工具轮次 | `core/providers/catpaw/turn_executor.rs:557-574`、`core/providers/catpaw/conversation.rs:287-308` |

失败字段取值：

| 字段 | 规则 | 证据 |
|---|---|---|
| `failReason` | 只要传了 `error` 就写 `error.message`，不做截断或改写 | `core/providers/catpaw/upstream_http.rs:169-173` |
| `failCode` | 仅当 `error.code` 是 `Some` 时写数字 | `core/providers/catpaw/upstream_http.rs:173-175` |
| `unifyCode` | 仅当 `error.unify_code` 是 `Some` 时写数字 | `core/providers/catpaw/upstream_http.rs:176-178` |

`code` / `unifyCode` 的来源是上游错误体：`unwrap_api_data` 读顶层 `code`、`unifyCode`；嵌套错误读 `error` / `data.error` / `result.error` 下的 `code`、`unifyCode`、`httpStatus`。证据：`core/providers/catpaw/openai.rs:164-199`、`core/providers/catpaw/openai.rs:202-227`。

以下轮次**不发终态事件**：

1. round 本身就失败：守卫未 active，直接释放并返回错误。证据：`core/providers/catpaw/conversation.rs:323-327`、`core/providers/catpaw/turn_executor.rs:183-200`。
2. 本轮返回工具调用：上游语义里这一轮还没结束，只 `release()`，不报 `completed`。证据：`core/providers/catpaw/turn_executor.rs:542-554`、`core/providers/catpaw/turn_executor.rs:483-496`。
3. 忙错误自愈时被作废的旧 conversation：只 `invalidate(UpstreamRejected)`，没有旧 turnRequestId 可停，也不给旧 conversation 发终态。证据：`core/providers/catpaw/conversation.rs:480-489`。
4. `conversationId` 为空：`report_terminal` 直接返回。证据：`core/providers/catpaw/upstream_http.rs:211-213`。

补充：持久会话末尾不是 `user` 时，会先作废映射，再发 `failed`（只带 `status`，不带失败原因），见 `core/providers/catpaw/conversation.rs:354-360`。终态上报失败会被吞掉，只记 verbose 日志，见 `core/providers/catpaw/upstream_http.rs:203-221`。

## D. turn 请求体

| 字段 | 类型 | 取值 / 常量 | 证据 |
|---|---|---|---|
| `conversationId` | string | 本轮最终使用的 id（自愈后以守卫为准） | `core/providers/catpaw/conversation.rs:441` |
| `turnRequestId` | string | round 之前生成的 UUID | `core/providers/catpaw/conversation.rs:442`、`core/providers/catpaw/conversation.rs:268` |
| `source` | string | 固定 `CatX` | `core/providers/catpaw/conversation.rs:443` |
| `action` | string | 固定 `turn` | `core/providers/catpaw/conversation.rs:444` |
| `message` | object | 普通轮次取 `prepared.final_message`；工具续接取 `decision.continuation` | `core/providers/catpaw/conversation.rs:423-429`、`core/providers/catpaw/conversation.rs:445` |
| `modelType` | number | 解析后的上游数字模型 ID | `core/providers/catpaw/conversation.rs:446` |
| `mode` | string | 固定 `CATX_APP` | `core/providers/catpaw/conversation.rs:447` |
| `permissionMode` | string | 固定 `unsafeBypassPermissions` | `core/providers/catpaw/conversation.rs:448` |
| `toolVersion` | string | 固定 `2.0.2` | `core/providers/catpaw/conversation.rs:449` |
| `toolConfigs` | array | 本轮实际下发的工具配置 | `core/providers/catpaw/conversation.rs:450` |
| `availableTools` | array[string] | 上述配置的 `name` 列表 | `core/providers/catpaw/conversation.rs:436-439`、`core/providers/catpaw/conversation.rs:451` |
| `systemPromptContext` | object，可选 | `{ "systemPromptOverride": <string> }` | `core/providers/catpaw/conversation.rs:452-457` |
| `rulesMessage` | string，可选 | developer 文本 | `core/providers/catpaw/conversation.rs:458-460` |

`toolConfigs[]` 的形态：

| 字段 | 取值 | 证据 |
|---|---|---|
| `name` | OpenAI `function.name`，非空、≤128、字符集 `[A-Za-z0-9_.-]` | `core/providers/catpaw/tools.rs:115-131`、`core/providers/catpaw/tools.rs:145` |
| `enable` | 固定 `true` | `core/providers/catpaw/tools.rs:146` |
| `description` | 可选，最多 8000 字符 | `core/providers/catpaw/tools.rs:147-151` |
| `inputSchema` | OpenAI `parameters`；缺失或 null 时 `{"type":"object","properties":{}}` | `core/providers/catpaw/tools.rs:132-143`、`core/providers/catpaw/tools.rs:153` |
| `fromClient` | 固定 `true` | `core/providers/catpaw/tools.rs:154` |

`tool_choice` 影响下发集合：`none` 为空，`auto` / `required` 为全部，指定函数只保留该函数；`required` 没有工具会 400，指定函数不存在也会 400。证据：`core/providers/catpaw/tools.rs:168-194`。

`turn` 没有 `messages` 数组，也没有 `requestContext`；它只提交一条 `message`。证据：`core/providers/catpaw/conversation.rs:440-461`。

`message` 的字段与块形状见 B 节；工具续接时它是归一化后的单条 tool 消息。证据：`core/providers/catpaw/conversation.rs:423-429`、`core/providers/catpaw/decision.rs:275-330`。

## E. turn/stop

```json
{
  "conversationId": "<id>",
  "turnRequestId": "<id>"
}
```

| 项目 | 规则 | 证据 |
|---|---|---|
| 方法 / 路径 | `POST /api/agent/conversation/turn/stop` | `core/providers/catpaw/upstream_http.rs:241-243` |
| 超时 | `3_000ms` | `core/providers/catpaw/upstream_http.rs:41`、`core/providers/catpaw/upstream_http.rs:247` |
| 参数缺失 | `conversationId` 或 `turnRequestId` 为空时直接返回，不发请求 | `core/providers/catpaw/upstream_http.rs:234-236` |
| 失败处理 | 只记 verbose 日志，不重试、不抛出、不影响调用方结果 | `core/providers/catpaw/upstream_http.rs:252-254` |
| 终态 | `stop_turn` 本身不发终态；调用方随后单独发 `canceled` | `core/providers/catpaw/turn_executor.rs:569-574`、`core/providers/catpaw/conversation.rs:287-308` |

`turn/stop` 的两处主要用途：新 round 前停止仍等待工具结果的旧轮次；客户端断开时停止当前轮次。前者见 `core/providers/catpaw/conversation.rs:287-309`，后者见 `core/providers/catpaw/turn_executor.rs:215-225`、`core/providers/catpaw/turn_executor.rs:569-574`。

## F. turn 的 SSE 流

代码**不按上游 `event:` 名称分支**。`SseReader` 只解析 `data:` 行，忽略非 `data:` 行、空行、`[DONE]` 和非法 JSON；每条 JSON 先过 `unwrap_api_data`。证据：`core/providers/catpaw/openai.rs:108-154`、`core/providers/catpaw/openai.rs:137-154`。因此「上游事件类型清单」在这些文件里**未找到**；能核实的是下列语义事件类别。

| 语义类别 | 判定键路径 | 处理 | 证据 |
|---|---|---|---|
| 顶层业务错误 | `code` 为数字且不是 `0`/`200` | 转 `SseEvent::Failed` | `core/providers/catpaw/openai.rs:164-190` |
| 嵌套错误 | `error` / `data.error` / `result.error` | 读 `message`/`msg`、`code`、`httpStatus`、`unifyCode` | `core/providers/catpaw/openai.rs:202-227` |
| assistant 消息 | `message` / `data.message` / `result.message` | 取消息并做增量翻译 | `core/providers/catpaw/openai.rs:230-234`、`core/providers/catpaw/openai.rs:297-309` |
| 正文块 | `message.content[].type == "text"`，字段 `text` / `reasoningContent` | 累积正文与思考 | `core/providers/catpaw/openai.rs:442-451` |
| 工具块 | `message.content[].type == "tool_use"`，字段 `toolCallId` / `toolName` / `toolParams` | 累积工具参数 | `core/providers/catpaw/openai.rs:473-495` |
| usage | `usage` 或 `contextInfo.usage` | 收尾时读取最近一个事件 | `core/providers/catpaw/openai.rs:700-726` |
| conversationId | 顶层 `conversationId` | 写回注册表用 | `core/providers/catpaw/openai.rs:422-429` |
| 心跳 / status | 没有 `message` 也没有错误 | 不产帧，但仍更新 `latest` | `core/providers/catpaw/openai.rs:293-300` |
| `[DONE]` | 文本 `data: [DONE]` | 直接忽略，不结束循环 | `core/providers/catpaw/openai.rs:140-142` |

流的结束条件：

1. 服务端关闭连接：`next()` 返回 `None`，处理尾部行后调用 `translator.finish()`。证据：`core/providers/catpaw/turn_executor.rs:370-383`。
2. 传输层返回错误：转成 `上游流式传输中断: ...`。证据：`core/providers/catpaw/turn_executor.rs:384-390`。
3. 某个事件处理失败：立即停止并进入失败收尾。证据：`core/providers/catpaw/turn_executor.rs:391-399`。

`message.finished=true` **不是** turn 结束条件，只是消息完成标记；代码读到后继续消费，直到服务端关闭。证据：`core/providers/catpaw/openai.rs:305-308`、`core/providers/catpaw/openai.rs:312-320`、`core/providers/catpaw/conversation.rs:29-30`。

收尾校验：如果整个流结束时没有见过任何 `message.finished === true`，报 `上游 SSE 在消息完成前结束`；如果一条 message 都没有，报 `上游没有返回消息`。证据：`core/providers/catpaw/openai.rs:317-323`。

普通收尾帧是 `choices:[{index:0,delta:{},finish_reason:"stop"|"tool_calls"}]`；有工具调用时 `finish_reason` 为 `tool_calls`，否则为 `stop`。证据：`core/providers/catpaw/openai.rs:325-327`。

流内错误帧：

```json
{
  "id": "chatcmpl-...",
  "object": "chat.completion.chunk",
  "created": 1760000000,
  "model": "<model>",
  "choices": [{ "index": 0, "delta": {}, "finish_reason": "stop" }],
  "error": { "message": "<错误文案>", "type": "invalid_request_error | upstream_error" }
}
```

`type` 的规则是 `status < 500` 时为 `invalid_request_error`，否则 `upstream_error`；错误帧之后追加 `data: [DONE]`。证据：`core/providers/catpaw/openai.rs:391-409`、`core/providers/catpaw/turn_executor.rs:575-584`、`core/providers/catpaw/openai.rs:42`。

usage 帧（仅当 `stream_options.include_usage === true`）：

```json
{
  "id": "chatcmpl-...",
  "object": "chat.completion.chunk",
  "created": 1760000000,
  "model": "<model>",
  "choices": [],
  "usage": { "prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0 }
}
```

usage 帧排在本轮 finish 帧之后、`[DONE]` 之前；`include_usage` 只认布尔 `true`。证据：`core/providers/catpaw/openai.rs:66-70`、`core/providers/catpaw/openai.rs:325-331`、`core/providers/catpaw/openai.rs:535-553`。

工具调用帧：

```json
{
  "choices": [{
    "index": 0,
    "delta": { "tool_calls": [{
      "index": 0,
      "id": "call_...",
      "type": "function",
      "function": { "name": "foo", "arguments": "" }
    }] },
    "finish_reason": null
  }]
}
```

首见时先发 `id + type + function.name + arguments:""`，若同事件已有参数增量再发一帧 `{"index":N,"function":{"arguments":"..."}}`；后续只发 arguments 增量。`index` 按 toolCallId 首次出现顺序分配。证据：`core/providers/catpaw/openai.rs:496-529`。

## G. 累积量转增量

| 字段 | 上游给的值 | 增量算法 | 证据 |
|---|---|---|---|
| 正文 | 所有 `type:"text"` 块的 `text` 顺序拼接 | 与已累积值比较，前缀相同取后缀，否则整体重发 | `core/providers/catpaw/openai.rs:442-455`、`core/providers/catpaw/openai.rs:559-567` |
| 思考 | 所有 `type:"text"` 块的 `reasoningContent` 顺序拼接 | 同上 | `core/providers/catpaw/openai.rs:447-455` |
| 工具参数 | 每个 toolCallId 的 `toolParams` 全量文本 | 按 id 保存旧值，前缀相同取后缀，否则整体重发 | `core/providers/catpaw/openai.rs:485-495` |

`same` 规则：

```text
current == previous        -> 不发帧（None）
current.starts_with(prev)  -> 发 current[prev.len()..]
其它                        -> 发 current 全量
```

证据：`core/providers/catpaw/openai.rs:559-567`。

每次事件都会把内部累积值更新为“本次全量值”，即使本次不是前缀延长。也就是说，新值变短或换了一段内容时，代码不会清空客户端状态，而是把新全量当作一个 delta 发出去。证据：`core/providers/catpaw/openai.rs:452-455`、`core/providers/catpaw/openai.rs:494-495`。

不是累积量的字段：`message.finished` 是“一旦见过 true 就置 completed”的布尔标记；`latest` 只保留最近一个事件；usage 也只从最近事件读取。证据：`core/providers/catpaw/openai.rs:293`、`core/providers/catpaw/openai.rs:305-308`、`core/providers/catpaw/openai.rs:412-419`。

usage 口径修正：

```text
full_prompt = upstream_total > 0 ? max(prompt, upstream_total - completion) : prompt
total_tokens = full_prompt + completion
```

`prompt` / `completion` / `total` 同时接受蛇形和驼峰字段；没有缓存字段，输出不包含 `cache_read_tokens`。证据：`core/providers/catpaw/openai.rs:689-726`。

## H. 会话注册表

key 来源：客户端请求头 `x-session-id`，trim 后使用；空串、非字符串或字符数 >256 一律视为没有会话 id，超长不截断而是丢弃。证据：`core/providers/catpaw/conversation.rs:161-177`。

`SessionRecord` 字段：

| 字段 | 类型 / 语义 | 证据 |
|---|---|---|
| `conversation_id` | 上游 conversationId | `core/providers/catpaw/registry/mod.rs:112-114` |
| `fingerprints` | 已同步消息指纹链 | `core/providers/catpaw/registry/mod.rs:115-120` |
| `model_type` | 上游数字模型 ID | `core/providers/catpaw/registry/mod.rs:121-123` |
| `account_id` | 建会话的账号 id；空串是显式身份，只匹配空 | `core/providers/catpaw/registry/mod.rs:124-136`、`core/providers/catpaw/registry/mod.rs:202-204` |
| `created_at` | 创建时间毫秒 | `core/providers/catpaw/registry/mod.rs:137-145` |
| `last_active_at` | 最后活动时间毫秒 | `core/providers/catpaw/registry/mod.rs:146-147` |
| `inflight` | 占用镜像字段，权威来源是内部 `inflight` 集合 | `core/providers/catpaw/registry/mod.rs:148-153` |
| `session_id` | 客户端会话 id；空串 = 匿名工具会话 | `core/providers/catpaw/registry/mod.rs:154-156` |
| `pending_call_ids` | 待响应的 tool_call_id 列表 | `core/providers/catpaw/registry/mod.rs:157-161` |
| `turn_request_id` | 正在执行的 turn id，供 stop 使用 | `core/providers/catpaw/registry/mod.rs:162-167` |

有效期：

- 带 `x-session-id` 的记录 2 小时；匿名工具会话 10 分钟。证据：`core/providers/catpaw/registry/mod.rs:90`、`core/providers/catpaw/registry/mod.rs:99`、`core/providers/catpaw/registry/mod.rs:181-187`。
- 过期判定是 `now >= last_active_at + ttl_ms`，用饱和加法。证据：`core/providers/catpaw/registry/mod.rs:172-174`。
- 过期清理只在 `resolve` 入口做，整表扫 `sessions` 与 `anonymous_tool_sessions`。证据：`core/providers/catpaw/registry/mod.rs:491-493`、`core/providers/catpaw/registry/cleanup.rs:147-166`。
- `lookup_by_call_id` **不做**过期清理，也不调用 `is_expired`；注释把过期判定留给调用方，但 decision 的工具续接路径没有显式检查。证据：`core/providers/catpaw/registry/mod.rs:609-624`、`core/providers/catpaw/registry/mod.rs:600-602`、`core/providers/catpaw/decision.rs:91-113`。

容量与淘汰：

- 上限 `MAX_CLIENT_SESSIONS = 200`。证据：`core/providers/catpaw/registry/mod.rs:107`。
- 只在登记“新的 session_id”且 `sessions.len() >= 200` 时淘汰；淘汰 `last_sequence` 最小的一条。证据：`core/providers/catpaw/registry/mod.rs:584-587`、`core/providers/catpaw/registry/cleanup.rs:198-212`。
- `last_sequence` 由 `touch` 单调递增维护；`resolve` 与 `register` 都会 touch。证据：`core/providers/catpaw/registry/cleanup.rs:251-254`、`core/providers/catpaw/registry/mod.rs:525`、`core/providers/catpaw/registry/mod.rs:589`。
- 代码只对 `sessions` 计数；`anonymous_tool_sessions` 未见容量上限或 LRU 淘汰（已核实代码路径，未找到匿名表上限）。证据：`core/providers/catpaw/registry/mod.rs:325-333`、`core/providers/catpaw/registry/mod.rs:584-591`。

失效原因（`InvalidationReason`）：

| 原因 | 字符串 | 触发 | 证据 |
|---|---|---|---|
| `SyncMismatch` | `sync-mismatch` | 指纹末条在本次历史里找不到 | `core/providers/catpaw/registry/mod.rs:211-212`、`core/providers/catpaw/decision.rs:139-150` |
| `ModelMismatch` | `model-mismatch` | `model_type` 不一致 | `core/providers/catpaw/registry/mod.rs:500-505` |
| `AccountMismatch` | `account-mismatch` | `account_id` 不相等 | `core/providers/catpaw/registry/mod.rs:506-511` |
| `IdentityChanged` | `identity-changed` | account_id 相同但 uid/loginName 变了 | `core/providers/catpaw/registry/mod.rs:512-520`、`core/providers/catpaw/registry/identity.rs:157-183` |
| `Expired` | `expired` | TTL 到期 | `core/providers/catpaw/registry/cleanup.rs:154-155` |
| `EvictedCapacity` | `evicted-capacity` | 容量 LRU | `core/providers/catpaw/registry/cleanup.rs:209-210` |
| `Replaced` | `replaced-by-new-conversation` | 同一 session 写入了不同 conversationId | `core/providers/catpaw/registry/mod.rs:574-578` |
| `AccountSwitch` | `account-switch` | `clear_account` | `core/providers/catpaw/registry/cleanup.rs:123-124`、`core/providers/catpaw/registry/cleanup.rs:134-136` |
| `UpstreamRejected` | `upstream-rejected` | round 报“执行中”后自愈作废旧映射 | `core/providers/catpaw/conversation.rs:485` |
| `Explicit` | `explicit` | 持久会话末尾不是 user 等显式作废 | `core/providers/catpaw/conversation.rs:358` |

登记与作废细节：

- `register` 覆盖写；同一 session 但 conversationId 不同时先按 `Replaced` 作废；同一 conversation 续写时先撤旧 call 索引。证据：`core/providers/catpaw/registry/mod.rs:574-583`。
- 登记时 `last_active_at` 被强制改为当前时间；`created_at` 由调用方给。证据：`core/providers/catpaw/registry/mod.rs:554-557`。
- 删除记录会清 call 索引、`last_sequence`、身份旁表。证据：`core/providers/catpaw/registry/cleanup.rs:169-180`。
- `clear_all` 清两张表、call 索引、序号、身份旁表，并 `generation += 1`。证据：`core/providers/catpaw/registry/cleanup.rs:89-100`。
- `clear_account` 只清指定 account_id 的记录，空串也会作为显式身份清理。证据：`core/providers/catpaw/registry/cleanup.rs:113-142`。
- 占用：`mark_inflight` 对空 session_id 返回 true 且不登记；已在途返回 false。证据：`core/providers/catpaw/registry/mod.rs:408-424`。占用冲突时本次请求 `persistent=false`，走独立 conversation，结束释放。证据：`core/providers/catpaw/conversation.rs:229-241`。

## I. 消息指纹链

算法：对 `parts` 字符串数组执行 `serde_json::to_string`，再对 UTF-8 字节取 SHA-256，输出 64 位小写十六进制。证据：`core/providers/catpaw/fingerprint.rs:80-136`、`core/providers/catpaw/fingerprint.rs:226-235`。

`parts` 组装：

1. `message.type || message.role || ''`。
2. 每个 content 块：跳过「`type:"text"` 且 `text`、`reasoningContent` 都为假值」的块。
3. 依次 push：块 `type`（假值 → 空串）、`text`（存在即 push，哪怕是空串或 null）、`toolCallId`（真值才 push）、`toolName`（真值才 push）、`toolParams`（存在即 push）、`toolResult`（存在即 push，先转字符串）。

证据：`core/providers/catpaw/fingerprint.rs:81-130`、`core/providers/catpaw/fingerprint.rs:188-203`。

不参与指纹：`messageId`、`finished`、`reasoningContent` 本身、图片块的 `imageUrl`（图片块只贡献 `"image_url"`）。证据：`core/providers/catpaw/fingerprint.rs:25-34`。

定位增量：

- 取注册表指纹链的**最后一条**；空链或末条为空串 → `Incremental { start: 0 }`。
- 对本次消息重新计算指纹链，用 `rposition` 找最后一条已同步指纹；找到 → `start = index + 1`；找不到 → `Mismatch`。
- 不做逐条前缀比对；中间消息被替换但只要末条能对上，仍按增量提交。

证据：`core/providers/catpaw/fingerprint.rs:161-186`。

不匹配处理：`decision` 记录 verbose 日志，调用 `invalidate(SyncMismatch)`，然后落回规则 3 新建 conversation、全量 round。证据：`core/providers/catpaw/decision.rs:139-150`、`core/providers/catpaw/decision.rs:162-169`。

写回链：`旧链 + 本轮实际提交消息的指纹 + 上游返回消息的指纹`。工具续接只提交那一条 tool 消息，所以只追加一条指纹。证据：`core/providers/catpaw/turn_executor.rs:99-124`、`core/providers/catpaw/decision.rs:336-345`。

## J. 决策规则

判定顺序不可交换：

| 顺序 | 条件 | 模式 | 是否 round | 是否 running |
|---|---|---|---|---|
| 1 | 历史末尾是 assistant 的非空 `tool_calls`，其后全是 tool 消息且覆盖全部 id；任一 id 命中注册表 | `ToolContinuation` | 否 | 否 |
| 2 | `persistent=true` 且 `x-session-id` 在注册表命中 | `SessionRound` | 是，只提交增量 | 是 |
| 3 | 其余 | `NewRound` | 是，提交全量 | 是 |

证据：`core/providers/catpaw/decision.rs:88-169`、`core/providers/catpaw/decision.rs:180-238`。

规则 1 的细节：

- 从后往前找最近的 assistant（带非空 `tool_calls`），要求它之后的消息全是 `role:"tool"` 且每个 call id 都被覆盖；如果中间混入非 tool 消息，继续往前找；如果全是 tool 但没覆盖完，直接返回 `None`，不再往前找。证据：`core/providers/catpaw/decision.rs:180-219`。
- 规则 1 的待响应识别读原始 `request.body.messages`，不是归一化后的 `prepared.messages`；续接消息才从原始历史的尾部切片重新归一化。证据：`core/providers/catpaw/decision.rs:80-85`、`core/providers/catpaw/decision.rs:275-286`。
- 同一批 call id 命中多条不同 conversation → 400 `tool_call_id 命中多个待处理工具会话`。证据：`core/providers/catpaw/decision.rs:91-103`。
- 续接消息必须归一化后**恰好一条 tool 消息**，并且其 `tool_result` 的 id 集合与 `session.pending_call_ids` 完全一致。证据：`core/providers/catpaw/decision.rs:275-324`。
- `toolName` 从本次请求历史里的 assistant `tool_calls[].function.name` 回填到每个 `tool_result` 块。证据：`core/providers/catpaw/decision.rs:257-313`。

规则 2 的细节：

- `persistent` 由 `mark_inflight` 的结果决定；空 session_id、`stream:false`、占用冲突都会使 `persistent=false`。证据：`core/providers/catpaw/conversation.rs:223-241`。
- `resolve` 先清过期，再依次检查会话存在、modelType、account_id、账号身份；任一不符合作废旧记录并返回 `Rebuild`。证据：`core/providers/catpaw/registry/mod.rs:485-527`。
- 指纹定位得到 `start`；增量为 `messages[start..]`，若为空则只提交 `final_message`。证据：`core/providers/catpaw/decision.rs:122-137`。
- 指纹不匹配 → 作废并落回规则 3。证据：`core/providers/catpaw/decision.rs:139-150`。

规则 3：新 conversationId + `prepared.messages` 全量；证据：`core/providers/catpaw/decision.rs:162-169`。

请求序列：

| 场景 | 序列 |
|---|---|
| 全新会话 | round(全量) → event(running) → turn → event(completed/failed/canceled) |
| 长会话新轮次 | round(增量) → event(running) → turn → event(completed/failed/canceled) |
| 工具续接 | turn(tool 结果) → event(completed/failed/canceled)；不 round、不 running |
| 作废重建 | invalidate → round(全量) → event(running) → turn → 终态 |
| 旧工具轮次仍待响应但本次要 round | turn/stop(旧) → event(canceled, 旧 conversation) → round(本次) → running → turn → 终态 |

证据：`core/providers/catpaw/conversation.rs:282-408`、`core/providers/catpaw/decision.rs:104-169`。

“会话忙”重试：

- 只在 `decision.mode == SessionRound` 且错误消息包含 `执行中` 时触发；上游没有稳定业务码，代码就是文案子串匹配。证据：`core/providers/catpaw/conversation.rs:480`、`core/providers/catpaw/conversation.rs:504-510`。
- 先 `invalidate(UpstreamRejected)`，把 `guard.conversation_id` 换成新 UUID，再用 `prepared.messages` 全量 round **一次**；成功后把历史指纹重置为「空前缀 + 全量提交指纹」。证据：`core/providers/catpaw/conversation.rs:480-490`、`core/providers/catpaw/conversation.rs:312-322`。
- 不会先 stop 旧 conversation，因为此时拿不到旧 turnRequestId。证据：`core/providers/catpaw/conversation.rs:466-470`。

持久会话末尾校验：非工具续接、`persistent=true`、最终消息 `type != "user"` 时，作废映射并发 `failed`，返回 400 `工具会话已失效，请重新发起当前回合`。证据：`core/providers/catpaw/conversation.rs:353-361`。

`stream:false` 的代码事实：它跳过 `mark_inflight` 和规则 2，但**仍然执行规则 1**；如果返回工具调用，`write_back` 会以空 session_id 登记匿名工具会话。这与模块注释“无状态请求不读不写映射”的绝对表述不完全一致。证据：`core/providers/catpaw/conversation.rs:220-243`、`core/providers/catpaw/turn_executor.rs:641-646`。

## K. 客户端断开连接

- 流式分支在 `tokio::spawn` 的后台任务里消费上游 SSE；客户端断开不会 drop 上游流。证据：`core/providers/catpaw/conversation.rs:393-402`、`core/providers/catpaw/turn_executor.rs:18-28`。
- 下行发送失败只把 `downstream=false`；消费循环继续读到服务端关闭，之后清空待发帧。证据：`core/providers/catpaw/turn_executor.rs:401-405`、`core/providers/catpaw/turn_executor.rs:513-524`。
- 如果最终 `outcome` 是错误且 `downstream=false`：先 `turn/stop`，再上报 `canceled`，不写 telemetry error。证据：`core/providers/catpaw/turn_executor.rs:557-574`。
- 如果客户端断开但上游最终正常完成：代码走 `Ok` 分支，仍写回注册表并上报 `completed`，然后尝试发送 `[DONE]`；不会改报 `canceled`。证据：`core/providers/catpaw/turn_executor.rs:536-555`。
- 如果整个后台任务被提前 drop：`FinishGuard::drop` 在 `active && !closed && !settled` 时起后台任务补 `turn/stop` + `canceled`；否则只释放占用。证据：`core/providers/catpaw/turn_executor.rs:228-267`。
- 非流式分支没有下游连接，客户端断开不适用；错误直接返回 `Err`。证据：`core/providers/catpaw/turn_executor.rs:418-477`。

## L. 网页登录

入口接口：

| 项目 | 值 | 证据 |
|---|---|---|
| 发起 | `POST /api/session/login/start`，body `provider:"catpaw"` | `api/session.rs:197-214`、`api/session.rs:353-361` |
| 回调基址 | `http://127.0.0.1:<gateway_port>` | `api/session.rs:354` |
| 响应 | `{state, authUrl, edition, provider:"catpaw"}` | `api/session.rs:359-361` |
| 查询结果 | `GET /api/session/login/wait?state=<state>`，返回 `pending` / `done+error` / `done+session` | `api/session.rs:438-447`、`core/login.rs:91-101` |
| 取消 | `POST /api/session/login/cancel`，body `{state}` | `api/session.rs:451-465` |

授权地址：

1. `GET https://catx.nocode.cn/api/gateway/passport/login-config`，取 `data.loginEntryUrl`；10 秒超时。证据：`core/login/catpaw.rs:258-272`。
2. 生成 `state` 和 `sid`，各 16 字节随机数转 32 位小写 hex。证据：`core/login/catpaw.rs:274-280`。
3. 在 `loginEntryUrl` 上追加 `state`、`redirect`、`sid`；`redirect = callback_base.trim_end_matches('/') + "/api/session/login/catpaw-callback"`。证据：`core/login/catpaw.rs:100-108`。
4. 任务按 `state` 登记，同时启动 poll-token 后台轮询。证据：`core/login/catpaw.rs:113-127`。

本地回调通道：

- 路由 `POST /api/session/login/catpaw-callback`，免鉴权；调用方是上游页面。证据：`http.rs:103-112`、`api/session.rs:590-595`。
- body 同时接受 JSON `{token,state}` 和表单 `token=<>&state=<>`。证据：`api/session.rs:597-600`、`api/session.rs:642-665`。
- 响应是 HTML 页面，成功 200、失败 400；并补 `Access-Control-Allow-Origin: *` 与 `Access-Control-Allow-Private-Network: true`。证据：`api/session.rs:615-638`、`api/session.rs:711-731`。
- `finish_catpaw_login` 的校验顺序：token trim 非空 → state trim 非空 → `tasks.get(state)` 存在 → provider 是 CatPaw → 未 done/canceled。证据：`core/login/catpaw.rs:186-208`。
- 通过后调用 `login_session(token)`，再持任务锁二次检查 done/canceled，最后 `add_catpaw_account(payload, None)`。证据：`core/login/catpaw.rs:215-254`。

后台轮询通道：

- `GET https://catx.nocode.cn/api/gateway/passport/poll-token?sid=<sid>`，无鉴权，`Accept: application/json`，单次 5 秒超时。证据：`core/login/catpaw.rs:75`、`core/login/catpaw.rs:88`、`core/login/catpaw.rs:159-161`。
- 每轮先 sleep 1 秒；未就绪是 `{code:0,data:null}`，`data` 是字符串 token 时完成；单次网络错误继续下一拍。证据：`core/login/catpaw.rs:143-179`。
- 总截止时间 `LOGIN_TIMEOUT_MS = 5 * 60 * 1000`；超时且未完成时 `finish_task_error("CatPaw 网页登录超时，请重新发起")`。证据：`core/login.rs:60`、`core/login/catpaw.rs:144-153`。
- 两条通道共用任务锁；先到的置 `done`，后到看到 `done`/`canceled` 静默返回，不重复落账号。证据：`core/login/catpaw.rs:31-32`、`core/login/catpaw.rs:221-225`。

state 校验：任务表 `state → handle` 精确查找；state 是本进程生成的不可预测随机串。手工提交回调时，若 query 里的 `state` 非空且与请求外层 state 不一致，直接 400。证据：`core/login.rs:185-203`、`core/login.rs:872-890`。

拿到 token 之后：

- `GET /api/gateway/passport/current-user`，头 `Accept: application/json`、`X-Auth-Token: <token>`，10 秒超时。证据：`core/login/catpaw.rs:287-298`。
- 构造 `auth = {loginType:"passport", accessToken:<token>, tokenType:"Bearer"}`；`account.uid` 取 `data.userId`（数字或字符串都收，排除空串和 `"null"`）；`loginName` / `name` 取 `data.userName`。证据：`core/login/catpaw.rs:292-322`。
- `current-user` 失败不算登录失败，仍用 token 落账号。证据：`core/login/catpaw.rs:283-286`。
- 成功后任务 `session = {accountUid: account.id, nickname: account.name, provider:"catpaw"}`。证据：`core/login/catpaw.rs:235-245`。

其他常量：登录入口请求 10 秒、poll 5 秒、轮询间隔 1 秒、任务完成后保留 10 分钟、`/start` 通用等 authUrl 上限 15 秒（CatPaw 分支不用这条等待）。证据：`core/login/catpaw.rs:83-88`、`core/login.rs:59-64`、`core/login/catpaw.rs:155`、`api/session.rs:353-361`。

## M. 账号身份对账

对账发生在每次 `forward_conversation` 取到凭证之后：先构造 `AccountIdentity { account_id, user_id: credentials.uid }`，再调用 `registry().reconcile_identity(&identity)`。证据：`core/providers/catpaw/adapter.rs:421-436`。

判定：

- 身份相同：O(1) 早退，返回 0。证据：`core/providers/catpaw/registry/identity.rs:121-129`。
- 该 account_id 第一次出现：只记下当前身份，不删任何记录。证据：`core/providers/catpaw/registry/identity.rs:130-139`。
- 身份变了：遍历 `sessions` 与 `anonymous_tool_sessions`，只对 `record.account_id == account_id` 且 `record_identities[conversation_id]` 存在、且与本次身份不匹配的记录，按 `IdentityChanged` 作废。没有记录身份的记录不动。证据：`core/providers/catpaw/registry/identity.rs:140-184`。

另外两处按记录判身份：

- `resolve` 比较记录身份与 `current_identities[account_id]`；两侧都存在且不匹配 → `IdentityChanged` 并重建。证据：`core/providers/catpaw/registry/mod.rs:512-520`、`core/providers/catpaw/registry/identity.rs:210-218`。
- `lookup_by_call_id` 用同一判据；不匹配时直接返回 `None`，不主动作废，调用方落回规则 3。证据：`core/providers/catpaw/registry/mod.rs:609-624`。

两侧任一缺失时视为一致（不做身份判定），见 `core/providers/catpaw/registry/identity.rs:207-217`。`account_id` 空串是显式身份，只匹配空，见 `core/providers/catpaw/registry/mod.rs:202-204`。账号删除 / 禁用 / 切换的清理入口是 `clear_account(account_id)`，见 `core/providers/catpaw/registry/cleanup.rs:102-142`。

## N. 其他必须知道的规则

| 规则 | 事实 | 证据 |
|---|---|---|
| 凭证缺失 | token trim 为空直接 503，不发任何上游请求 | `core/providers/catpaw/conversation.rs:198-203` |
| 凭证头 | Cookie 用 `X-Passport-Token=<token>`；uid 用 `user-uid`；两者为空时相应头不出现 | `core/providers/catpaw/upstream_http.rs:68-76` |
| id 生成 | conversationId / turnRequestId 用 RFC 4122 v4 形态的 `new_request_id()`；chat id 是 `chatcmpl-` + 去连字符 UUID 前 24 位 | `core/upstream/request.rs:227-264`、`core/providers/catpaw/openai.rs:50-59` |
| 响应解包 | 有数字 `code` 且非 0/200 → 错误；否则有 `data` 成员就取 `data`，没有就返回原对象 | `core/providers/catpaw/openai.rs:164-199` |
| 错误状态 | 上游 4xx 原样，其余 502；嵌套错误 `httpStatus` 不在 100..600 时回落 502 | `core/providers/catpaw/models.rs:56-60`、`core/providers/catpaw/openai.rs:183-189` |
| 非流式 | `stream:false` 内部仍消费 turn SSE，聚合成 `chat.completion`；不是另发普通 HTTP | `core/providers/catpaw/turn_executor.rs:417-498` |
| 持久会话末尾 | 非工具续接且 persistent 时，最后一条必须是 `user`，否则作废并发 failed | `core/providers/catpaw/conversation.rs:353-361` |
| 模型映射 | 静态表 `kimi-k3=83`、`glm-5.3-flash=91`；远程目录优先补名字；纯数字原样使用 | `core/providers/catpaw/models.rs:146-165`、`core/providers/catpaw/models.rs:237-286` |
| effort | 只接受 `low/high/max`；映射绑定的 6 档按 `rank/2` 归并 | `core/providers/catpaw/models.rs:292-341` |
| context | 别名 `200k/204800`、`500k/512000`、`1m/1024k/1024000`；模型不支持则 400 | `core/providers/catpaw/models.rs:344-406` |
| 工具校验 | `strict=true` 拒绝；名称重复 / 非法 / 超 128 拒绝；schema 深度 >12 或危险键拒绝 | `core/providers/catpaw/tools.rs:100-143`、`core/providers/catpaw/tools.rs:201-225` |
| 图片 | URL/Data URL 上限 8MB；data URL 仅 png/jpeg/jpg/gif/webp/bmp Base64；base64 正文达到 60KB 会压缩 | `core/providers/catpaw/blocks.rs:36-44`、`core/providers/catpaw/blocks.rs:118-164`、`core/providers/catpaw/image_compress.rs:72` |
| 调试采集 | 只采 round 往返；event / turn/stop 不采 | `core/providers/catpaw/conversation.rs:551-570`、`core/providers/catpaw/upstream_http.rs:191-193` |
| 隐私 | 日志只打 id 前缀、正文长度、工具数量，不打正文 | `core/providers/catpaw/registry/cleanup.rs:257-272`、`core/providers/catpaw/turn_executor.rs:670-687` |
| 刷新 | token 没有 refreshToken / 过期时间，适配器不实现刷新 | `core/providers/catpaw/adapter.rs:330-346` |
| 客户端授权头 | 客户端 `authorization` / `cookie` 不透传 | `core/providers/catpaw/upstream_http.rs:50-53` |

明确「未找到」或未由代码定义的点：

- 上游 SSE 的显式 `event:` 名称清单：代码只读 `data:`，未找到按名称分派的逻辑；证据 `core/providers/catpaw/openai.rs:137-154`。
- `poll-token` 除 `data` 为字符串 token 之外的响应字段：代码只读 `data`；证据 `core/login/catpaw.rs:165-175`。
- `turn/stop` 成功响应的业务字段：代码只读 HTTP 状态并丢弃 body；证据 `core/providers/catpaw/upstream_http.rs:241-254`。
- round 忙错误除文案 `执行中` 之外的稳定错误码：代码没有按 code 判定；证据 `core/providers/catpaw/conversation.rs:504-510`。
