# magpie-raccoon-auth

小浣熊（Raccoon，商汤 xiaohuanxiong.com）的 magpie provider 插件：登录、模型清单、聊天转发、积分余额与每日积分状态（2026-12-09 起每日积分需在客户端手动领取，插件只报告是否已领）。

请求形态移植自 [aimod-cc/agent2api](https://github.com/aimod-cc/agent2api)（MIT）的 `providers/raccoon`，按 magpie 插件 API 重写。

## 安装（本地自用）

```
magpie plugin add ./packages/raccoon-auth
magpie plugin login raccoon     # 选「网页登录」/「从 agent2api 导入」/「手动粘贴 token」
```

## 能力

- **登录**：`网页登录`（无需 agent2api：打开小浣熊官方授权页登录，再从 DevTools Network 面板读 `authorization_code` 响应里的授权码，拼成 `office-raccoon://auth/callback?code=…&state=…` 粘回来（裸授权码亦可），state 逐字校验后经 `login_with_authorization_code` 换 token 对；授权码一次性，200035=已失效需重新点授权取新码。官方 SPA 登录成功后只在内存里拼回调地址并尝试唤起客户端——没装官方客户端时地址栏不会有任何回调链接，因此只能从 DevTools 取码）、`从 agent2api 导入`（读本机 `~/.agent2api/agent2api.db`，只读不写回；多账号时列表选择）或 `手动粘贴 token`。
- **续期**：token 是 IAM 签发的（JWT `iss` 以 `/iam` 结尾）时**不可续期**。实测（2026-12-02）：拿 IAM token 打 `POST /api/web/auth/v1/refresh`，返回 HTTP 200 / code 0，但给回的**就是原样的那张 JWT**（同 jti、同 exp），不延长任何有效期 —— 早先在这个端点上看到的 429 是账号级风控，不是续期失败。agent2api 的 `credentials.renewable()` 同样要求 `!iam(accessToken)`。所以 IAM token 只能用满 30 天，插件不再对它调 refresh，到期直接提示重新登录。到期后的续期只有三条路：① 手机号+密码走 `POST /api/iam/v1/auth/login/password/phone`（密码 AES-CFB 加密，实测端点存在）；② 重跑网页授权页（本插件已支持）；③ 读官方桌面客户端的实时登录态 `~/.box-agent/config/auth.json`（装了客户端才有）。非 IAM 的旧式 token 仍按原逻辑滚动续期。
- **聊天**：`POST {llmBase}/chat/completions`，OpenAI 兼容 body 经思考档位归一化（见下条）后转发，其余字段透传，SSE 流式；上游回帧中的 `model` 名回写为请求名。
- **IAM 200901 确认重试**：chat、`getJSON`（签到/余额等通用接口）、`user_info`（登录读资料与设备探测）遇到业务码 `200901` 时，先调 `POST /api/web/auth/v1/iam/confirm`（请求体 `{}`、头带 `X-Raccoon-Language: zh`；IAM token 会先跑 work 条款检查）确认身份，然后**原样重试一次**（每个请求最多 1 次，不循环）。`200901` 与风控 `200109` 严格区分：`200109` 仍走整号封禁冷却，绝不触发 `iam/confirm`。
- **模型通道受限 200114 与边缘防火墙 403（软冷却）**：对齐参照实现 agent2api 0.1.11 的错误分类思路，但文案按上游（厂商）issue #117 的事实写清——
  - `200114`（HTTP 403 `当前请求无权访问模型服务`）：是**模型服务通道未授权/未对该登录态开放**，不是登录过期也不是整号封禁（同 token 官方桌面端与积分/目录接口往往仍正常）。插件**不 refresh、不调 confirm**，只把该账号的模型调用软冷却 300s（指数退避、封顶 1800s）；聊天接口对本次返回 **HTTP 429 + `Retry-After`** 让网关立即换其它小浣熊账号，冷却期内再次发起**模型对话**本地直接拦截不打上游；**积分查询、签到状态、余额查询等非模型接口不受模型通道软冷却预检拦截**（0.11.1 修正）。冷却持久化在账号记录的独立字段 `softCoolUntil` / `softCoolKind`（不与 200109 的 `restrictedUntil` 混淆，也不触发解封慢启动）。SSE 流内 `error` 帧含 `200114` 时同样记入软冷却。
  - 边缘 403：响应头带 `x-tt-system-error`（火山引擎 WAF），或 403 返回空 body / HTML 页 / 无任何业务 code 的 JSON（排除明确带业务码或认证错误的 403）。按出口 IP/链路拦截处理：冷却 60s（封顶 600s），返回 HTTP 429 + `Retry-After`；错误文案先剥掉 HTML 标签/`script`/`style` 并脱敏 `Bearer`/JWT，绝不把整页 WAF HTML 原样吐给客户端。带明确业务码的普通 403 原样返回 403。
  - 上述两类软限制都**不会**触发下面的池级刹车，也**不会**在收到 200114 时盲目调 `iam/confirm` 重试（上游 0.1.11 同样不做）。
- **思考档位（`raccoon_thinking_level`）**：对齐官方 1.2.9+ / agent2api 0.1.4+ 的托管协议。目录条目 `params.raccoon_thinking`（`managed` / `supported` / `can_disable` / `display_levels` / `default_level`）声明该模型可用的档位（`off`、`level_1`…`level_5`），插件归一化为内部 `raccoonThinking` 元数据（不进 magpie 模型配置）并用于决定模型的 `reasoning`。发往上游前，把请求里 magpie 传来的 `reasoning_effort` / `reasoningEffort` / `reasoning` / `thinking` / `enable_thinking`（含 `extra_body` 内）按模型声明的 levels 就近映射为顶层 `raccoon_thinking_level` 并清除这些原生字段；`off`/`none` 在 `can_disable:true` 的模型上发 `off`、在不可关的模型上收敛为 `level_1`；未知模型按 1..5 档直接映射。显式 `raccoon_thinking_level` 原样保留。冲突或非法控制（未知档位、开关与档位矛盾、`extra_body` 非对象、缺 `model` 等）本地直接回 400，不打上游、不计入节流窗口。目录声明 `managed:false` 的模型保留旧式原生字段路径（`thinking` / `low_high` 家族按旧规则改写）。
- **客户端身份（风控相关）**：token 由**桌面端**授权页签发（`login_source=desktop`、`appname=办公小浣熊客户端`）且是 IAM token，所以请求必须呈现**桌面客户端**身份。头字段移植自 [ProvidersPlugin/Agent2Providers](https://github.com/ProvidersPlugin/Agent2Providers) 的 `wasm/raccoon/src/config.rs` 与 `conversation.rs`（它们是从官方 办公小浣熊客户端 逆向的，当前默认跟随参照实现 agent2api 0.1.11 的 `v1.3.0`），关键三项：`X-Client-Channel: official`、`X-Client-Name: @raccoon/office-desktop`、以及每轮对话必带的 `X-RACCOON-Session-ID` / `X-RACCOON-Turn-ID`（会话 id 同一段对话内稳定、turn id 每轮新生成）。另配完整的 `X-Stainless-*`（python SDK 指纹）与 `X-Client-Version: v1.3.0`。此前用的 web 客户端那套（Chrome 版本号 + `x-client-device-id` + `Origin`/`Referer`）是 Coding2API 从浏览器端逆向的，配在桌面签发的会话上自相矛盾，`200109 非官方客户端` 反复触发 —— 已弃用。
- **RaccoonWork 附加服务条款（仅 IAM token）**：IAM 签发的 token 调 `GET {mainOrigin}/api/iam/v1/products/work/access`（头 `accountHeaders` + `Accept-Language: zh` + `X-Raccoon-Language: zh`）检查条款是否已同意；未同意（`allowed:false` / `AGREEMENT_REQUIRED` / 403）时发一次无 body 的 `POST .../products/work/agreements/confirm`。在 `user_info`（登录读资料）、设备绑定前、签到（`setting_info` 前）三处检查（不进聊天热路径），并加 **10 分钟内存缓存**：`allowed:true` 或条款确认成功后同一 token 10 分钟内不再重复打 `work/access`；`allowed:true` 不发 confirm。401/`AUTH_TOKEN_EXPIRED` 等鉴权码按登录过期抛出（`fetchProfile` 属 best-effort 返回 `{}`）；`AUTH_ACCOUNT_DISABLED` 抛「小浣熊账号已被禁用」；风控码（200108/200109）照常 park 账号；网络异常静默通过；确认失败带上游 message。非 IAM token 完全跳过。
- **账号级风控（200108 / 200109）**：两者都是 HTTP 429 + `"type":"rate_limit_error"`，但**不是限流**——整号被定性，降并发、退避重试、换模型、换 IP 全部无效，每次重试都会被记成新的异常调用并延长封禁。插件按业务码（`"code": 200108/200109`，SSE 流内错误帧同样识别）把**该账号**整号停手：冷却期内不发任何上游请求（含 token 续期），200109 取 4h、200108 取 12h（前者文案「几小时」，后者实测封禁中位 388min、24h 内）。冷却状态按账号隔离（`accountId` → `userId` → JWT `sub` → access token 哈希），一个账号被禁不会连坐同进程里的其它账号。冷却窗口同时写进账号（`restrictedUntil` / `restrictedCode`）——宿主在 loader 重建或进程重启后仍能读到同一冷却。封禁返回的 429 带真实剩余秒数的 `Retry-After`（不再硬编码 300s），让网关把账号休满真实封禁窗口。普通 429（`user_model_rate_limited`）不触发。
- **设备绑定（风控相关）**：网页会话初始是 `session_without_bound_device`（`trusted=false`、`needs_bind=true`），浏览器登录后立刻把它绑到本机。插件首次使用时会 `GET /api/web/auth/v1/user_info` 读 `trusted_device`，仅在状态为 `unbound` 时调**一次** `POST /api/web/auth/v1/devices_current_bind`（body 里的 `client_device_id` 就是派生设备 id，`client_device_id_source` 要的是来源枚举 `"web"`，`push_permission` 只认 `"denied"`），成功后在账号上记 `deviceBound: true`，此后**永不重复绑定**——上游首次绑定会自行分配设备记录，再拿派生 id 去绑会被判 `device_session_mismatch`，绑定与心跳从此恒 400，账号永久锁死。`suspicious`（会话已绑在别的设备）只记录、不绑定，只能网页重登。
- **并发闸**：上游第 6 个同时在途的模型调用回 `429 user_model_rate_limited`（账号×模型窗口，恢复中位数 25min），而连续撞限流正是升级到账号级风控的路径。插件默认同时最多 2 个在途调用（`RACCOON_MAX_CONCURRENCY` 可调），许可一直持有到响应体读完（流式即整个流结束）才释放。
- **本地节流与慢启动（2026-12-07 风控加固）**：模型调用（仅 `chat/completions`，积分、目录、登录等只读接口不受影响）在离开进程前按账号做速率与 prompt token 两层预算检查，超限直接本地回 429（文案说明是本地节流并给出建议等待秒数），**被拒请求不打上游，也不计入任何窗口**。纯文本 token 量按 `ceil(字符数 / 3)` 估算，不改请求体去等精确 usage；多模态消息里的 `image_url` / base64 图片负载不按字符数虚估（按每张 1500 token 名义值计），避免一张截图被算成几十万 token 误触发本地限流（0.11.1）。本地节流返回的 429 带精确的 `Retry-After`（等待秒数）与 `type: "rate_limit_error"`；每次真正发往上游的模型请求（含 `200901` confirm 后或 `401` 续期后的重发）都会各自计一次额度，未发出的失败请求不扣额度。默认阈值不变（1 分钟 300 万 / 5 分钟 800 万 token、5 分钟 40 次 / 30 分钟 120 次）。

| 阈值 | 默认 | 覆盖变量 | 窗口口径 |
|---|---|---|---|
| 请求次数 | 5 分钟 40 次 | `RACCOON_MAX_PER_5MIN` | 滑动窗口 |
| 请求次数 | 30 分钟 120 次 | `RACCOON_MAX_PER_30MIN` | 滑动窗口 |
| prompt token | 1 分钟 3,000,000 | `RACCOON_TPM_1MIN` | `ceil(body 字符数/3)` 估算 |
| prompt token | 5 分钟 8,000,000 | `RACCOON_TPM_5MIN` | 同上 |
| prompt token | 24 小时 120,000,000 | `RACCOON_TPM_DAILY` | 同上 |

超出上限的**单个**请求在窗口为空时放行一次（占满该窗口，后续等它过期）；此前这种请求永远凑不进窗口，重试恒回「请约 1 秒后重试」。

封禁刚到期时（账号记录里 `restrictedUntil` 已过、且距解封不超过 24 小时）自动进入 **4 小时慢启动观察期**：上述五项阈值全部降为 1/4（5 分钟 10 次、30 分钟 30 次、1 分钟 75 万 / 5 分钟 200 万 / 日 3000 万 token），记录中的 `restrictedUntil` / `restrictedCode` 被清掉、改写为 `slowUntil`；观察期过后恢复正常阈值；更早的历史残留值（例如几天前留下的字段）不会触发观察期，避免健康账号被无谓限速。观察期长度用 `RACCOON_SLOW_START_MS`（默认 `14400000`，即 4 小时）可调。

**池级级联刹车**：任一账号触发 `200108` 或 `200109` 时，开启 30 分钟的池级刹车——本进程所有账号的短窗阈值（5 分钟/30 分钟次数、1 分钟/5 分钟 token）再减半（与慢启动的 1/4 叠乘），日累计 token 预算不变。`200114` 和边缘 403 **不会**触发池级刹车。
- **模型**：`GET {llmBase}/model_catalog`（失败时沿用上一份已知目录，没有缓存才回落到静态 10 个——agent2api 2026-12-08 快照，含 `raccoon-090dd3`、`sn-qwen4-max`、`sn-kimi-k3-1-pro` 等；重复名首个生效）。目录条目的 `params.raccoon_thinking` 决定 `reasoning` 与思考档位映射（缺失时按旧模型家族回退）。目录接口不是模型调用，封禁冷却期照样请求 —— 否则 deepseek/glm 这类模型会随冷却一起从列表里消失。
- **余额（usage）**：`GET /api/web/points/v1/balance` + `entitlement_info`。
- **每日签到（checkin）**：`GET /api/web/office/v3/setting_info`（web 会话身份），读其中的 `daily_point_claim`。**2026-12-09 起上游把每日积分从自动发放改成了手动领取**（在网页版或客户端点「领取积分」，要过阿里云验证码），所以插件只如实报告状态、不代领：
  - `status: "claimable"`（今日未领）→ `outcome: "captcha"`，并提示到小浣熊网页版或客户端点「领取积分」；
  - `status: "claimed"`（今日已领）→ `outcome: "done"`；
  - 接口没有 `daily_point_claim`（或不是 `enabled`）→ 沿用旧判定：`GET /api/web/points/v1/bills` 核对今日（北京时间）入账。

  插件不调用 `POST /api/web/points/v2/daily-claim/prepare` 与 `POST /api/web/points/v2/daily-claim`：领取请求要带验证码答案 `captcha_param`，后端会校验（伪造的回 `1000201 captcha_invalid`），只有真实浏览器会话能给出。需要自动领取时，由浏览器自动化在真实页面里点（本机为 `~/.raccoon-claim/claim.mjs`，每天定时运行）。
- **新手奖励（默认移出签到）**：对齐参照实现 agent2api `checkin.rs` 的「首次电脑/手机奖励在 onboarding 独立入口，不塞进每日调度」及 2026-12-27《关于开展违规账号专项治理的公告》（重点治理「通过非正常手段获取积分」），`checkin` **默认完全不发 `/login/points/grant` 请求**。确需补领一次性首登奖励时设 `RACCOON_ONBOARDING_ON_CHECKIN=1`：仅领 desktop 首登奖励（`POST`、无 body、`raccoon-work` 桌面身份头、当前 `v1.3.0` 版本号）；只有同时设 `RACCOON_MOBILE_LOGIN_GRANT=1` 才会一并领 mobile 首登奖励（`POST`、`app-android`/`v1.0.3`）。本地台账 `onboardingGrants` 规则不变（`granted:false` 也算落定，不再重发）。

## 与 agent2api 并存的注意

小浣熊的 refresh token 可能在每次刷新时轮换。同一账号同时由本插件与 agent2api 刷新，会互相作废对方保存的 token——**导入后建议在 agent2api 面板里停用小浣熊账号**，待本插件验证稳定后再退役 agent2api。

## 环境变量（测试 / 镜像用，与 agent2api 同名）

| 变量 | 默认 |
|---|---|
| `RACCOON_LLM_BASE_URL` | `https://www.xiaohuanxiong.com/api/web/llm/v2` |
| `RACCOON_MAIN_SITE_URL` | `https://www.xiaohuanxiong.com`（裸域在部分网络会被火山 WAF 403，故对齐参照实现 agent2api 0.1.7+ 用 `www`） |
| `RACCOON_AUTH_API_BASE` | `{MAIN}/api/web/auth/v1` |
| `RACCOON_MAX_CONCURRENCY` | `2`（同时在途的模型调用上限） |
| `RACCOON_MAX_PER_5MIN` | `40`（每账号 5 分钟模型调用上限） |
| `RACCOON_MAX_PER_30MIN` | `120`（每账号 30 分钟模型调用上限） |
| `RACCOON_TPM_1MIN` | `3000000`（每账号 1 分钟 prompt token 预算） |
| `RACCOON_TPM_5MIN` | `8000000`（每账号 5 分钟 prompt token 预算） |
| `RACCOON_TPM_DAILY` | `120000000`（每账号 24 小时 prompt token 预算） |
| `RACCOON_SLOW_START_MS` | `14400000`（封禁解除后的慢启动观察期，4 小时） |
| `RACCOON_DESKTOP_VERSION` | `v1.3.0`（`X-Client-Version`，官方客户端升级后覆盖） |
| `RACCOON_ONBOARDING_ON_CHECKIN` | 未设（默认不在 checkin 里领首登奖励；设 `1` 开启 desktop 首登奖励 POST） |
| `RACCOON_MOBILE_LOGIN_GRANT` | 未设（默认不碰移动端首登奖励；需与 `RACCOON_ONBOARDING_ON_CHECKIN=1` 同时设置才生效） |
| `RACCOON_CLIENT_VERSION` | `156.0.0.0`（仅设备绑定 body 使用） |
| `AGENT2API_DB` | `~/.agent2api/agent2api.db`（导入源，只读） |

`RACCOON_CLIENT_VERSION` 现在只影响设备绑定请求体；聊天与积分接口用的是桌面客户端身份，版本号常量在 `index.mjs` 的 `DESKTOP_CLIENT_VERSION`（官方客户端升级后需要跟着改）。

## 测试

```
cd packages/raccoon-auth && bun test
```

测试打到本地 fake 上游（`fake.mjs`），不触网、不使用真实 token。

## 许可

MIT。请求逻辑移植自 aimod-cc/agent2api（MIT）。
