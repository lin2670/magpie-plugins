# 小浣熊插件对齐上游 0.1.11 与违规治理背景适配（0.11.0）

日期：2026-12-28
状态：已发布（0.11.0，2026-12-28；109 pass / 0 fail；已推送 master、发布 npm 官方源并同步 npmmirror，本机已换回 npm 产物 magpie-raccoon-auth@0.11.0 并真机验证）
目标包：`packages/raccoon-auth`（版本 0.10.0 → 0.11.0）

## 1. 背景与已核验事实

### 1.1 上游仓库与时间线

- 官方 WASM 插件仓库：`https://github.com/ProvidersPlugin/Agent2Providers`（分支 `beta`，目录 `wasm/raccoon/`，AGPL-3.0-only）。
  - 证据：官方索引 `Agent2Bot/Agent2plugin` 的 `plugins/agent2api-wasm-raccoon.json` `homepage` 指向该路径；宿主 `aimod-cc/Agent2API` 的 `plugin_host/install.rs` 编译期公钥 `official-2026` 注释确认签名私钥只在该发布方与插件仓库的 GitHub Actions secret；官方 Release `wasm-raccoon-v0.1.11` 的 `raccoon.wasm` sha256 为 `35351bb7b00a796609615e1ff73c4b46fdea7a7464471366d3c0d5f98b67bc94`，与本机 `~/.agent2api/plugins/agent2api-wasm-raccoon/0.1.11/raccoon.wasm` 完全一致。
- 0.1.11 提交 `e39f18a`（2026-12-26 17:31）早于官方公告《关于开展违规账号专项治理的公告》（2026-12-27 23:16）。截至 2026-12-28，`origin/beta`（`5f4daaf`）在 12-26 之后未再改 `wasm/raccoon/`。

### 1.2 上游 0.1.11 的核心改动与源码细节

1. **客户端默认版本**：`config.rs` `DEFAULT_CLIENT_VERSION` 从 `v1.2.9` 改为 `v1.3.0`。
2. **默认主站域名**：`endpoints.rs` `ORIGIN = "https://www.xiaohuanxiong.com"`（0.1.7 起因 issue #84 改的；火山引擎 WAF 在部分网络对裸域返回 `X-TT-System-Error: 3` + 空 body 的 403）。本插件 0.10.0 默认仍是裸域。
3. **`200114`（模型服务受限 / `raccoon_model_service_denied`）**：
   - 触发：业务码 `code == 200114`（含 `error.code` / `providerCode` / `upstream_code`），典型为 HTTP 403 `{"error":{"code":200114,"message":"当前请求无权访问模型服务"}}`。
   - **语义纠偏（官方 issue #117，2026-12-27，仍 open 无官方回复）**：实测出现 `200114` 时，同一 IAM 账号在官方桌面客户端聊天正常，且积分/签到/余额/目录全通；插件内任何模型、甚至纯聊天单条 user 消息都稳定 403。因此它不是「整号封禁」也不是「登录过期」，而是**对话模型服务通道/条款准入未开放或被拒**（确切原因上游也未定论）。上游插件文案「上游已限制该账号的模型服务访问」是硬编码推断措辞，我们不复用该误导措辞。
   - 上游处理：插件内 chat 收到 `200114` **不做 confirm、不做 refresh**，直接抛出 HTTP 403 带 `providerCode = raccoon_model_service_denied`；在 `provider.info` 里声明规则给宿主选路器：账号级冷却 `fallbackSeconds: 300`、指数退避封顶 `fallbackCapSeconds: 1800`、`action: "switch_account"`、语义 `service_restricted`。
4. **边缘防火墙 403（`raccoon_edge_403`）**：
   - 触发：HTTP 403 且响应头带 `x-tt-system-error`（`network.rs` 置 `edge_403`），或 403 非 JSON（空 body / HTML 页），或 403 JSON 无业务 code 且 message 缺失/为 HTML/空对象/null；排除认证错误（401/`authentication`）、`200114`、`200901`、`AGREEMENT_REQUIRED` 等已知业务码。
   - 上游处理：不 refresh；规则冷却 `fallbackSeconds: 60`、指数退避封顶 `600s`、`action: "switch_account"`；文案注明「出口 IP 或请求触发上游防火墙拦截，非登录过期，可尝试切换代理或稍后重试」。错误文本先剥 `<script>/<style>` 与 HTML 标签，再对 `Bearer ...` 和 `eyJ...` JWT 串脱敏（截断放在脱敏之后）。
5. **`200901`（IAM 需确认后重试）**：
   - 上游在 **四处**遇到 `code == 200901` 时调 `iam::confirm(token)` 并**原样重试一次**（`confirmed` 防死循环）：chat `open_stream`、通用请求 `network::request_timeout`、`checkin` 的 `raw_with_iam`、拉 `user_info` 的 `iam::profile`。
   - `iam::confirm` 流程（`iam.rs:99-112`）：先调 `ensure_work_agreement(token)`，然后 `POST {origin}/api/web/auth/v1/iam/confirm`，请求头为 `config::page(false)` + `Accept: application/json` + `X-Raccoon-Language: zh`，**请求体为 `{}`**；成功判 `2xx && code == 0`（数字 0，区别于 work/access 的字符串 `"OK"`）。
6. **首登奖励不塞进每日调度**（`checkin.rs:4` 注释原文：`首次电脑/手机奖励在 onboarding 独立入口，不塞进每日调度`）：
   - 上游 `checkin` 完全不请求 `/login/points/grant`；`onboarding.rs` 独立入口用 **POST（无 body）**，头为 `config::page(mobile)`（desktop 即 `raccoon-work` + `desktop-<os>` + 当前版本号）。
   - 本插件 0.10.0 却是在 `checkin` 里用 `getJSON`（**GET**）同时请求 desktop 和 mobile（伪装 `app-android`/`v1.0.3`）两个接口。这既偏离上游，又属于公告重点治理第③类「非正常手段获取积分」的高危画像。
7. **上游置顶公告 #62**：官方明确不通过伪造官方系统提示词/注入 `Box-Agent` 形态/绕过验证码来对抗上游封控。因此本插件**不做** box-agent 头伪装、不做可信设备心跳、不做 TLS 指纹伪造。

### 1.3 本机现状（2026-12-28 实测）

- magpie 本地路由日志（12-22 至 12-28）：近 7 天无真实 `200114` 或边缘 403 记录，仅有本地节流 429 与上游 `499/999990` 超时。`200114` 分支只能用 fake 与单测验证，不在真机人为触发。
- magpie 本地网关 `/v1/models`：racoon 模型均已默认带 `tool_call: true`，上游 issue #117 提到的 `supportsToolCall=false` 问题不影响本插件，不改。
- 本机当前网络无 token 探测裸域与 `www` 域名均正常回 nginx `401` JSON（未触发 WAF），改默认 `www` 属于预防性对齐。

## 2. 实施范围与精确规则

### 2.1 身份与主站默认值

- `DESKTOP_CLIENT_VERSION` 默认从 `v1.2.9` 改为 **`v1.3.0`**（`RACCOON_DESKTOP_VERSION` 环境变量仍可覆盖）。chat、accountHeaders、IAM 同步生效。
- `llmBase()` 默认 `https://www.xiaohuanxiong.com/api/web/llm/v2`，`mainOrigin()` 默认 `https://www.xiaohuanxiong.com`（`RACCOON_LLM_BASE_URL`、`RACCOON_MAIN_SITE_URL`、`RACCOON_AUTH_API_BASE` 覆盖逻辑不变）。`DAILY_CLAIM_HINT` 等给用户的网页链接文案保持 `https://xiaohuanxiong.com/work` 不变。
- 首登奖励头修正（若显式开启）：desktop 用 `accountHeaders(token)`（`raccoon-work` + `desktop-<os>` + `DESKTOP_CLIENT_VERSION`），**方法改为 POST、无 body**；不再使用硬编码 `v1.0.0`。

### 2.2 `200901` → `iamConfirm` + 单次重试（四处统一）

新增模块级函数 `iamConfirm(token, auth = null)`：
1. `token = stripBearer(token)`；非空且为 IAM token（`isIamToken`）才执行 `ensureWorkAgreement(token, auth)`（非 IAM token 也照发 `iam/confirm` 但跳过 work 条款检查？——**严格对齐上游**：上游 `iam::confirm` 对所有 token 都调 `ensure_work_agreement`（内部对非 IAM 是 no-op）再发 `iam/confirm`。故此处不限制 IAM，任何非空 token 都发 `POST /api/web/auth/v1/iam/confirm`）。
2. 请求头：`{ ...accountHeaders(token, "application/json"), "X-Raccoon-Language": "zh", "Content-Type": "application/json" }`。
3. 请求体：`"{}"`。
4. 超时 15s。若 401 / `iamExpired` 抛 `expired("小浣熊登录态已过期，请重新登录")`；若命中 `riskControl` 则 `parkAccount` 并抛错；若网络异常或其它非 `2xx && code == 0`（注意 `payload.code` 或 `payload.error.code` 解析为数字 `0`）抛 `Error("小浣熊 IAM 身份确认失败（/iam/confirm）：" + iamMessage(payload))`。

新增模块级辅助 `needsIamConfirm(text, payload)`：
- 从 `payload.code` 或 `payload.error.code`（或正则兜底解析文本中的 `"code": 200901`）取业务码，判断数值是否等于 `200901`。
- 必须在 `riskControl`（200108/200109）之后判断，确保 `200109` 永远不会被当成 `200901` 重试。

四处接入（每处独立 `confirmed` 单次标志）：
1. **chat 非 2xx / JSON 响应**：`loader.fetch` 收到 `res` 后、判断 `!res.ok` 分支之前（`riskControl` 检查之前先检查 `200901`？注意顺序：若 `riskControl` 命中必须先 park；若 `code === 200901` 且 `!confirmed`，先读 body 判断 `200901`，取消剩余流，调 `iamConfirm` 并重发 `ask(...)` 一次）。chat 每次调用最多 `iam/confirm` 1 次。
2. **`getJSON`**：读取 `text` 后，先做 401 / `riskControl` / `200114` / 边缘 403 判定，再对 `code === 200901` 执行一次 `iamConfirm` + 重发。重发后的响应不再触发第二次 confirm。
3. **`fetchProfile`（`user_info`）**：第一次 `user_info` 返回若 `code === 200901`，调 `iamConfirm` 后重发一次（仍保持整体 best-effort 外层 try/catch 返回 `{}`）。非 IAM token 遇到 `200901` 同样尝试（上游 `iam::profile` 要求 IAM，而通用接口不要求；对非 IAM token 若 `/iam/confirm` 失败只记日志不外抛，仍走原 `!res.ok` / 返回 `{}` 兜底）。
4. **`checkin` 的 `user_info`（`ensureDevice` 中的 `EP_USER_INFO`）与 `bindDevice`**：通过把 `ensureDevice` 里的 `fetch(user_info)` 与 `bindDevice` 改为内部共用的 `authJson(method, path, token, body, timeoutMs, auth)` 辅助函数获得统一 `200901` 单次重试能力。为控制改动面，`ensureDevice` 对 `iamConfirm` 失败仅吞掉并保留原响应（probe 本来就是尽力而为）；`bindDevice` 遇到 `200901` 也走一次 confirm 重试，失败返回 `false`（不抛）。

### 2.3 `200114` 与边缘 403：识别、冷却、返回 429 让 magpie 换号

#### 2.3.1 业务码与分类判定

新增常量与函数：
- `CODE_MODEL_SERVICE_DENIED = 200114`
- `isModelServiceDenied(text)`：匹配 `"code": 200114`（含字符串 `"200114"`、`error.code` 为 200114、`providerCode: "raccoon_model_service_denied"`），**且不误伤正文内容**（非 2xx 响应或带 `error` 对象时判定；流内 `error` 帧同样可判）。
- `isEdge403(status, headers, text, payload)`：仅当 `status === 403` 且不属于认证错误、`riskControl`、`200114`、`200901`、`AGREEMENT_REQUIRED` 时：
  - 响应头 `x-tt-system-error` 非空 → true；
  - 或响应体 trim 后为空、以 `<` 开头（HTML）、`payload` 为 null、或 `payload` 是不含任何 `code`/`error.code`/`biz_code` 的对象（如 `{}` 或无 code 的 WAF 文本）→ true。
  - 若 `payload` 明确带有业务 `code` 或 `biz_code`（如 `AUTH_ACCOUNT_DISABLED` 或其它明确业务码），返回 false（走普通 403 业务错误分支，不当作边缘 WAF 403）。

#### 2.3.2 冷却状态与持久化

复用现有按账号隔离的 `parkStates` 思路，但**独立存储、不触发 200109 的 4 小时封禁与慢启动、不持久化到 `restrictedUntil`/`restrictedCode` 字段**（避免与 200109 的 4h 文案和 slow-start 混淆），而是：
- 内存 Map `softParks = new Map()`（`key = accountKey(auth, token)` → `{ until, kind: "model_denied" | "edge_403", failures, message }`）。
- 跨进程持久化到账号记录的**新字段** `softCoolUntil`（number，ms 时间戳）与 `softCoolKind`（string），由 `client.auth.set` 尽力写入（`softCoolPersister` 挂钩，与 `parkPersister` 同机制，失败静默）。读取时同时认内存 `softParks` 和 `auth.softCoolUntil`（`softCoolUntil > Date.now()` 即生效）。
- **冷却时长（严格对齐上游 0.1.11 的基准与封顶）**：
  - `model_denied`（200114）：第 1 次 300s（5 分钟），同一冷却刚过期后短期内再次触发（或连续未恢复）指数退避：`300 * 2^(failures-1)` 秒，**封顶 1800s（30 分钟）**。为简单可测：`failures` 记录在 Map 中，若距离上次冷却结束已超过 30 分钟则重置为 1。
  - `edge_403`：第 1 次 **60s**，指数退避封顶 **600s（10 分钟）**，重置换算同上。
- **不设额外恢复慢启动**（不进入 `slowStates`）。

#### 2.3.3 触发时的返回形态（chat 与 getJSON）

- **chat（`loader.fetch`）**：
  1. 发请求前先检查 `softCoolUntil`（与 `adoptPark` 并列）：若仍在冷却中，直接本地返回 `errorResponse(429, message, retryAfterSeconds)`，**不打上游**。
  2. 请求返回非 2xx 或 JSON 错误包（含 HTTP 200 + `application/json` 错误包）时：识别出 `200114` 或边缘 403 → 计算冷却、写 `softParks` 并触发 `softCoolPersister` → 释放 `release()` → 返回 **`HTTP 429`**，body 为 `{ error: { message, type: "rate_limit_error", code: "raccoon_model_service_denied" | "raccoon_edge_403" } }`，响应头带 **`Retry-After: <剩余秒数>`**。
     - 之所以回 429 而非 403：本插件（`loader.fetch`）在 magpie 里表现为一账号一 provider（实测路由日志 `id: "raccoon@RaccoonXxx"`），回 429 让 magpie 宿主对当前账号做 cooldown 并立刻换下一个 raccoon 账号，而不是 1 分钟短休后又来重试；插件内部的 `softParks` 同时保证即使网关没拦住，下一次也不会真打上游。
  3. SSE 流内 `error` 帧：在 `rewriteModel` 的 `line()` 和 JSON 分支里补充 `200114` 检查——若流内收到 `200114`（尚未输出 `model` 前或已输出后），仍照常 park `softParks` 并向上抛错/返回错误帧（HTTP 头已发 200 时无法改状态码，用 SSE `error` 帧携带 `status: 429` / `code: "raccoon_model_service_denied"` 让网关按流内错误处理，至少保证 `softParks` 生效使后续调用本地拦截）。
  4. 错误文案示例：
     - `model_denied`：`小浣熊模型服务通道未授权或被拒（200114：当前请求无权访问模型服务），非登录过期、刷新凭据无法解除；该账号冷却约 N 分钟，期间请换其它小浣熊账号或到官方客户端确认通道状态。`
     - `edge_403`：`小浣熊出口 IP 或请求触发上游边缘防火墙拦截（HTTP 403），非登录过期；冷却约 M 秒后重试或切换网络出口。（<脱敏剥离 HTML 后的短摘要>）`
- **getJSON / 账号接口**：遇到 `200114` 或边缘 403 同样写入 `softParks`（并持久化 `softCoolUntil`），抛带 `softCool: true` 与 `message` 的错误；`checkin` 捕获后落入 `triggerError` / `billsError` 并返回 `outcome: "failed"`，文案清晰可读。

### 2.4 池级级联刹车（仅限真风控 200108/200109）

- 新增模块级 `poolBrakeUntil = 0`、`POOL_BRAKE_MS = 30 * 60e3`（30 分钟）。
- `parkAccount(code, ...)` 中：当 `code === 200108 || code === 200109` 时设置 `poolBrakeUntil = Date.now() + POOL_BRAKE_MS`。
- `throttleLimits(key, now)` 中：若 `poolBrakeUntil > now`，该账号的非日累计短窗阈值（`per5`、`per30`、`tpm1`、`tpm5`）在现有 `slowStates` 折算基础上**再乘以 1/2**（即两个机制叠加时各号阈值为正常的 1/8）。日累计 `tpmDaily` 不参与池级砍半（对齐 buddy-proxy 实测结论）。
- `resetRiskControl()` 同时重置 `poolBrakeUntil = 0` 和清空 `softParks`。

### 2.5 首登奖励移出 `checkin` 与 POST 修正

- 默认 `checkin` **不再**请求任何 `/login/points/grant`，也不再输出「新手奖励」字样，只汇报每日积分（`outcome` 为 `done` / `captcha` / `claimed` / `failed`）。
- 环境变量开关（默认均关）：
  - `RACCOON_ONBOARDING_ON_CHECKIN=1`：在 `checkin` 里顺带领取未结算的 **desktop** 首登奖励（`POST`，body 无，`accountHeaders`）。
  - 仅当同时 `RACCOON_MOBILE_LOGIN_GRANT=1` 时才一并请求 **mobile** 首登奖励（`POST`，body 无，`app-android` + `v1.0.3`）。
  - 保留台账字段 `onboardingGrants`（`granted:false` 也视为已结算，写回 `client.auth.set`）。
- `checkin` 中对 `user_info` 调用也已通过 `getJSON` 或 `authJson` 覆盖 `200901` 重试（见 2.2）。

### 2.6 `ensureWorkAgreement` 内存缓存（10 分钟）

- 新增模块级 Map `workAgreedAt = new Map()`（`token` 或 `accountKey` → `timestamp`）。仅在 **`allowed === true` 或 confirm 成功（`code === "OK"`）** 时记录 `Date.now()`；10 分钟内（`WORK_AGREEMENT_CACHE_MS = 10 * 60e3`）同一 token 再次调用 `ensureWorkAgreement` 直接返回，不再打 `GET /products/work/access`。
- 网络异常、401、风控、其它失败**不写缓存**。
- `resetRiskControl()` 清空 `workAgreedAt`，保证测试互相隔离。
- 对 `iamConfirm` 的影响：`iamConfirm` 内部调用 `ensureWorkAgreement` 若命中 10 分钟缓存会跳过 work/access 检查，但仍照常发 `POST /iam/confirm`（`/iam/confirm` 本身就是独立端点，不依赖缓存跳过）。

### 2.7 不在范围（明确不做）

- 不做 `Box-Agent` 标题头、`acp-v1-` Session-ID 伪装（遵守上游 #62 原则，避免拼出非官方头组合）。
- 不做可信设备心跳 `devices_current_heartbeat`，不在 chat 加 `X-Client-Device-ID`。
- 不做 TLS ClientHello 伪造、不改图片接口。
- 不在收到 `200114` 时自动调 `/iam/confirm` 或 `work/agreements/confirm` 重试（上游也未做，避免无证据重试增加请求密度）。
- 不启用每日积分的任何接口代领或验证码绕过。

## 3. 测试决策

沿用现有测试接缝（`bun:test` + `fake.mjs` 本地 HTTP 服务 + `loader.fetch` 直调），**不需要用户额外确认新接缝**：

1. `fake.mjs` 扩展：
   - `state.iamConfirm = { status: 200, body: { code: 0 } }`、`iamConfirmCalls`、`iamConfirmBodies`；路由 `POST /api/web/auth/v1/iam/confirm`（放在鉴权检查之后）。
   - `state.chatResponse`（可选函数或队列）：允许测试指定下一次或前 N 次 chat 返回 `{ status, body, headers, sseFrames }`；未配置时走默认 SSE 成功流。
   - `state.jsonFailures`（可选 map `pathname → array of { status, body, headers }` 或次数）：让 `setting_info` / `user_info` / `bills` 第一次回 `200901`、第二次回正常响应，验证 `200901` 重试与只重试一次。
   - `grantMethods: []`：记录 `/login/points/grant` 的请求方法（验证开启开关时为 `POST`）。
   - `reset()` 重置以上全部新增状态。
2. `index.test.mjs` 修改既有断言并新增测试：
   - 既有 `v1.2.9` 断言改为 `v1.3.0`（第 303、1390、1442 行附近）。
   - 既有「IAM work agreement」顺序测试：`workAccessCalls` 因 10 分钟缓存需注意同一 `access` token 复用问题（`afterEach` / 各 test 内 `fake.state.reset()` 不触发 `_internal.resetRiskControl()` 的地方注意清缓存，必要时在 `resetRiskControl` 里清并在相关测试中显式调用）。
   - 修改「checkin 触发首登奖励」旧测试：默认 `checkin` 断言 `grantCalls === 0`、`saved.onboardingGrants` 不变；新增显式开启 `RACCOON_ONBOARDING_ON_CHECKIN=1` 的测试断言只发 desktop `POST`（不发 mobile `GET`），`afterEach` 清理该环境变量（已有 `afterEach` 恢复 `fake.state.models` 与 env）。
   - 新增 `200114` 测试：chat 首包 403 `{"error":{"code":200114,...}}` → 返回 HTTP 429、带 `Retry-After`、文案含 `200114` 且不含误导性的「整号封禁」；紧接着第二次请求**本地返回 429 且 `fake.state.chatCalls` 不增加**；验证 `softCoolUntil` 通过 `client.auth.set` 持久化到账号对象；验证不触发 `refreshCalls`。
   - 新增边缘 403 测试：`x-tt-system-error: 3` + 空 body、403 HTML 页面（含 `<script>` 和假 JWT）→ 返回 429 + `Retry-After`、文案不含 HTML 标签且 JWT 被脱敏为 `[已隐藏]`；对比「403 带明确业务 code」不误判为边缘 403。
   - 新增 `200901` 测试：chat 首包 `{"code":200901}` → 调一次 `/iam/confirm`（断言 body 恰为 `"{}"`、头含 `x-raccoon-language: zh`）→ 重发 chat 成功 200，chat 上游请求恰好 2 次，`iamConfirmCalls === 1`；`200901` 连续出现两次只 confirm 一次；`getJSON`（setting_info）与 `user_info` 遇 `200901` 各 confirm 重试一次。
   - 新增池级刹车测试：A 账号触发 `200109` 后，`throttleLimits` 下另一健康 B 账号的 `per5`/`tpm1` 减半；而 `200114` 冷却**不**触发池级刹车。
   - 新增 `ensureWorkAgreement` 缓存测试：同一 IAM token 连续两次调用只打 1 次 `work/access`（`allowed: false` 确认成功也缓存）。

## 4. 验收与发布步骤

1. `cd packages/raccoon-auth && bun test` 全绿，`node --check index.mjs` 通过。
2. `package.json` 版本改为 `0.11.0`，`README.md` 同步更新默认值 `v1.3.0`、`www` 域名、200114/边缘 403/200901 行为、首登奖励默认移出 checkin 及环境变量说明。
3. 本地换装：备份 `~/.config/magpie/plugins.json` 与 `plugin-auth.json`，`magpie plugin install <本地路径>`，重启网关（只杀 `gui` / `host-` / `workbuddy-tasks` 进程），真机低频验证 1–2 次普通对话（含 `reasoning_effort` 改写）。真机确认后再询问是否提交 git / 发 npm（用户本轮只授权了本地实施与测试；提交与 npm 发布按惯例在验证后执行——若用户要求直接发布再执行）。

## 5. 实施与验证记录（2026-12-28）

- **测试**：`cd packages/raccoon-auth && bun test` → **109 pass / 0 fail / 572 expect()**（基线 94 个测试更新为适配 v1.3.0 / 首登奖励移出 checkin，新增 15 个 `upstream 0.1.11 alignment` 用例）。`node --check` 对 `index.mjs`、`fake.mjs`、`index.test.mjs` 均通过。
- **主会话独立核验中发现并修掉的问题**：
  1. 初版对 HTTP 200 JSON 非流式回复在 `loader.fetch` 内直接返回，漏了 `rewriteModel` 的 `model` 回写（被旧测试抓住，已修）。
  2. 初版对 HTTP 200 JSON 正常回复用短语匹配风控，正文引用「检测到异常调用」会被误判 park（被旧测试 `merely mentions the wording` 抓住，已修为 2xx 非 error 包只认精确业务码）。
  3. 本地软冷却拦截的 429 初版漏带 `error.code`（`raccoon_edge_403` / `raccoon_model_service_denied`），已补。
- **本地换装**：备份 `~/.config/magpie/plugins.json.bak-before-0.11.0-20261228-100445` 与 `plugin-auth.json.bak-before-0.11.0-20261228-100445`；`magpie plugin rm magpie-raccoon-auth@0.10.0` → `magpie plugin add D:\Desktop\AI\magpie-plugins\packages\raccoon-auth`，`plugins.json` 当前 spec 为本地路径；重启网关（只停 `gui`/`host-`/`workbuddy-tasks` 进程）后 `/v1/models` 返回 6 个 raccoon 模型。
- **真机低频验证（经网关 127.0.0.1:3425 + 直调默认 `www` 域名）**：
  - 网关流式 `raccoon/sn-deepseek-v4-1-flash-1214`（`reasoning_effort: low`）：HTTP 200，1.54s 返回，SSE 完整到 `[DONE]`、带 `reasoning_content` 与 usage，模型名正确回写。
  - 不带测试环境变量直调默认 `https://www.xiaohuanxiong.com` + `v1.3.0` 非流式 `chat/completions`：HTTP 200（约 1.5s），正常返回内容；`checkin`（`RaccoonElizabeth`）320ms 返回 `outcome: "captcha"`（今日尚未手动领分），未请求任何 `/login/points/grant`。
  - `plugin-auth.json` 确认无探针写入的 `softCool*` / `restrictedUntil` 残留；临时探针文件已全部删除。
- **发布与换回 npm 产物（2026-12-28 用户指令「先本机安装测试后再提交推送发布」）**：
  - 发布前复验：本地路径 spec、109 pass / 0 fail；网关对未勾选模型（`sn-glm-5-3-flash`）返回 magpie 自身的 permission_error 403（与插件无关），换已勾选 `raccoon/sn-kimi-k3-2-flash` 网关返回 HTTP 200。
  - git：提交 `82acb45 raccoon 0.11.0: align with agent2api 0.1.11`（仅含 raccoon 5 文件 + 本 spec，未裹挟仓库其它改动），已推送 master（`fc4d2cd..82acb45`）。
  - npm：官方源 `npm publish --registry=https://registry.npmjs.org` 返回 `+ magpie-raccoon-auth@0.11.0`，约 170 秒后官方源可查 `0.11.0`，请求 npmmirror 同步后 npmmirror 亦返回 `0.11.0`。
  - 换装：备份 `plugins.json.bak-before-npm011-<时间戳>` 后执行 `magpie plugin rm <本地路径>` 与 `magpie plugin add npm:magpie-raccoon-auth@0.11.0`；当前 `plugins.json` spec = `magpie-raccoon-auth@0.11.0`，已安装 `package.json` 版本 = `0.11.0`。
  - 换装重启网关后真机验证：`raccoon/sn-kimi-k3-2-flash` + `reasoning_effort: low` 流式请求返回 HTTP 200（1.13s），正常收到 `chatcmpl-` 帧与 `finish_reason: "length"`（因 `max_tokens:16` 被思考 token 用完）。
