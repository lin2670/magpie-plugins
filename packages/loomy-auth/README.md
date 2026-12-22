# magpie-loomy-auth

Loomy（讯飞，`loomyad.xunfei.cn` / `loomy.xunfei.cn`）的 magpie provider 插件：登录、模型清单、聊天与图片转发、双积分钱包和 Loomy 2.0 每日签到。

请求形态移植自 [aimod-cc/agent2api](https://github.com/aimod-cc/agent2api)（MIT）的 `providers/loomy`，按 magpie 插件 API 重写。

> **真机验证**：2026-12-12 通过 magpie 网关实测对话与流式均正常；图片生成在本账号返回 406「当前账号暂不支持图片生成」，属账号权益限制。2026-12-22 发布 `magpie-loomy-auth@0.4.1` 并换装为 npm 产物、重启网关：直接调用已安装的 `auth.checkin` 返回 `done`（今日已领取，不重复提交），网关真实模型目录 9 个且无 seedance，非流式/流式对话均 HTTP 200，流式收到 `[DONE]`。密码登录与错误分类仍只有离线测试。

## 安装（本地自用）

```
magpie plugin add ./packages/loomy-auth
magpie plugin login loomy     # 选「从 agent2api 导入」/「短信验证码登录」/「账号密码登录」/「手动粘贴 session」
```

## 能力

- **登录**：`从 agent2api 导入`（只读本机 `~/.agent2api/agent2api.db`）或 `短信验证码登录`（发码 → 输入 6 位码完成）或 `账号密码登录` 或 `手动粘贴 session`。
  - 短信发码返回的验证码编号兼容 `msgid` / `msgId` 两种拼写，以及 `data` / `data.data` 两种嵌套。
  - `账号密码登录`：先取登录公钥（`POST /login/account/getPuKey`），密码用 RSA（PKCS#1 v1.5）加密后提交（`POST /login/account/byPwd`）；密码只用于本次登录，不保存。
- **无续期接口、无客户端时钟**：session 寿命上游不披露且远超旧文档的 14 天（2026-10-30 签发的 session 在 2026-11-17 仍有效），所以 `expires` 恒为 0——magpie 永不因自猜的时钟把账号标 lapsed，只有上游业务码 `020002`/`100002`/`20002`（401）才算真失效，需重新登录（短信、密码或再导入）。
- **聊天**：`POST {积分基址}/api/v1/chat/completions`，OpenAI 兼容，`token` + `Authorization: Bearer` 双头，SSE 直通。
  - Loomy 2.0 身份与追踪：`X-Loomy-Client: loomy-desktop/2.0.0`、`X-Loomy-Kernel: pi/1.4.0`，有账号 uid 时派生稳定的 `X-Loomy-Device-ID`；对话带 `loomy-version: 0.9.39`，`ChatId` 按 magpie 会话稳定，`MsgId` 每轮新生成，鉴权头只从账号 session 生成。
  - 思考档折叠：通用档位折成 `reasoning_effort: low|medium|high`（minimal/low→low，high/max→high，none 不注入）。
  - 图片适配：**deepseek 系模型**只认 `<image_base64>` 标记——data URI 图片块自动转标记并并入前一个文本块；http(s) URL 保持原样。其余模型保持 OpenAI `image_url`。
- **图片生成 / 编辑**：`POST {积分基址}/api/v1/images/generations`，与聊天同一网关、同一套双鉴权头；请求体与响应原样透传（OpenAI 形态）。
- **错误分类**：非流式回答若在 HTTP 200 里带业务失败，按含义返回状态码——登录失效 401、账号停用 403、积分不足 402、限流 429、内容拦截 4xx；上游原文保留在报错信息里。流式回答不解析，原样透传。
- **模型**：`GET /api/v1/models`（OpenAI 形态；能力位读 `capabilities`；展示名尾部倍率 `(x3.0)` 拆为 rate 字段；上下文与输出上限读 `context_window` / `context_length` / `max_tokens` / `max_output_tokens`；无静态兜底——Loomy 官方网关没有内置清单）。
  - 视频生成模型从目录过滤（按 `output_modalities=video`、`type=video*` 等识别，即使上游标 `type=chat`，如 seedance）；直接调用 chat/images 时按目录识别 + ID 形状本地返回 400 `video_generation_unsupported`，目录未加载时最多每 10 分钟拉一次目录判定，不会每轮都探测。
- **余额（usage）**：`GET /api/v2/points/records?...` → 永久积分 + 每日赠送积分两个窗口；每日窗口用厂商自己的 `dailyLimitPoints`/`dailyRemainingPoints` 报「已用/剩余/上限」，厂商未带这一对时按无上限的余额展示（不编造上限）。
- **每日签到（Loomy 2.0，checkin）**：先 `GET https://loomy.xunfei.cn/api/workspace/auth/points-summary` 查 `dailyCheckIn.status`，`claimed` 不重复提交、`inactive` 报未开启；`available` 时 `POST /api/workspace/points/daily-check-in`（body `{"businessDate":"YYYY-MM-DD"}`，北京时间）。成功后回读钱包；日期变化最多重试一次，需验证返回 `captcha`，其它不可领状态如实报告。旧 `/api/v1/points/first-login` 已不再调用（2.0 语义只是积分档案初始化，不激活当日额度）。
- **新手任务（一次性，随首次签到自动补领）**：`GET /api/v1/onboarding/tasks` 查完成表 → 对未完成 key 逐个 `POST /api/v1/onboarding/tasks/complete`（body `{key}`）。上游只认客户端 task-registry 的 8 个 key（合计 10000 积分，未知 key 报业务错）；上报无行为证明，实测直接到账真积分，`alreadyCompleted=true` 幂等。结算结果写进账号记录（`onboardingSettled`），之后每次签到零请求跳过；单个 key 失败不阻断其余，下轮签到重扫（agent2api `providers/loomy/onboarding.rs` 同语义）。

## 账号域签名说明

登录链路（`account.xfinfr.com`）的每个请求带 HMAC-SHA1 签名（9 段待签串：METHOD/ESCAPED_PATH/QUERY/CONTENT_MD5/CONTENT_TYPE/DATE/NONCE/SIGNED_HEADERS/CANONICALIZED_HEADERS），AK/SK 为客户端安装包内置常量（非用户凭证）。这是客户端指纹复刻，不是密码学边界。

## 环境变量（测试 / 镜像用，与 agent2api 同名）

| 变量 | 默认 |
|---|---|
| `LOOMY_POINTS_BASE_URL` | `https://loomyad.xunfei.cn`（积分/模型网关） |
| `LOOMY_WORKSPACE_BASE_URL` | `https://loomy.xunfei.cn`（Loomy 2.0 每日签到） |
| `LOOMY_CLIENT_IDENTITY` | `loomy-desktop/2.0.0`（对话、图片与 Workspace 身份头） |
| `LOOMY_CLIENT_KERNEL` | `pi/1.4.0`（对话与图片身份头） |
| `LOOMY_CLIENT_VERSION` | `0.9.39`（兼容对话 `loomy-version`） |
| `LOOMY_XFYUN_BASE_URL` | `https://account.xfinfr.com`（账号/短信登录） |
| `LOOMY_XFYUN_ACCESS_KEY_ID` / `_SECRET` | 客户端内置对（见上） |
| `LOOMY_XFYUN_APP_ID` | `GM3LOOMY` |
| `AGENT2API_DB` | `~/.agent2api/agent2api.db`（导入源，只读） |

## 测试

```
cd packages/loomy-auth && bun test
```

测试打到本地 fake 上游（`fake.mjs`：账号域会**重新计算并校验 HMAC 签名**），不触网、不使用真实 token。当前 **44 pass / 0 fail**（2026-12-22），覆盖 2.0 签到、身份/会话追踪、视频模型过滤及缓存清理。

## 许可

MIT。请求逻辑移植自 aimod-cc/agent2api（MIT）。
