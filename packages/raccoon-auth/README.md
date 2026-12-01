# magpie-raccoon-auth

小浣熊（Raccoon，商汤 xiaohuanxiong.com）的 magpie provider 插件：登录、模型清单、聊天转发、积分余额与每日积分（桌面登录积分）签到。

请求形态移植自 [aimod-cc/agent2api](https://github.com/aimod-cc/agent2api)（MIT）的 `providers/raccoon`，按 magpie 插件 API 重写。

## 安装（本地自用）

```
magpie plugin add ./packages/raccoon-auth
magpie plugin login raccoon     # 选「网页登录」/「从 agent2api 导入」/「手动粘贴 token」
```

## 能力

- **登录**：`网页登录`（无需 agent2api：打开小浣熊官方授权页登录，再从 DevTools Network 面板读 `authorization_code` 响应里的授权码，拼成 `office-raccoon://auth/callback?code=…&state=…` 粘回来（裸授权码亦可），state 逐字校验后经 `login_with_authorization_code` 换 token 对；授权码一次性，200035=已失效需重新点授权取新码。官方 SPA 登录成功后只在内存里拼回调地址并尝试唤起客户端——没装官方客户端时地址栏不会有任何回调链接，因此只能从 DevTools 取码）、`从 agent2api 导入`（读本机 `~/.agent2api/agent2api.db`，只读不写回；多账号时列表选择）或 `手动粘贴 token`。
- **续期**：小浣熊回的 `access_token` 与 `refresh_token` 是**同一个 JWT**（同 jti、同 exp，30 天），所以续期只能在 JWT 还有效时滚动换新——一旦越过 exp，`POST /api/web/auth/v1/refresh` 直接 401 `authorization_verify_error`，无法自救。因此长寿命 token（≥7 天）改为**滚动续期**：寿命用掉 1/6（30 天里的第 5 天）后，下一次使用即换新并把窗口前移，日常使用永远不会撞到过期；短寿命 token 仍按临期 5 分钟刷新（无 iat/exp 可测算时也回落到这 5 分钟）。响应 `refresh_token` 为空时沿用旧值；请求中途 401 也会强制续期一次并重试。
- **聊天**：`POST {llmBase}/chat/completions`，OpenAI 兼容 body 原样透传，SSE 流式；上游回帧中的 `model` 名回写为请求名。
- **客户端身份（风控相关）**：上游按「设备」认会话——聊天请求不声明自己属于哪台设备，会被当成「已绑定设备 + 陌生会话」判 `200108/200109`（实测口径来自 [RobbsLuo/Coding2API](https://github.com/RobbsLuo/Coding2API) 的小浣熊渠道，2026-11-23 上游验证）。因此聊天、模型目录、积分接口统一带官方 web 客户端那组头：`User-Agent: AsyncOpenAI/Python 2.8.0`、`x-client-device-id`、`x-client-platform: web`、`x-client-version`、`x-raccoon-language: zh`、`Origin`/`Referer`。设备 id 由账号 uid（JWT `sub`）稳定派生（`dev<16hex>-<uuid>`，≤64 字符），首次使用时固化进账号（`deviceId`），之后不再随 token 轮换而变——随机或跟着 token 漂移的设备 id 本身就是风控信号。
- **账号级风控（200108 / 200109）**：两者都是 HTTP 429 + `"type":"rate_limit_error"`，但**不是限流**——整号被定性，降并发、退避重试、换模型、换 IP 全部无效，每次重试都会被记成新的异常调用并延长封禁。插件按业务码（`"code": 200108/200109`，SSE 流内错误帧同样识别）把账号**整号停手**：冷却期内不发任何上游请求（含 token 续期），200109 取 4h、200108 取 12h（前者文案「几小时」，后者实测封禁中位 388min、24h 内）。冷却窗口同时写进账号（`restrictedUntil` / `restrictedCode`），magpie 每次命令都是新进程，内存标记留不住——不落盘的话下一条命令又会去撞已封账号。普通 429（`user_model_rate_limited`）不触发。
- **设备绑定（风控相关）**：网页会话初始是 `session_without_bound_device`（`trusted=false`、`needs_bind=true`），浏览器登录后立刻把它绑到本机。插件首次使用时会 `GET /api/web/auth/v1/user_info` 读 `trusted_device`，仅在状态为 `unbound` 时调**一次** `POST /api/web/auth/v1/devices_current_bind`（body 里的 `client_device_id` 就是派生设备 id，`client_device_id_source` 要的是来源枚举 `"web"`，`push_permission` 只认 `"denied"`），成功后在账号上记 `deviceBound: true`，此后**永不重复绑定**——上游首次绑定会自行分配设备记录，再拿派生 id 去绑会被判 `device_session_mismatch`，绑定与心跳从此恒 400，账号永久锁死。`suspicious`（会话已绑在别的设备）只记录、不绑定，只能网页重登。
- **并发闸**：上游第 6 个同时在途的模型调用回 `429 user_model_rate_limited`（账号×模型窗口，恢复中位数 25min），而连续撞限流正是升级到账号级风控的路径。插件默认同时最多 2 个在途调用（`RACCOON_MAX_CONCURRENCY` 可调），许可一直持有到响应体读完（流式即整个流结束）才释放。
- **模型**：`GET {llmBase}/model_catalog`（失败回落静态清单 5 个；重复名首个生效）。
- **余额（usage）**：`GET /api/web/points/v1/balance` + `entitlement_info`。
- **每日签到（checkin）**：`GET /api/web/office/v3/setting_info`（web 会话身份，按天幂等触发发放）→ `GET /api/web/points/v1/bills` 核对今日（北京时间）入账，入账即 `claimed`。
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
| `RACCOON_CLIENT_PLATFORM` | `web`（客户端身份的平台值） |
| `RACCOON_CLIENT_VERSION` | `156.0.0.0`（官方 web 客户端的 Chrome 版本号） |
| `AGENT2API_DB` | `~/.agent2api/agent2api.db`（导入源，只读） |

`RACCOON_CLIENT_VERSION` 默认取 Coding2API 小浣熊渠道发送的同一个值——它在浏览器 UA（`Chrome/<ver>`）、`x-client-version` 与设备绑定 body 的 `client_version` 三处用的是同一个 Chrome 版本号。若上游仍判非官方客户端，用真机抓包取实际值再覆盖。

## 测试

```
cd packages/raccoon-auth && bun test
```

测试打到本地 fake 上游（`fake.mjs`），不触网、不使用真实 token。

## 许可

MIT。请求逻辑移植自 aimod-cc/agent2api（MIT）。
