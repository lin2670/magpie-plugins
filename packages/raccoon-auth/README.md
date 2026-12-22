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
- **思考档位（`raccoon_thinking_level`）**：对齐官方 1.2.9+ / agent2api 0.1.4+ 的托管协议。目录条目 `params.raccoon_thinking`（`managed` / `supported` / `can_disable` / `display_levels` / `default_level`）声明该模型可用的档位（`off`、`level_1`…`level_5`），插件归一化为内部 `raccoonThinking` 元数据（不进 magpie 模型配置）并用于决定模型的 `reasoning`。发往上游前，把请求里 magpie 传来的 `reasoning_effort` / `reasoningEffort` / `reasoning` / `thinking` / `enable_thinking`（含 `extra_body` 内）按模型声明的 levels 就近映射为顶层 `raccoon_thinking_level` 并清除这些原生字段；`off`/`none` 在 `can_disable:true` 的模型上发 `off`、在不可关的模型上收敛为 `level_1`；未知模型按 1..5 档直接映射。显式 `raccoon_thinking_level` 原样保留。冲突或非法控制（未知档位、开关与档位矛盾、`extra_body` 非对象、缺 `model` 等）本地直接回 400，不打上游、不计入节流窗口。目录声明 `managed:false` 的模型保留旧式原生字段路径（`thinking` / `low_high` 家族按旧规则改写）。
- **客户端身份（风控相关）**：token 由**桌面端**授权页签发（`login_source=desktop`、`appname=办公小浣熊客户端`）且是 IAM token，所以请求必须呈现**桌面客户端**身份。头字段移植自 [ProvidersPlugin/Agent2Providers](https://github.com/ProvidersPlugin/Agent2Providers) 的 `providers/raccoon/client_identity.rs` 与 `conversation.rs`（它们是从官方 办公小浣熊客户端 逆向的，当前跟随官方客户端 v1.2.9），关键三项：`X-Client-Channel: official`、`X-Client-Name: @raccoon/office-desktop`、以及每轮对话必带的 `X-RACCOON-Session-ID` / `X-RACCOON-Turn-ID`（会话 id 同一段对话内稳定、turn id 每轮新生成）。另配完整的 `X-Stainless-*`（python SDK 指纹）与 `X-Client-Version: v1.2.9`。此前用的 web 客户端那套（Chrome 版本号 + `x-client-device-id` + `Origin`/`Referer`）是 Coding2API 从浏览器端逆向的，配在桌面签发的会话上自相矛盾，`200109 非官方客户端` 反复触发 —— 已弃用。
- **RaccoonWork 附加服务条款（仅 IAM token）**：IAM 签发的 token 调 `GET {mainOrigin}/api/iam/v1/products/work/access`（头 `accountHeaders` + `Accept-Language: zh` + `X-Raccoon-Language: zh`）检查条款是否已同意；未同意（`allowed:false` / `AGREEMENT_REQUIRED` / 403）时发一次无 body 的 `POST .../products/work/agreements/confirm`。只在 `user_info`（登录读资料）、设备绑定前、签到（`setting_info` 前）三处按原频率各多一次 GET，不进聊天热路径；`allowed:true` 不发 confirm。401/`AUTH_TOKEN_EXPIRED` 等鉴权码按登录过期抛出（`fetchProfile` 属 best-effort 返回 `{}`）；`AUTH_ACCOUNT_DISABLED` 抛「小浣熊账号已被禁用」；风控码（200108/200109）照常 park 账号；网络异常静默通过；确认失败带上游 message。非 IAM token 完全跳过。
- **账号级风控（200108 / 200109）**：两者都是 HTTP 429 + `"type":"rate_limit_error"`，但**不是限流**——整号被定性，降并发、退避重试、换模型、换 IP 全部无效，每次重试都会被记成新的异常调用并延长封禁。插件按业务码（`"code": 200108/200109`，SSE 流内错误帧同样识别）把**该账号**整号停手：冷却期内不发任何上游请求（含 token 续期），200109 取 4h、200108 取 12h（前者文案「几小时」，后者实测封禁中位 388min、24h 内）。冷却状态按账号隔离（`accountId` → `userId` → JWT `sub` → access token 哈希），一个账号被禁不会连坐同进程里的其它账号。冷却窗口同时写进账号（`restrictedUntil` / `restrictedCode`），magpie 每次命令都是新进程，内存标记留不住——不落盘的话下一条命令又会去撞已封账号。普通 429（`user_model_rate_limited`）不触发。
- **设备绑定（风控相关）**：网页会话初始是 `session_without_bound_device`（`trusted=false`、`needs_bind=true`），浏览器登录后立刻把它绑到本机。插件首次使用时会 `GET /api/web/auth/v1/user_info` 读 `trusted_device`，仅在状态为 `unbound` 时调**一次** `POST /api/web/auth/v1/devices_current_bind`（body 里的 `client_device_id` 就是派生设备 id，`client_device_id_source` 要的是来源枚举 `"web"`，`push_permission` 只认 `"denied"`），成功后在账号上记 `deviceBound: true`，此后**永不重复绑定**——上游首次绑定会自行分配设备记录，再拿派生 id 去绑会被判 `device_session_mismatch`，绑定与心跳从此恒 400，账号永久锁死。`suspicious`（会话已绑在别的设备）只记录、不绑定，只能网页重登。
- **并发闸**：上游第 6 个同时在途的模型调用回 `429 user_model_rate_limited`（账号×模型窗口，恢复中位数 25min），而连续撞限流正是升级到账号级风控的路径。插件默认同时最多 2 个在途调用（`RACCOON_MAX_CONCURRENCY` 可调），许可一直持有到响应体读完（流式即整个流结束）才释放。
- **本地节流与慢启动（2026-12-07 风控加固）**：模型调用（仅 `chat/completions`，积分、目录、登录等只读接口不受影响）在离开进程前按账号做速率与 prompt token 两层预算检查，超限直接本地回 429（文案说明是本地节流并给出建议等待秒数），**被拒请求不打上游，也不计入任何窗口**。token 量按请求体 `ceil(字符数 / 3)` 估算，不改请求体去等精确 usage。

| 阈值 | 默认 | 覆盖变量 | 窗口口径 |
|---|---|---|---|
| 请求次数 | 5 分钟 40 次 | `RACCOON_MAX_PER_5MIN` | 滑动窗口 |
| 请求次数 | 30 分钟 120 次 | `RACCOON_MAX_PER_30MIN` | 滑动窗口 |
| prompt token | 1 分钟 3,000,000 | `RACCOON_TPM_1MIN` | `ceil(body 字符数/3)` 估算 |
| prompt token | 5 分钟 8,000,000 | `RACCOON_TPM_5MIN` | 同上 |
| prompt token | 24 小时 120,000,000 | `RACCOON_TPM_DAILY` | 同上 |

超出上限的**单个**请求在窗口为空时放行一次（占满该窗口，后续等它过期）；此前这种请求永远凑不进窗口，重试恒回「请约 1 秒后重试」。

封禁刚到期时（账号记录里 `restrictedUntil` 已过、且距解封不超过 24 小时）自动进入 **4 小时慢启动观察期**：上述五项阈值全部降为 1/4（5 分钟 10 次、30 分钟 30 次、1 分钟 75 万 / 5 分钟 200 万 / 日 3000 万 token），记录中的 `restrictedUntil` / `restrictedCode` 被清掉、改写为 `slowUntil`；观察期过后恢复正常阈值；更早的历史残留值（例如几天前留下的字段）不会触发观察期，避免健康账号被无谓限速。观察期长度用 `RACCOON_SLOW_START_MS`（默认 `14400000`，即 4 小时）可调。
- **模型**：`GET {llmBase}/model_catalog`（失败时沿用上一份已知目录，没有缓存才回落到静态 10 个——agent2api 2026-12-08 快照，含 `raccoon-090dd3`、`sn-qwen4-max`、`sn-kimi-k3-1-pro` 等；重复名首个生效）。目录条目的 `params.raccoon_thinking` 决定 `reasoning` 与思考档位映射（缺失时按旧模型家族回退）。目录接口不是模型调用，封禁冷却期照样请求 —— 否则 deepseek/glm 这类模型会随冷却一起从列表里消失。
- **余额（usage）**：`GET /api/web/points/v1/balance` + `entitlement_info`。
- **每日签到（checkin）**：`GET /api/web/office/v3/setting_info`（web 会话身份），读其中的 `daily_point_claim`。**2026-12-09 起上游把每日积分从自动发放改成了手动领取**（在网页版或客户端点「领取积分」，要过阿里云验证码），所以插件只如实报告状态、不代领：
  - `status: "claimable"`（今日未领）→ `outcome: "captcha"`，并提示到小浣熊网页版或客户端点「领取积分」；
  - `status: "claimed"`（今日已领）→ `outcome: "done"`；
  - 接口没有 `daily_point_claim`（或不是 `enabled`）→ 沿用旧判定：`GET /api/web/points/v1/bills` 核对今日（北京时间）入账。

  插件不调用 `POST /api/web/points/v2/daily-claim/prepare` 与 `POST /api/web/points/v2/daily-claim`：领取请求要带验证码答案 `captcha_param`，后端会校验（伪造的回 `1000201 captcha_invalid`），只有真实浏览器会话能给出。需要自动领取时，由浏览器自动化在真实页面里点（本机为 `~/.raccoon-claim/claim.mjs`，每天定时运行）。
- **新手奖励（一次性，随首次签到自动补领）**：两条首登奖励端点各领一次——`POST /api/web/desktop/v1/login/points/grant`（桌面端身份头）与 `POST /api/web/mobile/v1/login/points/grant`（手机端身份头 `app-android`，两端认同一把 Bearer token）。上游没有「领没领过」的只读口，插件按账号记本地台账（`onboardingGrants`）：一次请求无论 `granted` 真假都算该条落定，之后不再发请求；老账号若奖励早被官方客户端领掉，首次请求回 `granted:false`，同样落定。

## 与 agent2api 并存的注意

小浣熊的 refresh token 可能在每次刷新时轮换。同一账号同时由本插件与 agent2api 刷新，会互相作废对方保存的 token——**导入后建议在 agent2api 面板里停用小浣熊账号**，待本插件验证稳定后再退役 agent2api。

## 环境变量（测试 / 镜像用，与 agent2api 同名）

| 变量 | 默认 |
|---|---|
| `RACCOON_LLM_BASE_URL` | `https://xiaohuanxiong.com/api/web/llm/v2` |
| `RACCOON_MAIN_SITE_URL` | `https://xiaohuanxiong.com` |
| `RACCOON_AUTH_API_BASE` | `{MAIN}/api/web/auth/v1` |
| `RACCOON_MAX_CONCURRENCY` | `2`（同时在途的模型调用上限） |
| `RACCOON_MAX_PER_5MIN` | `40`（每账号 5 分钟模型调用上限） |
| `RACCOON_MAX_PER_30MIN` | `120`（每账号 30 分钟模型调用上限） |
| `RACCOON_TPM_1MIN` | `3000000`（每账号 1 分钟 prompt token 预算） |
| `RACCOON_TPM_5MIN` | `8000000`（每账号 5 分钟 prompt token 预算） |
| `RACCOON_TPM_DAILY` | `120000000`（每账号 24 小时 prompt token 预算） |
| `RACCOON_SLOW_START_MS` | `14400000`（封禁解除后的慢启动观察期，4 小时） |
| `RACCOON_DESKTOP_VERSION` | `v1.2.9`（`X-Client-Version`，官方客户端升级后覆盖） |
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
