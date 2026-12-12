# CatPaw 上游数据整形规格（OpenAI ↔ CatPaw conversation）
> 状态：协议事实整理（来源 agent2api e8a9d57，MIT）；已在 `catpaw-auth` 0.3.0 实现。工具调用与续接、流式、图片输入、会话记忆已真机验证；终态上报与停止生成未单独验证。整理日期 2026-12-12。

裸文件名（如 `messages.rs`）相对 `desktop-tauri/src-tauri/server/src/server/core/providers/catpaw/`；带目录的路径相对 `desktop-tauri/src-tauri/server/`；`../Cargo.toml` 指 Tauri 壳清单。标注“已核实”表示直接读过源码；“推断”表示只有注释或间接依据；“未找到”表示本次检索无结果，不做猜测。证据简写约定：同一括号组中，`路径:行号` 后的 `:行号` 沿用该路径；每组首个引用必带完整路径。

## A. OpenAI 消息转上游消息

上游只接受自己的消息块数组，不接受 OpenAI `messages`。`system` / `developer` 被抽离成 round/turn 的独立字段，不进入 `messages`（`src/server/core/providers/catpaw/messages.rs:5`、`:68`、`:420`）。

| OpenAI 角色 | 归一化去向 | 上游对象键 | 证据 |
|---|---|---|---|
| `system` | `systemPromptContext.systemPromptOverride` | 无消息对象 | `messages.rs:71`、`:428` |
| `developer` | `rulesMessage` | 无消息对象 | `messages.rs:73`、`:429` |
| `user` | `messages[]` | `type`、`messageId`、`content`、`finished` | `messages.rs:248` |
| `assistant` | `messages[]` | `type`、`messageId`、`content`、`finished` | `messages.rs:315` |
| `tool` | `messages[]` | `type`、`messageId`、`content`、`finished`，可选 `requestedToolName` | `messages.rs:351`、`:356` |

**A.1 system / developer**

- 只允许文本块；块内多个 `text` 用单个 `\n` 连接（`messages.rs:209`、`:210`）。多条 system 之间、多个 developer 之间用 `\n\n` 连接，空串先过滤；全空则不输出该字段（`messages.rs:577`、`:583`）。
- 必须位于所有对话消息之前；一旦 `conversation` 非空就报 400“messages[{index}] 的 {role} 必须位于所有对话消息之前”（`messages.rs:420`、`:422`）。
- 不允许携带 `tool_calls`、`toolCalls`、`tool_call_id`；这些字段按 JS 真值判定，`"tool_calls": []` 也算携带并报 400（`messages.rs:204`、`:652`）。
- 内容必须是 text 块且 `text.trim()` 非空，否则报 400“messages[{index}] 的 {role} 只允许非空文本内容”（`messages.rs:215`、`:218`）。
- `name` 不读取、不输出；上游没有对应键。

**A.2 user**

上游对象逐字段为：`type:"user"`、`messageId`、`content`、`finished`（`messages.rs:248`）。

- `content` 支持字符串、数组、`null` / 缺失；字符串整体变一个 `{"type":"text","text":...}`，`null` / 缺失变空数组（`src/server/core/providers/catpaw/blocks.rs:50`、`:52`）。
- `content` 为空数组时报 400“messages[{index}] 的 user 内容不能为空”；空字符串会形成一个 `text:""` 块，因此不会被这条判空拦住（`messages.rs:242`、`:243`）。
- user 不允许工具字段，判定与 system/developer 相同（`messages.rs:237`）。
- `name` 不读取、不输出；上游 user 对象没有 `name` 键。

**A.3 assistant**

上游对象逐字段为：`type:"assistant"`、`messageId`、`content`、`finished`（`messages.rs:315`）。

- 只允许 `text` 块和 `tool_calls`；发现任何非 text 块报 400“messages[{index}] 的 assistant 只允许文本与 tool_calls”（`messages.rs:267`、`:271`）。
- 顶层 `reasoning_content` 优先，`null` 时回落到 `reasoningContent`；非字符串报 400“messages[{index}].reasoning_content 必须是字符串”（`messages.rs:278`、`:282`）。
- 非空思考内容挂到第一个 text 块的 `reasoningContent`；没有 text 块时追加 `{"type":"text","text":"","reasoningContent":...}`（`messages.rs:290`、`:300`）。
- `tool_calls` 的每个调用追加为 `{"type":"tool_use","toolCallId","toolName","toolParams"}`（`messages.rs:307`、`:308`）。
- assistant 的 `name` 不读取、不输出。

`tool_calls` / `toolCalls` 的兼容形态与字段优先级：

| 上游需要的值 | 接受的入站字段（按优先级） | 说明 | 证据 |
|---|---|---|---|
| `id` | `id` → `toolCallId` | 只判 `trim()` 后非空，输出保留原字符串 | `blocks.rs:245`、`:251` |
| `name` | `function.name` → `toolName` → `name` | 只判 `trim()` 后非空，输出保留原字符串 | `blocks.rs:254`、`:264` |
| `arguments` | `function.arguments` → `toolParams` → `arguments` → `""` | `??` 语义；显式 `null` 跳过 | `blocks.rs:269`、`:280` |

`tool_calls` 缺失或 JS 假值→无调用；非数组→400“assistant.tool_calls 必须是数组”；`type` 是字符串且不是 `function` 时→400“assistant.tool_calls[{index}].type 只支持 function”；`id` 缺失→400“tool_call 缺少 id”；`name` 缺失→400“tool_call 缺少 function.name”（`blocks.rs:218`、`:226`、`:238`、`:252`、`:265`）。

`arguments` 必须是 JSON 对象或能解析成对象的字符串：字符串原样返回，对象转紧凑 JSON；显式 `null`→`"{}"`；缺失→空字符串。字符串不合法（不能解析、不是对象、深度/危险键）统一报 400“...必须是 JSON 对象字符串”；对象含深度/危险键时透出具体原因；数字/数组/布尔报 400“...必须是 JSON 对象”（`blocks.rs:297`、`:316`、`:322`、`:327`、`:334`）。

**A.4 tool**

上游消息逐字段为 `type:"tool"`、`messageId`、`content`、`finished`，可选顶层 `requestedToolName`；`content` 内是单个 `tool_result` 块（`messages.rs:344`、`:351`）。`requestedToolName` 只为对齐原实现产物保留，源码说明它不进上游、也不参与指纹（`messages.rs:325`、`:327`）。

`tool_result` 块的键为 `type`、`toolCallId`、可选 `toolName`、`toolResult`（`messages.rs:345`、`:350`）。

- `tool_call_id` 缺失或全空白报 400“messages[{index}] tool_call_id 缺失”；同时兼容 `toolCallId`（`messages.rs:330`、`:335`）。
- 消息级 `name` 会 `trim()`，非空时同时写入块的 `toolName` 和顶层 `requestedToolName`；缺失时不产生这两个键（`messages.rs:338`、`:347`）。
- 结果文本取值顺序为 `content` → `toolResult` → `result`，用 `??` 语义：显式 `null` 跳过，`content:""` 命中空串，三者都缺返回空串（`blocks.rs:386`、`:391`）。
- 结果数组：空数组→空串；全字符串→`\n` 连接；全 text/output_text 块→各块 `text` 用 `\n` 连接；其它→整体紧凑 JSON（`blocks.rs:396`、`:400`、`:407`、`:422`）。
- 非字符串标量结果报 400“messages[{index}].content 必须是字符串或 JSON 结构”（`blocks.rs:426`）。

**A.5 messageId、finished、合并与配对**

- `messageId`：客户端 `id` 是非空字符串时原样使用（不 trim），否则生成随机 UUID；空串也要兜底（`messages.rs:671`、`:673`）。
- 上游收紧后空 `messageId` 会以 HTTP 200 + 业务码 `1005010001` 拒绝，文案含“messageId 不能为空”（`messages.rs:663`、`:665`）。
- `finished`：只有显式布尔 `false` 才是 false，其余（包括缺失、字符串 `"false"`）都是 true（`messages.rs:678`、`:680`）。
- 连续 tool 消息合并为一个 tool 消息的多个 `tool_result` 块，保留前一条的 `messageId` / `finished`（`messages.rs:387`、`:394`）。
- 相邻 assistant 只有在至少一条不含 `tool_use` 时才合并；两条都含 `tool_use` 保留原样，交给配对校验报错（`messages.rs:389`、`:390`）。
- assistant 产生待响应调用后，下一条必须是 tool 结果或 user；遇到 user 时会补合成 tool 消息，文本固定为 `[工具调用被用户中断]`（`messages.rs:66`、`:460`、`:463`）。
- 每个 `tool_result.toolCallId` 必须匹配一个待响应调用，否则报 400“messages[{index}] 的 tool_call_id 没有待响应的 assistant tool_call”（`messages.rs:519`、`:523`）。
- 若 tool 块已有 `toolName` 且与 assistant 声明不一致，报 400“messages[{index}] 的 tool name 与 assistant tool_call 不一致”；一致或缺失时用 assistant 的 `toolName` 回填（`messages.rs:528`、`:533`、`:541`）。
- 重复 `tool_call_id` 报 400“messages[{index}] 重复的 tool_call_id: {call_id}”（`messages.rs:444`、`:446`）。
- 尾部仍有待响应调用且 `allow_trailing_tool_calls=false` 时报 400“最后一条 assistant tool_call 缺少对应的 tool 结果”（`messages.rs:476`、`:478`）。

## B. 图片输入块

图片只认内容块 `type:"image_url"`；`assistant` / `system` / `developer` 会在各自“只允许文本”的校验处拒绝（`messages.rs:267`、`:215`）。

| 入站形态 | 接受条件 | 输出 | 证据 |
|---|---|---|---|
| `image_url` 为对象 | 取对象内 `url` 字符串 | `imageUrl:{url,detail}` | `blocks.rs:120`、`:126` |
| `imageUrl` 为对象 | 同上，作为驼峰回显兼容 | 同上 | `blocks.rs:123` |
| `image_url` / `imageUrl` 为裸字符串 | 直接当 URL | `imageUrl:{url,detail:"auto"}` | `blocks.rs:125`、`:154` |
| `url` 以 `data:` 开头 | 必须是受支持的 Base64 图片 Data URL | 同上 | `blocks.rs:141`、`:172` |
| 其它 URL | 必须能被 `url::Url` 解析且 scheme 为 `http` / `https` | 同上 | `blocks.rs:147`、`:148` |

Data URL 的 MIME 子类型只接受 `png`、`jpeg`、`jpg`、`gif`、`webp`、`bmp`；类型部分大小写不敏感，正文必须非空且只含 base64 字符与空白（`blocks.rs:166`、`:185`、`:188`）。`data:` 前缀本身大小写敏感，`DATA:` 会落入 URL 分支并被拒绝（`blocks.rs:139`、`:141`）。

`detail` 只从对象形态的来源取；值必须在 `auto`、`low`、`high` 中，否则回落 `auto`；裸字符串没有 detail，同样得到 `auto`（`blocks.rs:44`、`:154`、`:158`）。

限制与报错：

| 条件 | 结果 / 文案 | 证据 |
|---|---|---|
| `url` 缺失、非字符串、全空白 | 400“图片消息缺少 image_url.url” | `blocks.rs:129`、`:133` |
| trim 后 URL 字节长度 `> 8*1024*1024` | 400“图片 URL 或 Data URL 超过大小上限” | `blocks.rs:41`、`:136` |
| Data URL 格式不合法 | 400“图片 Data URL 仅支持 png、jpeg、gif、webp、bmp 的 Base64 格式” | `blocks.rs:142` |
| 非 http/https URL | 400“图片 URL 仅支持 http/https 协议” | `blocks.rs:148` |
| URL 无法解析 | 400“图片 URL 格式无效” | `blocks.rs:151` |
| 不支持的块类型 | 400“不支持的消息内容类型: {type}” | `blocks.rs:95` |

未找到图片数量上限。8MB 是单条 URL 字符串长度上限，不是解码后图片大小上限（`blocks.rs:136`）。另有推断：源码注释称上游不拉取 http(s) 图片、图片必须内联为 Base64；该行为未真机复验（`src/server/core/providers/catpaw/image_compress.rs:4`、`:6`）。

## C. 图片压缩

压缩只处理 `data:image/...;base64,` 的内联图；`http(s)`、裸 base64、前缀大小写不符、正文含非法字符的输入原样返回（`image_compress.rs:116`、`:119`、`:180`）。

| 常量 | 取值 | 语义 | 证据 |
|---|---:|---|---|
| `COMPRESS_THRESHOLD_BASE64` | `60*1024` | base64 正文长度 `>=` 该值才压；`<` 直接返回 | `image_compress.rs:72`、`:123` |
| `TARGET_OUTPUT_BYTES` | `120*1024` | JPEG 二进制长度 `<=` 该值即达标 | `image_compress.rs:74`、`:148` |
| `MAX_DIMENSION` | `1568` | 最长边上限，等比 inside 缩放、不放大 | `image_compress.rs:76`、`:218` |
| `MIN_DIMENSION` | `896` | 降尺寸下限 | `image_compress.rs:78` |
| `JPEG_QUALITY` | `80` | 首轮质量 | `image_compress.rs:80` |
| `MIN_QUALITY` | `55` | 质量下限 | `image_compress.rs:82` |
| `MAX_ATTEMPTS` | `4` | 最多编码 4 次 | `image_compress.rs:84` |

尺寸与质量序列为：`1568/80 → 1568/65 → 1176/55 → 896/55`。规则是每轮失败后先降质量 15（最低 55），从第 3 轮起（`attempt >= 1`）再把尺寸乘 `3/4`，最低 896（`image_compress.rs:144`、`:153`、`:154`、`:157`）。

| 情形 | 处理 | 证据 |
|---|---|---|
| 输出 `<=120KB` | 立即停止并采用该输出 | `image_compress.rs:148`、`:151` |
| 4 轮后仍超目标 | 采用最后一次输出，不无限重试 | `image_compress.rs:144`、`:159` |
| 压缩后 JPEG 字节数 `>=` 原解码图片字节数 | 返回原 Data URL | `image_compress.rs:161`、`:166` |
| 无输出、base64 解码失败、图片解码失败、单轮编码失败 | 返回原 Data URL | `image_compress.rs:133`、`:136`、`:145`、`:163` |
| 成功后 | 输出 `data:image/jpeg;base64,<...>`，只替换消息块的 `imageUrl.url`，`detail` 等保留 | `image_compress.rs:169`、`prepare.rs:165` |

依赖为 `image = 0.25`（`default-features=false`，特性 `jpeg`、`png`、`webp`）与 `base64 = 0.22`（`../Cargo.toml:80`、`:83`）。透明像素先按白底合成再编码 JPEG（`image_compress.rs:238`、`:262`）；SVG 等 image crate 不支持的格式解码失败后原样返回（`image_compress.rs:45`、`:207`）。

压缩器本身没有“超过多少直接拒绝”的上限；8MB 上限在更早的块归一化阶段执行（`blocks.rs:136`）。解码使用 image crate 默认 `Limits`（注释称 `max_alloc` 512MiB），超限返回错误并回退原图（`image_compress.rs:205`、`:208`）。

## D. 工具定义映射

| OpenAI `tools[]` | 上游 `toolConfigs[]` | 说明 | 证据 |
|---|---|---|---|
| `type:"function"` | 不输出 | 整条就是工具定义 | `tools.rs:9`、`:94` |
| `function.name` | `name` | 必填、校验后原样 | `tools.rs:115`、`:145` |
| `function.description` | `description` | 仅字符串时输出，截前 8000 个字符 | `tools.rs:147`、`:150` |
| `function.parameters` | `inputSchema` | `null`/缺失时默认 `{"type":"object","properties":{}}` | `tools.rs:132`、`:136` |
| — | `enable:true` | 固定启用 | `tools.rs:146` |
| — | `fromClient:true` | 固定标记客户端工具 | `tools.rs:154` |

校验规则：

| 字段 | 规则 | 违反时 | 证据 |
|---|---|---|---|
| `tools` | 缺失 / `null` → 空数组；非数组报错 | 400“tools 必须是数组” | `tools.rs:79`、`:86` |
| `tools[i]` | 必须是对象且 `type` 精确为 `function`，`function` 必须是对象 | 400“tools[{index}] 只支持 type=function” | `tools.rs:92`、`:97` |
| `function.strict` | `null` 视为未给；只允许 `false`；非布尔报错；`true` 报错 | 400“...strict 必须是布尔值” / “...strict=true 暂不支持” | `tools.rs:100`、`:103`、`:108` |
| `function.name` | 非空、长度 `<=128`、只含 ASCII 字母数字与 `_`、`.`、`-`；同名重复拒绝（大小写敏感） | 400“tools[{index}].function.name 无效” / “重复的工具名称: {name}” | `tools.rs:116`、`:118`、`:126` |
| `function.parameters` | 必须是 JSON 对象 | 400“...必须是 JSON Schema 对象” | `tools.rs:138` |
| schema 深度 | 从 0 起算，`>12` 报错 | 400“...嵌套过深” | `tools.rs:202`、`:203` |
| 危险键 | 任意层级禁止 `__proto__`、`constructor`、`prototype` | 400“...包含不允许的字段 {key}” | `tools.rs:213`、`:215` |

`description` 非字符串不会报错，只是不输出（`tools.rs:147`）。`parameters:{}` 合法，按原样作为 schema（`tools.rs:133`）。

`tool_choice` 的归一化与下发集：

| 入站值 | 归一化 | 下发的 `toolConfigs` | 收尾校验 | 证据 |
|---|---|---|---|---|
| 缺失 / `null` / `"auto"` | `Auto` | 全部 | 原样接受上游调用 | `tools.rs:43`、`:51`、`:171` |
| `"none"` | `None` | 空数组 | 上游若返回调用→502“tool_choice=none 时上游仍返回了 tool_call” | `tools.rs:52`、`:170`、`openai.rs:347` |
| `"required"` | `Required` | 全部；无工具→400 | 上游无调用→502“tool_choice=required 时上游未返回 tool_call” | `tools.rs:172`、`:174`、`openai.rs:354` |
| `{type:"function",function:{name}}` | `Function(name)` | 只保留同名工具；不存在→400 | 只保留同名上游调用；无匹配→502 | `tools.rs:54`、`:61`、`:180`、`openai.rs:360` |

`tool_choice` 字符串大小写敏感；对象里的 `name` 只判非空串、不 trim，全空白会被接受（`tools.rs:61`）。其它值统一报 400“tool_choice 只支持 auto、none、required 或指定 function”（`tools.rs:71`）。

`parallel_tool_calls` 只做类型校验：非 `null` 且非布尔报 400“parallel_tool_calls 必须是布尔值”；上游 turn 请求体没有对应字段，值本身不下发（`prepare.rs:81`、`:83`、`:85`）。

## E. 上游流转 OpenAI 响应块

**E.1 流式帧外形**

- 响应 id 为 `chatcmpl-` + 随机 UUID 去连字符后的前 24 个字符（`openai.rs:55`、`:57`）。
- 每帧为 `data: <json>\n\n`；`created` 是毫秒时间戳整除 1000 的整数秒；`object` 固定 `chat.completion.chunk`（`openai.rs:45`、`:47`、`:546`、`:547`）。
- 第一帧固定为 `delta.role="assistant"`，在进入上游事件循环前发出（`openai.rs:382`、`turn_executor.rs:357`、`:359`）。
- 只有 `delta` 非空对象时才发正文帧（`turn_executor.rs:301`、`:303`）。

**E.2 正文、思考、工具调用的增量**

上游的 `text`、`reasoningContent`、`toolParams` 都是累计值，不是增量（`openai.rs:19`、`:21`）。

| 输出字段 | 来源 | 产生规则 | 证据 |
|---|---|---|---|
| `delta.content` | 所有 `type:"text"` 块的 `text` 直接拼接 | 新值以旧值开头→取后缀；否则整段重发；完全相等→不发 | `openai.rs:442`、`:452`、`:559` |
| `delta.reasoning_content` | 所有 text 块的 `reasoningContent` 拼接 | 同上后缀差分 | `openai.rs:447`、`:453` |
| `delta.tool_calls` | `tool_use` 块 | 按 `toolCallId` 累积 `toolParams`，按首见顺序给 `index` | `openai.rs:473`、`:496` |

工具调用帧的精确生成：

| 场景 | 帧内容 | 证据 |
|---|---|---|
| 首次见到某 `toolCallId` | `{"index":n,"id":id,"type":"function","function":{"name":name,"arguments":""}}` | `openai.rs:503`、`:505` |
| 首次且参数非空 | 再追加 `{"index":n,"function":{"arguments":"<后缀>"}}` | `openai.rs:511`、`:512` |
| 后续看到同一 id 且有参数新增 | `{"index":n,"function":{"arguments":"<后缀>"}}` | `openai.rs:517`、`:518` |

`tool_use` 块缺少字符串 `toolCallId` 或 `toolName` 时，流式增量阶段直接跳过该块（`openai.rs:479`、`:482`）。`index` 是该 id 在首见顺序数组中的位置，从 0 开始（`openai.rs:496`、`:500`）。

**E.3 收尾、finish_reason、usage**

- 上游必须出现 `message.finished === true`；服务端关流后仍未完成→502“上游 SSE 在消息完成前结束”（`openai.rs:318`、`:319`）。
- 收尾时没有任何 assistant 消息→502“上游没有返回消息”（`openai.rs:321`、`:322`）。
- `finish_reason` 只有两种：无工具调用为 `"stop"`，有工具调用为 `"tool_calls"`；没有 `length`、`content_filter` 等分支（`openai.rs:325`、`:326`）。
- 收尾帧的 `delta` 是 `{}`，`finish_reason` 为上述值（`openai.rs:327`）。
- `stream_options.include_usage` 只认布尔 `true`；字符串 `"true"`、数字 `1` 都按 false（`openai.rs:61`、`:66`、`:69`）。
- `include_usage=true` 时再发一帧：`choices:[]`，顶层 `usage`；否则不发 usage 帧（`openai.rs:328`、`:330`、`:536`）。
- 最后追加 `data: [DONE]\n\n`（`openai.rs:41`、`turn_executor.rs:555`）。

usage 的来源是“最近一个事件”的 `usage` 或 `contextInfo.usage`，不是整轮累加（`openai.rs:412`、`:700`、`:703`）。计算如下（`openai.rs:716`、`:721`）：

```text
prompt = max(upstream_prompt, upstream_total - completion)   // 仅当 upstream_total > 0
total  = prompt + completion
```

字段回退为 `prompt_tokens|promptTokens`、`completion_tokens|completionTokens`、`total_tokens|totalTokens`；缺失按 0；数字先取 `i64`，失败再取 `f64.round()`（`openai.rs:707`、`:710`、`:713`、`:729`）。上游没有缓存字段，输出不包含 `cache_read_tokens`（`openai.rs:27`、`:695`）。若最近事件没有 usage，usage 帧回退为三个 0（`openai.rs:416`、`:417`）。

非流式响应固定包含 `usage`，即使请求没有 `include_usage`；正文为空时 `message.content` 为 `null`，思考非空才带 `reasoning_content`，工具为空才不带 `tool_calls`（`turn_executor.rs:602`、`openai.rs:609`、`:616`、`:618`、`:621`）。

**E.4 流内错误块**

流式响应一旦开始，HTTP 状态已经发出，失败只能写进流（`openai.rs:389`、`turn_executor.rs:576`）。错误帧形态为：

```json
{
  "id": "chatcmpl-...",
  "object": "chat.completion.chunk",
  "created": 1730000000,
  "model": "<display_name>",
  "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}],
  "error": {
    "message": "<上游文案>",
    "type": "<status<500 ? invalid_request_error : upstream_error>"
  }
}
```

证据：`openai.rs:391`、`:397`、`:401`、`:405`。错误帧后追加 `[DONE]`（`turn_executor.rs:581`、`:582`）。流内错误帧不带 `code` / `unifyCode`，HTTP 状态仍是 200。非流式路径则把 `CatPawError.status` 作为最终 HTTP 状态返回（`turn_executor.rs:472`、`:475`、`models.rs:79`）。

## F. 上游错误分类

| 来源 | 判定 | 映射结果 | 证据 |
|---|---|---|---|
| 入站参数错误 | 归一化 / 工具 / 模型校验 | HTTP 400 | `models.rs:47`、`:48` |
| 上游 HTTP 非 2xx | `400..500` | 原样保留 4xx | `models.rs:57`、`:58` |
| 上游 HTTP 非 2xx | 非 4xx（含 5xx、3xx） | 502 | `models.rs:58` |
| 传输失败 / 流中断 / 流提前结束 | 无 HTTP 状态可用 | 502 | `models.rs:52`、`turn_executor.rs:385` |
| 数据帧 `code` | 数字且不是 `0` / `200` | `httpStatus` 在 100..600 时用它，否则 502；带 `code`、`unifyCode` | `openai.rs:168`、`:170`、`:183`、`:185` |
| 数据帧 `code` | 非数字（如字符串 `"0"`） | 不判错，继续；有 `data` 则取 `data` | `openai.rs:161`、`:169`、`:195` |
| 事件内 `error` | 依次找 `error`、`data.error`、`result.error` | 同上状态归一；消息取 `message` 或 `msg` | `openai.rs:202`、`:208`、`:212`、`:220` |
| 上游返回重复 `tool_call_id` | assistant `tool_use` 重复 | 502“上游返回重复的 tool_call_id: {id}” | `openai.rs:645`、`:646` |
| `tool_choice` 收尾校验失败 | none/required/指定函数不符合 | 502 | `openai.rs:347`、`:354`、`:367` |

业务码错误的消息优先级是 `msg` → `message` → `上游 API 返回错误 code={code}`；状态字段是顶层 `httpStatus`（`openai.rs:171`、`:182`、`:183`）。事件内错误对象的消息优先级是 `message` → `msg` → `上游返回错误 code={code}`，状态字段是错误对象的 `httpStatus`（`openai.rs:208`、`:214`、`:220`）。

`CatPawError::to_gateway` 只把 `code` 作为网关的 `upstream_code` 传给客户端，`unifyCode` 不进入这个转换（`models.rs:79`、`:80`、`:81`）。

余额接口是独立口径：HTTP 401 或业务码 `4010` / `4011` → 401；其它非 2xx → 502；`code != 0` 或 `data` 为空 → 502；超时 → 504（`balance.rs:102`、`:104`、`:113`、`:114`、`:121`、`:128`）。

## G. 模型目录

**G.1 请求**

| 项 | 值 | 证据 |
|---|---|---|
| 方法 | `POST` | `catalog.rs:337` |
| 路径 | `/api/agent/maas/model-types` | `catalog.rs:46` |
| Base URL | `credentials::upstream_base_url()`，默认 `https://ai.catpaw.meituan.com` | `catalog.rs:338`、`mod.rs:81` |
| 请求体 | `{"tenant":"CatDesk","scene":"CATX_APP","env":"EXTERNAL"}` | `catalog.rs:53`、`:55`、`:56`、`:57` |
| 超时 | 30000 ms | `catalog.rs:62` |
| 凭证 / 头 | 与转发同一套 `request_headers`，`Accept: application/json` | `catalog.rs:310`、`upstream_http.rs:54` |

**G.2 响应字段与过滤**

响应先经 `unwrapApiData`，成功时 `data` 应是数组；不是数组→失败“上游返回的模型目录不是数组”，数组归一化后为空→失败“上游返回的模型目录为空”（`catalog.rs:363`、`:364`、`:367`、`:368`）。

| 上游字段 | 用途 | 证据 |
|---|---|---|
| `modelTypeId` | 转成输出 `modelType`（数字） | `catalog.rs:161`、`:233` |
| `extendedInfo.isAuto` | JS 真值判定；真则丢弃该条 | `catalog.rs:163`、`:164` |
| `provider` | trim 后大小写不敏感等于 `USER_CUSTOM` 则丢弃 | `catalog.rs:171`、`:174` |
| `modelTypeName` | 输出 `id`；trim 后必须非空，否则丢弃 | `catalog.rs:181`、`:186` |
| `extendedInfo.modelCaptionZhCN` | 展示名首选 | `catalog.rs:188` |
| `description` | 展示名次选 | `catalog.rs:195` |
| `extendedInfo.rateMultiplier` | 输出 `credits` | `catalog.rs:204` |
| `supportThinking` | 输出 `supportsReasoning` | `catalog.rs:214` |
| `parameterDefinitions[].id=="effort"` | `supportThinking` 缺失时推断支持思考 | `catalog.rs:216`、`:220` |
| `supportImage` | 输出 `supportsImages` | `catalog.rs:227` |
| `parameterDefinitions[].id=="context"` 的 `values[].value` | 取最大值为 `maxInputTokens` | `catalog.rs:243`、`:244` |
| `parameterDefinitions[].id=="context"` 的 `defaultValue` | 输出 `defaultContextWindow` | `catalog.rs:247`、`:294` |

`isAuto`、`supportThinking`、`supportImage` 都用 JS 真值语义；因此字符串 `"false"` 也是真（`catalog.rs:500`、`:505`）。`rateMultiplier` 是数字字符串或数字且能解析为 f64 时输出 `x{原文本} credits`；字符串尾零保留，`"0.00"` 变 `x0.00 credits`，非数字/空串则省略 `credits`（`catalog.rs:260`、`:269`、`:272`）。

归一化后的条目字段为：`id`、`name`、`supportsImages`、`supportsReasoning`、`supportsToolCall:true`、`kind:"chat"`，可选 `modelType`、`credits`、`maxInputTokens`、`defaultContextWindow`（`catalog.rs:224`、`:229`、`:230`、`:235`、`:238`、`:245`、`:248`）。未找到 `maxOutputTokens` 的赋值。

**G.3 缓存与兜底**

- 缓存 15 分钟：`15 * 60 * 1000` ms（`catalog.rs:65`）。
- 非强制刷新且已有非空清单、`fetched_at>0`、未过期→直接 `unchanged`（`catalog.rs:319`、`:321`、`:323`）。
- 失败保留上一份成功清单，不清空；成功后写内存与持久化缓存（`catalog.rs:28`、`:30`、`:377`）。
- 进程首次初始化从持久化缓存恢复（`catalog.rs:74`、`:85`、`:87`）。
- 没有可用 token 时跳过刷新，返回 `unchanged`，不算失败（`catalog.rs:328`、`:333`）。
- 远程为空时 `/v1/models` 回落到静态表（`catalog.rs:396`、`:398`）。
- 远程条目若没有 `modelType`，命中静态表时用 `host_model_id` 补；仍没有数字 ID 的条目被过滤，不广告（`catalog.rs:415`、`:417`、`:434`）。

静态兜底清单只有两条（`models.rs:146`、`:156`）：

| `id` | `name` | `host_model_id` | 图片 | 思考 | `context_windows` | 默认 context | 证据 |
|---|---|---:|---|---|---|---|---|
| `kimi-k3` | `Kimi-K3` | 83 | true | true | 空（不支持 context） | 无 | `models.rs:148`、`:150`、`:153` |
| `glm-5.3-flash` | `GLM-5.3-Flash` | 91 | true | true | `204800`、`512000`、`1024000` | `1024000` | `models.rs:157`、`:159`、`:162`、`:163` |

**G.4 modelType 与名称匹配**

三档解析顺序（`models.rs:230`、`:237`）：

1. 静态表命中：用 `host_model_id`，`display_name=id`，`entry=Some`（`models.rs:243`、`:245`、`:247`）。
2. 远程目录命中：用条目自带的数字 `modelType`，`display_name` 用目录规范 `id`，`entry=None`（`models.rs:255`、`:256`、`:264`、`:265`）。
3. 纯数字字符串：原样作为上游 ID，`entry=None`（`models.rs:270`、`:274`）。
4. 都不命中：400“CatPaw 上游不支持模型 {model}（可用: {ids}）”（`models.rs:281`、`:282`）。

静态名称匹配：`model` 为数字时按 `host_model_id`；字符串 trim 后空→不命中；纯整数→按数字 ID；否则做“小写 + 空白/下划线/点→连字符”的归一化，同时比较 `id` 与 `name`（`models.rs:170`、`:173`、`:183`、`:194`、`:198`）。远程匹配只做 `trim().to_lowercase()` 后精确比较 `id` 或 `name`，不把下划线/点转连字符（`catalog.rs:117`、`:126`、`:129`）。

静态表优先于远程目录：即使远程给了不同的 `modelTypeId`，只要静态表命中，就使用 83/91（`models.rs:243`、`:245`）。

**G.5 思考档位**

请求字段按 `reasoning_effort` → `reasoningEffort` → `effort` 取第一个非 `null`，trim + 小写后必须是 `low`、`high`、`max` 之一，否则 400“reasoning_effort 仅支持 low / high / max”（`models.rs:295`、`:303`、`:307`、`:308`）。映射绑定使用 6 档归并：`minimal|low→low`、`medium|high→high`、`xhigh|max→max`；未知等级返回 None，不注入（`models.rs:323`、`:336`、`:340`）。

**G.6 上下文档位**

显式候选字段依次为 `context_window`、`contextWindow`、`context_length`、`contextLength`、`/model_params/context`、`/modelParams/context`、`/request_context/modelParams/declarativeParams/context`、`/requestContext/modelParams/declarativeParams/context`；取第一个非 null 且 trim 后非空的（`models.rs:363`、`:364`、`:373`、`:376`）。

| 别名 | 归一值 | 证据 |
|---|---|---|
| `200k`、`204800` | `204800` | `models.rs:345`、`:346` |
| `500k`、`512000` | `512000` | `models.rs:347`、`:348` |
| `1m`、`1024k`、`1024000` | `1024000` | `models.rs:349`、`:350`、`:351` |

显式值先 trim + 小写；不在别名表→400“context_window 仅支持 200K / 500K / 1M”（`models.rs:384`、`:388`、`:390`）。没有显式值时用静态条目的 `default_context_window`；没有默认值则不发送 context（`models.rs:379`、`:381`）。

模型支持集来自静态 `entry.context_windows`；空集→400“模型 {display_name} 不支持 context_window 参数”；非空但不含目标档位→400“模型 {display_name} 不支持请求的上下文长度”（`models.rs:392`、`:393`、`:399`、`:400`）。因此远程目录独有的条目即使列表里给了 `maxInputTokens`，显式 context 仍会被拒，因为 `entry=None`（`models.rs:266`、`:392`）。

## H. 凭据

**H.1 auth.json 路径与读取**

| 项 | 事实 | 证据 |
|---|---|---|
| 目录 | `homedir()/.meituan-catpaw`；Windows 优先 `USERPROFILE`，否则 `HOME`，再否则 `.` | `credentials.rs:70`、`:80`、`:81` |
| 文件 | `~/.meituan-catpaw/auth.json` | `credentials.rs:75` |
| 根结构 | 必须是 JSON 对象 | `credentials.rs:226`、`:227` |
| 认证字段 | `auth.accessToken`、`auth.loginType` | `credentials.rs:229`、`:232`、`:241` |
| 账号字段 | `account.uid`、`account.loginName` | `credentials.rs:230`、`:248`、`:253` |

读取防御按顺序执行：`symlink_metadata` 失败→中文错误；符号链接拒绝；非普通文件拒绝；大小必须 `(0, 64KB]`；UTF-8 / JSON 解析失败拒绝；根不是对象拒绝（`credentials.rs:197`、`:207`、`:210`、`:213`、`:222`、`:224`、`:226`）。

字段校验：`accessToken` 必填，trim 后非空、字符数 `<=8192`、不含 `\r`、`\n`、`;`；`uid` / `loginName` 各自 trim 后 `<=256` 字符且不能含这三类字符；两者至少一个非空（`credentials.rs:57`、`:61`、`:62`、`:241`、`:283`、`:288`、`:289`、`:268`）。

`loginType` 取 `auth.loginType`，转字符串、trim、小写；空或 `passport` 放行，其它值报“当前 CatPaw 登录方式 {login_type} 暂不支持自动直连”（`credentials.rs:232`、`:238`、`:239`）。

`uid` 回退：`account.uid` 非空时用它；否则用 `account.loginName`；两者都空则报错（`credentials.rs:258`、`:268`、`:273`）。

缓存策略：不缓存，每次实时 `read_to_string`；源码明确原因是桌面端重新登录会立刻改写文件，读旧 token 的代价更大（`credentials.rs:30`、`:33`、`:222`）。`modified_at` 仍从文件元数据取毫秒值（`credentials.rs:216`、`:220`）。

`desktop_summary()` 实际返回 `uid`、`loginName`、`tokenTail`、`modifiedAt` 四个键；注释声称还有 `name`，代码没有写（`credentials.rs:298`、`:303`、`:307`）。

**H.2 整份 JSON 导入接受的形态**

`add_catpaw_account` 接受 JSON 对象，三种形态（`src/server/core/account_store/catpaw_accounts.rs:95`、`:97`、`:99`、`:102`）：

| 形态 | 识别字段 | 证据 |
|---|---|---|
| 扁平 | `token` / `accessToken` / `access_token`、`uid` / `userId`、`loginName`、`name` | `src/server/core/account_store/catpaw_accounts.rs:97`、`:98` |
| 原项目账号记录 | 上述字段 + `id`、`tokenTail`、`addedAt`、`updatedAt`；uid 缺失时用 `id` 兜底 | `src/server/core/account_store/catpaw_accounts.rs:99`、`:101`、`:156` |
| 整份 auth.json | `auth.loginType`、`auth.accessToken`、`account.uid`、`account.loginName` | `src/server/core/account_store/catpaw_accounts.rs:102`、`:103` |

token 候选顺序为 `object.token`、`accessToken`、`access_token`、`auth_token`、`auth.accessToken`、`auth.token`、`auth.access_token`；错误标签只用 `token` / `accessToken` / `access_token`（`src/server/core/account_store/catpaw_accounts.rs:139`、`:145`、`:149`）。uid 候选为 `object.uid`、`userId`、`account.uid`、`account.userId`、`object.id`；`loginName` 取 `object.loginName` 或 `account.loginName`（`src/server/core/account_store/catpaw_accounts.rs:151`、`:154`、`:159`）。

账号 id 取“uid 优先，否则 loginName”；`object.id` 会先进入 uid 候选，因此只有 `id` 的记录可生成账号 id，但落库的 `uid` / `loginName` 可能仍为空（`src/server/core/account_store/catpaw_accounts.rs:163`、`:187`、`:241`、`:242`）。落到请求头时，`user-uid` 只在 uid 非空时发送（`upstream_http.rs:74`、`:75`）。

导入时的 `loginType` 取 `auth.loginType` 或顶层 `loginType`，同样只允许空 / `passport`，否则 400“暂不支持 CatPaw 登录方式 {login_type}（仅支持 passport）”（`src/server/core/account_store/catpaw_accounts.rs:126`、`:133`、`:135`）。

手工账号记录会保存 `accessToken` 和 `tokenTail`，来源标记为 `manual`；余额旧字段 `balanceToken` / `balanceCookie.token2` 只在存在时写入（`src/server/core/account_store/catpaw_accounts.rs:243`、`:244`、`:251`、`:258`）。桌面端账号记录不落 token，凭证每次实时读 auth.json（`src/server/core/account_store/catpaw_accounts.rs:312`、`:313`、`:409`、`:411`）。

**H.3 凭证来源与请求头**

没有指定账号时，环境变量 `CATPAW_COOKIE` / `CATPAW_USER_UID` 优先；否则读桌面端实时登录态（`adapter.rs:455`、`:465`、`:466`、`:471`）。指定账号时走账号记录；记录带 `desktop:true` 或 id 为 `desktop-auth` 时仍实时读 auth.json（`credentials.rs:336`、`:344`、`:349`、`:55`）。

普通账号记录的 uid 取 `record.uid`，为空再取 `record.loginName`，否则空串（`credentials.rs:365`、`:371`、`:379`）。`user-uid` 的值就是这份 `CatPawCredentials.uid`；空串时不发该头（`conversation.rs:108`、`upstream_http.rs:74`）。

环境变量路径有一个源码与注释不一致，重实现必须注意：注释反复写从 Cookie 串解析 `X-Passport-Token=`，实际常量是 `x-passport-token=`，匹配不到就把整串 Cookie 当 token（`credentials.rs:126`、`:128`、`:138`、`:151`）。若用户传 `CATPAW_COOKIE=X-Passport-Token=xxx`，按当前代码会得到整串而非 `xxx`。

## I. 余额

| 项 | 值 | 证据 |
|---|---|---|
| 端点 | `GET https://catx.nocode.cn/api/gateway/credit/balance` | `balance.rs:58`、`:59` |
| 鉴权头 | `X-Auth-Token: <token>` | `balance.rs:64`、`:66`、`:89` |
| 其它头 | `Accept: application/json`、`gray-set: new-agent-sdk` | `balance.rs:88`、`:90`、`:72` |
| 超时 | 15000 ms | `balance.rs:62` |

token 解析顺序：先用 `credentials::snapshot_for` 的转发凭证；失败再用账号记录 `balanceToken`；再回退 `balanceCookie.token2`；都没有→“未配置”（`balance.rs:166`、`:171`、`:177`、`:193`、`:181`）。

响应字段与输出映射：

| 上游字段 | 输出 | 证据 |
|---|---|---|
| `code` | `0` 才算正常；`4010` / `4011` 视为凭证失效 | `balance.rs:111`、`:114`、`:128` |
| `message` | 业务错误文案 | `balance.rs:222`、`:224` |
| `data.availableCredits` | `available` 与 `wallets[0].balance`，字符串或数字都接受 | `balance.rs:135`、`:146`、`:244` |
| `data.userPlan` | `subscription` | `balance.rs:132`、`:152` |
| `userPlan.planName`，否则 `planId` | `subscription.name` | `balance.rs:208`、`:210` |
| `userPlan.expireTime` | `subscription.expireAt` | `balance.rs:214` |
| `userPlan.autoRenew` | `subscription.autoRenew` | `balance.rs:216` |
| `userPlan.pro` | `subscription.pro` | `balance.rs:217` |

输出还有 `unit:"credits"`、`wallets`、`raw.balance`；没有 `totalCredits` / `frozenCredits` / `expiredCredits`，缺失就保持缺失，不造零（`balance.rs:133`、`:143`、`:145`、`:148`、`:153`）。

## J. 常量

| 常量 | 取值 | 证据 |
|---|---|---|
| 默认上游 Base URL | `https://ai.catpaw.meituan.com` | `mod.rs:81` |
| `M-APPKEY` | `fe_com.sankuai.catpaw.external.front` | `mod.rs:99`、`upstream_http.rs:63` |
| 客户端版本 `X-Agent-Version` | `1.0.1` | `mod.rs:96`、`upstream_http.rs:66` |
| `toolVersion` | `2.0.2` | `mod.rs:92` |
| `mode` | `CATX_APP` | `mod.rs:88` |
| `source` | `CatX` | `mod.rs:85` |
| `permissionMode` | `unsafeBypassPermissions` | `conversation.rs:82` |
| `enableHeartBeat` 头 | `true` | `upstream_http.rs:65` |
| `gray-set` 头 | `new-agent-sdk` | `upstream_http.rs:64` |
| 目录 `tenant` / `scene` / `env` | `CatDesk` / `CATX_APP` / `EXTERNAL` | `catalog.rs:55`、`:56`、`:57` |
| 中断合成结果 | `[工具调用被用户中断]` | `messages.rs:66` |

请求头集合为 `Accept`、`Content-Type: application/json`、`M-TRACEID`（每次新 UUID 去连字符）、`M-APPKEY`、`gray-set`、`enableHeartBeat`、`X-Agent-Version`；有 token 时加 `Cookie: X-Passport-Token=<token>`；有 uid 时加 `user-uid`（`upstream_http.rs:55`、`:57`、`:59`、`:63`、`:64`、`:65`、`:66`、`:69`、`:71`、`:74`）。客户端的 `authorization` / `cookie` 不透传（`upstream_http.rs:52`）。

requestContext 不是固定对象，只在 round 请求体里、且 effort 或 context 非空时出现（`conversation.rs:536`、`:543`、`:545`）：

```json
{
  "requestContext": {
    "modelParams": {
      "declarativeParams": {
        "effort": "high",
        "context": "1024000"
      }
    }
  }
}
```

round 与 turn 的固定字段分布：

| 字段 | round | turn | 证据 |
|---|---|---|---|
| `conversationId`、`source`、`modelType`、`mode`、`permissionMode`、`toolVersion` | 有 | 有 | `conversation.rs:440`、`:443`、`:446`、`:447`、`:448`、`:449` |
| `messages` | 有 | 无（turn 用 `message`） | `conversation.rs:522`、`:445` |
| `turnRequestId`、`action:"turn"` | 无 | 有 | `conversation.rs:442`、`:444` |
| `toolConfigs`、`availableTools` | 无 | 有 | `conversation.rs:450`、`:451` |
| `systemPromptContext`、`rulesMessage` | 有（条件） | 有（条件） | `conversation.rs:452`、`:458`、`:527`、`:533` |
| `requestContext` | 有（条件） | 无 | `conversation.rs:544`、`:440` |

超时：round / event 等短请求 30s；`turn/stop` 3s；turn SSE 总超时 15 分钟；目录请求 30s；余额 15s（`upstream_http.rs:38`、`:41`、`:48`、`catalog.rs:62`、`balance.rs:62`）。

心跳只找到两个事实：请求头 `enableHeartBeat:true`，以及 SSE 解析器忽略无法解析的行（注释称可能有心跳/注释帧）。没有找到心跳发送间隔或心跳常量（`upstream_http.rs:65`、`openai.rs:149`）。

## K. 真实抓包样本

未找到。检索范围为 `D:\Desktop\AI\Agent\.scratch\recon\agent2api` 下的 `*.rs`、`*.md`、`*.json`、`*.jsonl`、`*.mjs`、`*.ts`、`*.har`、`*.saz`、`*.pcap`、`*.ndjson`、`*.log`，并排除 `node_modules`、`target`、`ui`、`dist`；未命中 `toolUseBlock`、`CatPaw SSE data:`、CatPaw 请求体样本或抓包文件。`toolUseBlock` 在参考实现中也没有命中，实际字段是 `tool_use`。

可作为“上游形态说明”的只有源码注释，不是抓包，不能当作线上样本。其内容是：

```text
user:      { type:"user",      messageId, content:[text | image_url], finished }
assistant: { type:"assistant", messageId, content:[text | tool_use],  finished }
tool:      { type:"tool",      messageId, content:[tool_result],      finished }
```

证据：`src/server/core/providers/catpaw/messages.rs:8`、`:9`、`:10`、`:11`。

## L. 重实现必须知道的其他规则

- 归一化顺序固定：先逐条归一化，再合并相邻 tool / assistant，再抽离 system/developer 并做工具配对（`messages.rs:138`、`:142`）。system/developer 出现在任何对话消息之后都报 400（`messages.rs:420`）。
- `tool_calls: []` 是合法空数组；`has_tool_fields` 对它仍判为“携带工具字段”，所以 system/developer/user 上出现空数组也会被拒（`messages.rs:650`、`:653`）。
- `tool_calls` 的 `id` 只校验 trim 后非空，但输出保留原始字符串（不 trim）；`name` 同样只判 trim 空，输出原名（`blocks.rs:245`、`:251`、`:254`、`:264`）。
- `arguments` 的三种空值语义不同：缺失→空字符串；显式 `null`→`"{}"`；字符串 `""`→校验成 `{}` 但返回空字符串（`blocks.rs:269`、`:280`、`:301`、`:316`、`:327`）。
- assistant 顶层 `reasoning_content:null` 会回落到 `reasoningContent`；但 `reasoningContent:null` 会被当作“给了非字符串”而报 400（`messages.rs:278`、`:282`）。
- 内容块里的 `reasoningContent` 与 `reasoning_content` 都认；两者同时存在时蛇形后写覆盖驼峰（`blocks.rs:82`、`:84`、`:88`）。
- SSE 只解析单行 `data:` JSON，按 `\n` 切行；`[DONE]`、空行、非 `data:` 行、非法 JSON 都忽略（`openai.rs:108`、`:112`、`:137`、`:140`、`:148`）。
- 流式增量是累计值的后缀差分；新值不以旧值开头时整段重发，不能假设上游只增不改（`openai.rs:433`、`:563`、`:565`）。
- usage 取“最近一个事件”，不是整轮最后一个带 usage 的事件；如果最后一个事件没有 usage，会得到三个 0（`openai.rs:412`、`:415`、`:416`）。
- 静态模型表优先于远程目录，且远程独有模型不能通过显式 context 校验；列表里的 `maxInputTokens` 不等于请求层已允许该档位（`models.rs:243`、`:266`、`:392`）。
- `CATPAW_COOKIE` 的解析实现与注释不一致：代码匹配 `x-passport-token=`，不是 `X-Passport-Token=`（`credentials.rs:126`、`:138`）。
- 目录的 `isAuto` / `supportImage` / `supportThinking` 用 JS 真值；字符串 `"false"` 会被当作真，过滤或能力位都会与直觉不同（`catalog.rs:164`、`:214`、`:227`、`:505`）。
- 工具调用返回后不向上游报 `completed`，只释放占用，等待客户端带 tool 结果续接；普通回答才报 `completed`（`turn_executor.rs:483`、`:495`、`:541`、`:553`）。
