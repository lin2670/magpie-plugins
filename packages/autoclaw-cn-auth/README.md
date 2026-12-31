# magpie-autoclaw-cn-auth

AutoClaw 的两套 provider，同一个包：**国内版**（`autoclaw`，智谱 autoglm，`autoglm-acceleration-api.zhipuai.cn`）与**国际版**（`autoclaw-intl`，`autoglm-api.autoglm.ai`）。功能包括手机验证码 / 网页授权登录、模型清单、聊天转发（含历史思考字段、外来身份句、空 406 三处防御）、积分钱包、每日任务签到（旧任务接口 404 降级 + 新手任务 identity-tasks 领取）、桌面端签到卡（与任务奖励叠加，领取后做一次性到账核对）、登录类活动奖励（先查后触发 + 到账确认）、活动积分流水，以及国内版的网页版免密登录链接（`web` CLI 输出）。

请求形态移植自 [aimod-cc/agent2api](https://github.com/aimod-cc/agent2api)（MIT）的 `providers/autoclaw`，按 magpie 插件 API 重写。

> 国内版 provider id `autoclaw`（与 agent2api 现名一致）；国际版 provider id `autoclaw-intl`，登录方式为 Z.AI / Google 网页授权，详见「国际版」一节。

## 安装（本地自用）

```
magpie plugin add ./packages/autoclaw-cn-auth
magpie plugin login autoclaw       # 国内版：选「从 agent2api 导入」/「手机验证码登录」/「手动粘贴 token」
magpie plugin login autoclaw-intl  # 国际版：选「网页登录（z.ai / Google）」/「手动粘贴 token」
```

## 国际版（provider id `autoclaw-intl`）

与国内版共用同一套工厂和全部钩子，只有探测到的部署差异（2026-12-12 真机确认）：

- **登录**：`网页登录（z.ai / Google）`。插件在 `127.0.0.1` 上按 `18432` → `19654` → `19723` → `53699` 顺序取第一个可用端口起本地引导页，页面内完成阿里云滑块后跳转官方授权页（GitHub 是 Z.AI 授权页里的快捷登录项，仍回到 `callback-zai`）；回调的 `state` 与授权页地址里的值逐字比对通过后才换取 token。10 分钟无操作、端口全被占（通常是 AutoClaw 客户端在跑）都会给出中文提示。`手动粘贴 token` 作为兜底：只填 access token 时没有 refresh token，**无法自动续期**。
- **显示名**：登录返回的 `user_name` 是服务端默认值 `"None"`（或为空）时，插件读 `POST /userapi/v1/user-profile`，依次取真实 `user_name`、邮箱 `@` 前缀（如 `729329722`），都取不到则回退 `{vendor}-{userId 前 8 位}`（如 `zai-133e8b74`）；profile 请求失败不阻断登录，`usage` 的账号名用同一套回退。
- **续期**：与国内版同协议（`/userapi/v1/refresh`，`400002` 降级 `agent-refresh`），只是打到 `autoglm-api.autoglm.ai`；续期失效保护（`400000`/`401`/`410000`、非 2xx body 鉴权码、缺 refresh token、未推进或已过期凭据）与国内版一致。
- **模型**：`GET {configBase}autoclaw-model-config`（同端点）。国际版目录 6 个模型（`zai_auto`、`zai_auto-fast`、`zai_glm-5.4`、`zaicoding_glm-5.3`、`zai_glm-5.3-flash`、`zai_glm-5.3-flashx-legal`），静态兜底因此比国内版多一个 `glm-5.4`（1M 上下文 / 131072 输出）。
- **签到卡 / 每日任务**：签到卡 `checkin/card` + `checkin/claim` 与国内版**同构**（跨日守卫、幂等键、领取后回读、一次性到账核对全部复用）；每日任务列表同样存在，但国际版返回**顶层裸数组**（国内版是 `{code, data:[…]}` 信封），插件两种形态都认。`daily_signin` 在国际版是 **400/日**，与签到卡的 300 叠加；`daily_inspiration_center` 仍是被跳过的僵尸任务。旧任务接口的 404 降级与新手任务（identity-tasks）两地区同构，均按 region 打各自 host。
- **积分**：`GET /agent-assetmgr/api/v2/wallets?biz_app_id=autoclaw`、活动流水 `ledgers_std` 与国内版**同路径同形态**，钱包 `display_name` 也是中文（奖励积分 / 每日积分等），口径与窗口结构完全一致。
- **无订阅**：国际版不接订阅接口（国内版的 `subscribe-info` 路径在其 host 上 404），所以不发起订阅读取，`usage` 的 `plan` 直接显示「AutoClaw 国际版」。
- **无网页入口**：第一版不做国际版网页版，`usage` 不显示「网页版快捷登录」窗口，`web.mjs` 只服务国内版账号。
- **请求指纹**：签名 appId/appKey、`X-Version: 1.18.5`、`X-Channel: official` 经真机确认；账号域与聊天代理统一带 `User-Agent: AutoClaw/2.5.3 (win-x64)`，因为上游 WAF 会用 405 + HTML 错误页拦掉 Bun 默认 UA（账号域与聊天代理均实测：裸 Bun UA → 405，客户端 UA → 200）。fake 上游同样拒绝 Bun UA，防止回归。
- **账号隔离**：缓存键与用量记账键都以 `autoclaw-intl` 为前缀，与国内版账号互不混淆。

## 能力

- **登录**：`从 agent2api 导入`（只读本机 `~/.agent2api/agent2api.db`，provider=`autoclaw`）、`手机验证码登录`（发码 → 输入 6 位码，直返 token 对，无需回调窗口）、`手动粘贴 token`。
  - 验证码必须作为 **JSON 数字** 提交（字符串会得到 `400001 参数错误`，与「验证码错误」无关）——插件内部已转换。
  - 上游业务码翻成人话：`400001`=参数错误、`630202`=验证码错误、`631002`/`630014`=风控未过（提示改用「填写凭证」）。
- **续期**：`POST {userapi}/userapi/v1/refresh`（签名头 + `{refresh_token, source_id:"autoclaw", device_id}`）；签名校验失败（`400002`）自动降级 `agent-refresh` 重试一次。401（token 被拒）时强刷一次重发。自 0.11.0 起（对齐上游 v0.1.6，映射到 magpie `signIn: "expired"` 契约）：
  - **判登录失效（抛 `signIn: "expired"`，宿主标 Lapsed 并停止该凭据自动续期）**：缺 `refresh_token`（`auth.refresh` 钩子与内部续期一致）；续期 HTTP 401 或业务码 `401` / `400000` / `410000`（含非 2xx 如 HTTP 400/403 但 body 带 `401`/`400000`/`410000`）；续期成功（`code === 0`）但返回未推进或已过期凭据——新旧 `access` 与 `refresh` 均未变且新 access 非 JWT/无 `exp`（无法确认有效期），或新 access JWT 的 `exp` 已到期（即使 refresh 变了也拒绝）。聊天 401 强刷遇到上述失效时返回 HTTP 401 + `X-Magpie-Sign-In: expired`（旧版会误回 502）。
  - **不误判为登录失效（保持普通 Error）**：`400002`（含降级 `agent-refresh` 后仍 `400002` 或降级 HTTP 500）、`410004` 封禁、网络超时与 5xx。新旧凭据完全未变但新 JWT `exp` 在未来、或新旧变化后的新 token 是不透明非 JWT 字符串（沿用旧 `expires` 兜底）均正常放行。
- **聊天**：`POST {上游代理}/{chat/completions}`，OpenAI 兼容，SSE 直通；三处出站整形（**都是上游硬闸**，见下）。
- **模型**：`GET {configBase}autoclaw-model-config`（顶层 `{models:[…]}`，无信封）；不可达时回落客户端内置静态表（`GLM-5.3` / `GLM-5.3-Flash`）。
- **余额（usage）**：`GET /agent-assetmgr/api/v2/wallets?biz_app_id=autoclaw`（v2 非鉴权失败时降级 v1 `wallet-instances`）→ 积分口径见下；wallets v2 或 v1 返回 HTTP 200 + 鉴权业务码（`401`/`400000`/`410000`）或非 2xx body 带上述鉴权码时，`usage` 返回 `{ error: "积分接口拒绝了当前登录…请重新登录…", signIn: "expired" }`（0.11.0 前会落到 v1 并报「积分查询返回异常」且 `signIn: "kept"`）；末尾追加一个**网页版快捷登录**窗口，`display` 是固定短提示 `打开网页版：bunx magpie-autoclaw-cn-auth web`（`aside: true`，不报 `used`，不参与账号可用性判断）。自 0.5.0 起该窗口**不再携带登录链接**：GUI 会把长 `display` 截断且无法复制，链接改由 `web` CLI 打印（见「网页版快捷登录链接（web CLI）」）。签到卡的读卡与钱包、task-list、活动流水**并行**发起，按账号键缓存 10 分钟（与活动流水缓存分开），checkin 领取成功后立即失效；读卡失败则「每日签到」行维持原口径。
- **积分口径**：窗口顺序 `[本轮消耗?, 每日签到, 积分余额, 活动积分?, 网页版快捷登录]`。
  - `积分余额`：`{ balance: <总积分>, unit: "积分" }`（纯余额，不报 `used`）。顶层 `balance` 把细分钱包折成字符串，如 `12,700 积分（赠送积分 200 · 通用积分 12,500）`（`display:false` 的不列、四舍五入等于总数的单项不列、最多 3 项，千分位为手写分组，不依赖 locale）。
  - `每日签到`：`今日已签 ✓ +500` / `今日未签（+500）`（任务 `reward_points` + 签到卡 `daily.amount` 之和；卡不可见或读不到时退回任务口径 `+200`），状态取自 task-list 与签到卡，两者都读不到则不出此行。0.11.0 起，服务端省略 `card_visible` 但返回 `claim_status: "claimed"` 的卡也计入已领金额；旧任务接口已下线（`taskRetired`）但卡已确认 `claimed` 时显示 `今日已签 ✓ +<金额>`（金额取 `claimed_amount`，为 0 时取 `daily.amount`），卡未确认已领时仍显示「任务接口已下线」。
  - `本轮消耗`（仅 `used > 0` 时）：按本地余额差算「自上次上涨以来花掉的比例」，`used` 是百分比、`amount`/`limit` 是原始积分，附带北京当日 `今日 -X` / `今日 +Y`。任何上涨（含从 0 回升）都开新一轮（peak = 当前、used 归零），不等涨过旧峰值。
  - `total_balance` 为 `null`/空串/非数时返回 `{ error: "积分响应异常", windows: [] }`：不记 0，避免把账号当整池花光。
- **活动积分（campaign 流水）**：`GET /agent-assetmgr/api/v1/ledgers_std?biz_app_id=autoclaw&page_size=200&wallet_scope=campaign`，只认 `wallet_scope === "campaign"` 的 `credit/debit/expire` 流水，按 `wallet_id` 实例对账（`剩 = credit − debit − expire`，截 0）。窗口外只剩消耗/失效的旧实例按 0 计、失效额仍进「过期」。展示为 `剩 4,000（活动名） · 已领 5,000 · 过期 7,711（近期）`（`aside: true`，**不带 `balance`**，不会被当第二个资金池）。缓存按账号键 10 分钟，失败不缓存、协议变更按空缓存，user-info 成功后立即失效；近期有到期库存时在 `积分余额` 窗口上标 `runsOutAt`/`runsOut`。签到不读这份缓存，另有实时直读（见下）。
- **旧任务接口下线（2026-12-18 起）**：`GET /autoclaw-proxy/proxy/autoclaw-task-list` 与 `POST /autoclaw-proxy/proxy/autoclaw-task-complete` 上游返回 404 `404 page not found`（两地区一致）。插件把 404/410 当**状态**而非失败：
  - task-list 404/410 → `callTaskList` 返回哨兵 `TASK_RETIRED`，checkin 跳过按压，任务段记为 `inactive`，消息「签到任务接口已下线」，整次签到不再 `failed`（签到卡照常领取/已领，`credit` 只含卡与新手任务）。
  - task-list 可读但 task-complete 404/410 → `press` 返回 `{ kind: "retired" }`，同样按 `inactive` 合并并输出下线文案。
  - 401/403 语义完全不变（先于 404 判定；403 额度/封禁仍抛 `signIn: "kept"`）。
  - `usage` 的「每日签到」行：task-list 返回 `TASK_RETIRED` 且卡未确认已领时显示「任务接口已下线」（有可见未领签到卡时显示「任务接口已下线（+300 签到卡）」），不再用「未签」误导；若卡已确认 `claimed`（含无 `card_visible` 的 `claimed`），自 0.11.0 起显示「今日已签 ✓ +300」。
- **新手任务（identity-tasks）**：`GET /agent-assetmgr/api/v1/identity-tasks?biz_app_id=autoclaw&client_version=2.2.0&os=win`（`userapiHeaders` 同族签名头，10s 超时）→ `{code, data: { all_tasks_completed, tasks: [...] }}`，两地区同信封。只对 `status == "claim"` 的项发起 `POST /agent-assetmgr/api/v1/identity-tasks/complete`，body 六字段 `{ biz_app_id: "autoclaw", client_version: "2.2.0", os: "win", source_id: "autoclaw", device_id, task_category }`（`device_id` 取账号记录）。`code == 0` 后回查列表确认该项变为 `completed` / `claimed` / `done` 才计 `credit` 并输出「新手任务 {title} +N」；仍是 `claim` 则等 800ms 复核一次，仍未完成报「新手任务 {title}：领取结果未确认」且**不计 credit**。`code != 0`（非鉴权）带上游 `msg` 输出「新手任务 {title}：{msg}」，不重试。`completed` 等已领项与 `todo` 等未达成项不触碰。查询/领取的非鉴权失败跳过或只报消息，不阻断签到卡与每日任务；401 / 410000 / 400000 与其余段一致抛 `expired`。领取成功计入 `credit` 合计并进入一次性到账核对链。不做手动活动面板/兑换码。
- **登录类活动奖励（先查后触发 + 到账确认）**：这类活动没有领取接口，由服务端在「登录活跃」时自动入账。checkin 的顺序是**先读活动流水**（`ledgers_std` 实时直读，不走 10 分钟缓存）：
  - 今日已有到账 → **跳过** `POST /userapi/v1/user-info`（当天开过桌面端就已发放，调用次数零浪费）；
  - 今日无到账 → 打 user-info 触发，再回读一次流水确认（触发后读不到也不影响签到结论）。
  - 判定与 agent2api 同口径：`wallet_scope === "campaign"` 且 `mutation_type === "credit"`，`occurred_at` 按北京日算今天，`metadata.event_type` 前缀命中 `autoclaw_user_active` / `autoclaw_user_signup_day`（缺 `event_type` 时退回 `activity_id` 前缀 `autoclaw_user_active_reward` / `autoclaw_user_active_bonus`）。日期或流水读不到按「未知」处理，不误报。读取失败（5xx / 网络）只当未知，**绝不把签到判成失败**。
  - user-info 必须带官方桌面端指纹头（`User-Agent: AutoClaw/2.2.0 (win-x64)`、`X-Version: 2.2.0`、`X-Tm: win-x64`、`X-Channel: AutoClaw20`、`X-Product: autoclaw`、`X-Lang: zh-CN`、签名头、`Authorization: Bearer`、`X-Trace-Id`）。服务端只在这套指纹下记录 `autoclaw_user_active` 并发放「用户登录奖励」类活动积分。device_id 依次取凭据里的 `deviceId` → access JWT 的 `device_id` claim → refresh JWT 的 claim。先在 `AUTOCLAW_USERAPI_BASE_URL` 试，失败再试 `https://autoglm-api.zhipuai.cn`。
- **签到卡（桌面端 2.6 的每日 +300）**：`GET /asset-operation/api/v1/checkin/card` 读卡，`POST /asset-operation/api/v1/checkin/claim`（body 只有 `{"client_request_id":"<uuid>"}`）领取，host 与账号域同一个。它与任务签到**叠加**：开过桌面端的日子入账 500（任务 200 + 卡 300），只跑任务的日子是 200。金额取卡的 `daily.amount`（免费账号 300、会员 600），插件只相加、不写死。
  - 头与客户端一致：签名头（`X-Auth-Appid`/`X-Auth-TimeStamp`/`X-Auth-Sign`）+ `X-Version: 2.6.0` + 伪装 UA `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) zwork/2.6.0 Chrome/152.0.7977.130 Electron/44.7.0 Safari/537.36`（版本号从 `CHECKIN_CARD_VERSION` 拼入）+ `X-Request-ID` 与 `x-trace-id`（两个**独立生成**的 UUID）+ `X-Tm: win`（该路径固定 `win`，不跟随宿主平台）+ `X-Product: autoclaw`/`X-Lang: zh-CN`/`X-Channel: official` + `Authorization: Bearer` + `Accept: application/json`；**不带** `X-Harness-Type` / `X-Client-Type`（该路由按桌面端解析，不能带 magpie 的指纹）。
  - 跨日保护：服务端 `data.biz_date` 合法（`YYYY-MM-DD`，零填充 → 字典序即日期序）且**早于**北京今天时判为「官方签到尚未跨日」——**不发 claim**、不删缓存，卡片段报 `inactive` 并附「官方签到尚未跨日（服务端日期 YYYY-MM-DD），稍后自动重试」；此时任务段**也不按压**（服务端日期没翻，按压会锁错天），活动奖励段照常执行。日期缺失或格式非法按读卡失败处理（不猜、不领）。
  - 幂等：`client_request_id` 由账号键 + 卡返回的 `biz_date` 经 sha256 派生成 UUID 形态（版本位 4、变体位 89ab），同一账号同一北京日稳定。magpie 的 30 分钟重试和重复「Check in now」都落在服务端同一个幂等键上，不会重复领取。
  - 领取后回读：`claim` 返回 `result === "success"` 后回读一次卡片确认；仍是 `unclaimed` 则等 800ms 再读一次，仍 `unclaimed` 判 `failed`「提交后复核卡片仍为未领取，请稍后重试」；回读 `claimed` 以回读的 `claimed_amount` 为准确认（缺失时用 claim 的金额），回读 `processing` 报待定（复用 `inactive`）。回读读不到（不可见非已领 / 跨日 / 请求失败）不丢已领取的额度，用 claim 的金额报 `claimed` 并标记未经服务端确认（金额为 0 或 items 全 replay 时报 `done`）。0.11.0 起，回读/对账只要拿到 `status === "claimed"` 即视为有效状态（即使响应省略了 `card_visible`），跨日守卫（`dayNotTurned`）仍优先于 `claimed`。claim 无响应、返回格式无效或业务码未知时，回读卡片定状态（只读一次，不重试）。
  - 结果码：`0` 且 `result === "success"` → 金额取 `claimed_amount`（缺失时取 `replayed !== true` 的 `items[].amount` 之和）并走上面的回读确认；`result === "partial_success"` → **`failed`**（message「部分到账 +N，其余稍后重试」，**不计**本轮 `credit`，交给下一轮补领）；`items` 全为 `replayed: true` → `done`（今日已领，不虚报 +N）；`650304` 已领取 → `done`；`650302` 处理中 → 待定（复用 `inactive`，不重试、不标已领）；`650301` 无资格 → `ineligible`；`650303` 身份不可用 → `failed`；`410000` → 登录失效（与任务段一致，整次签到抛 `expired`）；其余业务码、5xx、网络失败 → `failed`，**不阻断任务签到**。
  - 连签天数：取 `daily.streak.current_streak_days` → `projected_current_streak_days` → 旧字段 `days` / `count` / `streak_days` 兜底，只认正整数；卡片已领或今日已领时消息追加「连签 N 天」。
  - 读卡非鉴权 `code !== 0` / 非鉴权请求失败 / 主流程主动领取时 `card_visible !== true` 一律跳过（不猜、不领；隐藏卡只在回读/对账时凭 `claimed` 状态确认结果）；读卡返回 401、业务码 `401`/`400000`/`410000` 或非 2xx body 带鉴权码时抛 `expired`，整次签到按登录失效结束。
- **一次性到账核对（签到）**：领取前（卡片或任务第一次写操作之前）快照钱包总余额与积分收入流水，领取后读一次做 diff，真到账才报 `claimed`。只在卡片或任务报 `claimed` 时核对；`done` / `inactive` 不发起读数。
  - 余额：`GET /agent-assetmgr/api/v2/wallets?biz_app_id=autoclaw` 的 `data.total_balance`（wire 字段是下划线形态，不是 `totalBalance`）。
  - 流水：`GET /agent-assetmgr/api/v1/ledgers_std?asset_type=point&wallet_type=all&cursor=&page_size=50&flow_direction=income`，与活动流水（`wallet_scope=campaign`）是**两个**端点；只认**非活动**条目（排除 `metadata.event_type` 前缀 `autoclaw_user_active` / `autoclaw_user_signup_day` / `autoclaw_weekly_perks`，仅缺 `event_type` 时用 `activity_id` 前缀兜底），避免把活动奖励算进签到积分。
  - diff 用**条目指纹计数**：指纹取 `wallet_id` + 金额 + 描述 + 变更类型 + 时间戳 + `wallet_expires_at` + `metadata` 的 sha256，快照记 `Map<指纹, 次数>`，逐条消耗未被消耗的计入增量（不是比条数）。
  - 判定：流水增量 > 0 → 确认（附「已核对积分到账 +N」，N = 流水增量）；流水为 0 但余额增量 > 0.001 → 确认（N = 余额增量四舍五入）；至少一边读到且都没有新增（排除「流水前后都为空」这种无基线情形）→ `failed`「签到接口返回完成，但余额与积分流水均未见新增积分，请稍后重试」（`credit` 归 0，交给 magpie 轮询重试）；两边都读不到、或流水前后都为空（没有基线可比）→ 视为核对不可用，**保持原 outcome**，附「余额与流水复核暂不可用，请以官方余额为准」。
  - 核对读数**不写入** `usage()` 的展示缓存（`cardCache` / `campaignCache`），鉴权失效（401 / 410000）仍抛 `expired`。不做（阶段 2）：持久签到台账、30 分钟 watch 复核状态机、账号变化中止。
- **每日签到（checkin）**：`fresh()` → 活动流水直读（今日到账？→ 跳过或触发 user-info → 回读确认）→ **签到卡（读卡 + 领取）** → `GET /autoclaw-proxy/proxy/autoclaw-task-list` → `POST /autoclaw-proxy/proxy/autoclaw-task-complete` → **新手任务（identity-tasks 查询 + 领取）**。签到卡排在 task-list **之前**，所以「任务列表为空」的早退不会吞掉它。只按压 `daily_signin`（每日签到，200/日）：`daily_inspiration_center`（进入灵感中心，200/日）是**僵尸任务**——服务端标记已完成、`task-complete` 只回 `already_completed`，但从未发放过积分（2026-11-26 三个账号的流水核实：每天只有 200 任务 + 300 卡，无任何账号——包括天天开桌面端的——拿到过那 200；桌面端与网页代码里也没有该功能入口），插件跳过按压，不再虚报「已领取」。task-list 里 `status === "completed"` 的任务跳过；task-list 请求失败（网络/5xx/非 envelope）退回直接按压（幂等）；task-list 404/410 返回 `TASK_RETIRED`，任务段主动跳过并报「签到任务接口已下线」（见上）。空列表或任务不存在时，按签到卡决定结果：卡领取成功 → `claimed`「当前没有签到任务；签到卡 +300」，卡今日已领 → `done`，卡不可见/读不到才 `inactive`「当前没有签到活动」。`credit` 为任务实际 `reward_points` + 签到卡金额（仅卡 `claimed` 时）+ 新手任务确认领取的 `reward_points`（**不含活动奖励**）。`message` 报任务结果，再追加新手任务段（「新手任务 {title} +N」/「新手任务 {title}：…」），再追加签到卡段（claimed → `签到卡 +300`；done → `签到卡今日已领`；ineligible → `签到卡不可领（<原因>）`；failed → `签到卡：<原因>`；skipped → 不追加），活动奖励只在末尾追加：今日已到账 → `；活动奖励已到账 +10,000（每周限时激励）`（多活动 `（2 个活动）`、无活动名不带括号、千分位）；无到账且 user-info 未到达 → `；活动奖励未触发（登录未上报）`；无到账但 user-info 到达或流水读不到 → 不追加。任务、新手任务与签到卡的合并秩为 `failed` < 待定 < `claimed` < `done` < `ineligible`：卡片 `failed` 不会被任务 `claimed` 掩盖（否则当天会被标成已签、下一轮不再补领），卡片 `ineligible` 不阻塞已付的任务；`retired` 任务段映射为 `inactive`（消息保留下线文案），新手任务确认领取时提升为 `claimed` 并计入 credit。任务与签到卡互相独立：任一非鉴权失败不阻断其余、失败原因透传上游 `msg`；`401`/业务码 `410000`/`SignedOut` 判为登录失效（`signIn: "expired"`）。上游 `code != 0` 一律按失败处理，不猜测、不重试（任务段与新手任务领取均适用）。

## 出站整形（上游 2026-09-22 起的两道闸 + 预校验）

| 处理 | 做什么 | 依据 |
|---|---|---|
| **认证头** | LLM 代理用 **`X-Authorization`**（不是 `Authorization`） | 源实现 `modelProxyUpstreamHeaders` |
| **路由头** | `X-Request-Model` 填**完整路由 ID**（`zai_*`/`zaicoding_*`，前缀决定计费通道），`body.model` 填**剥前缀**后的模型 ID | 上游用两个标识定位模型 |
| **去 `X-Harness-Type`** | LLM 代理**不发** `X-Harness-Type: zcode`（账号域照发） | 带 `zcode` 在该路上稳定 403 pay-view / 406 |
| **`max_tokens` 下限** | 小正整数（`< 10000`）抬到 `10000` | 30~8192 一律被预校验拒成 406 空体；缺省或 ≥10000 放行 |
| **system 规范化** | 首条 system 前置 OpenClaw 身份句 + `## Tooling` 段；system/developer 里的外来身份句（ZCode / Claude Code / Codex / DeepSeek Harness / Claude Agent SDK / Cursor / Kimi Code / Hermes / pi / pi 1.11 模型行，共 29 条，同族内长的在前）改写成中性说法，pi 1.11 的 `You are powered by the model …` 模型行改写成 `Current model: …`（`named` 变体为 `Current model name:`；`You are powered by the model GLM-5.4` 实测 406，改写后 200，任意模型名同改）；固定表之后**再跑通用身份子句改写**（0.11.0 移植上游 `b7b08a0`，只作用于 system/developer，不动 user/assistant/tool）：行内（前一个字符不是 ASCII 字母数字或 `_`）匹配 `You are <前缀> [,] (powered by / built on / built by / created by / developed by / made by / trained by / released by) …`，其中 `<前缀>` 满足两种之一：① 为空（动词紧跟 `You are `，如 `You are built on Vertex AI.` 也改写）；② 最多 8 词且其中含角色词（agent / assistant / model / ai / llm / bot / copilot / grok / claude / gpt / gemini / deepseek / qwen / kimi / codex，如 `You are Grok 4.7 …`）。命中后整句替换为 `You are a helpful coding assistant.`（原句该位置无句号则不加句号，换行保留）；无角色词且不以动词开头的普通开发句如 `You are writing a web app built on React.` 不改写；因固定表先执行，`You are powered by the model …` 已先变成 `Current model: …` 不再命中通用规则；全程用 JS 字符串下标（UTF-16 code unit），中文前缀不会造成下标错位；**不对裸词 `cursor` 做替换**（光标/游标是普通英文词，只匹配带 IDE 语境的完整短语） | 首句指纹 + 黑名单逐字匹配（大小写不敏感，按 JS 字符串下标定位，中文等非 ASCII 前缀之后同样有效） |
| **历史思考字段** | 转发前对 `messages` 每条消息**删除** `reasoning_content` / `reasoningContent` / `reasoning` 三个键（不拼进正文；工具调用 id/结果、图片、轮次顺序不动） | 上游拒读历史思考字段，拼进正文会诱发模型模仿输出标记 |
| **SSE 回写** | 每个响应帧（含非流式响应体）的 `model` 改写为客户端请求名 | 上游回自己的路由名 |
| **空 406 归类** | 响应 406 且响应体为空（或解析不出业务码）→ 归类「内容策略拒收」，提示保持中性多方向（① `max_tokens` 小值预校验 ② system 首句指纹 ③ 请求形态风控），不单指提示词 | 上游无原因拒收；插件没有账号冷却/额度惩罚状态，同家多号不会因一次内容拒收集体冷却 |

账号域（登录/续期/积分/签到/模型目录）则走另一套头：`X-Auth-Appid` + `X-Auth-TimeStamp`（秒）+ `X-Auth-Sign = md5("{appId}&{ts}&{appKey}")`（appId/appKey 为客户端内置常量，非用户凭证），外加品牌头与 `X-Harness-Type: zcode`。这是客户端指纹复刻，不是密码学边界。

## 403 语义（额度用尽 / 封禁不是登录失效）

聊天链路与 task-list 共用同一套判定，只读响应体的 `code`/`message` 字段：

| 上游 | 判定 | 输出 |
|---|---|---|
| `403` + `code ∈ {810000, 810001}` 或文案含额度/余额已用完/系统繁忙/升级会员 | 额度用尽 | 聊天转 `429`，原文案透传，`X-Magpie-Sign-In: kept`；task-list 抛 `{ quota: true, signIn: "kept" }` |
| `403` + `code 410004` 或文案含 banned/封禁/账号异常/冻结 | 账号被封禁 | 聊天转 `403 permission_error`，`X-Magpie-Sign-In: kept`；task-list 抛 `{ banned: true, signIn: "kept" }` |
| 其余 `401`/`403` | 登录失效 | 保持 `expired` 语义，`X-Magpie-Sign-In: expired` |

额度用尽或封禁都不轮换、不刷新 token：重新登录只会拿到同一个账号和同一个拒绝，旧实现按 `expired` 处理会让 magpie 静默丢掉健康账号。

## 环境变量（测试 / 镜像用，与 agent2api 同名）

| 变量 | 默认 |
|---|---|
| `AUTOCLAW_USERAPI_BASE_URL` | `https://autoglm-acceleration-api.zhipuai.cn`（账号/积分/签到/模型目录） |
| `AUTOCLAW_UPSTREAM_BASE_URL` | `https://autoglm-acceleration-api.zhipuai.cn/autoclaw-proxy/proxy/autoclaw`（聊天代理，含尾部 `/autoclaw`） |
| `AUTOCLAW_WEB_BASE_URL` | `https://autoglm.zhipuai.cn`（网页版免密链接的站点，`web` CLI 的 `--base` 优先级更高） |
| `AUTOCLAW_AUTH_FILE` | 不设时按上文「凭据定位与写回锁」的顺序推导（显式指向 `plugin-auth.json`，测试专用） |
| `AUTOCLAW_USERINFO_ALT_BASE_URL` | `https://autoglm-api.zhipuai.cn`（user-info 首个 base 失败后的备用账号域） |
| `AUTOCLAW_INTL_USERAPI_BASE_URL` | `https://autoglm-api.autoglm.ai`（国际版账号/积分/签到/模型目录） |
| `AUTOCLAW_INTL_UPSTREAM_BASE_URL` | `https://autoglm-api.autoglm.ai/autoclaw-proxy/proxy/autoclaw`（国际版聊天代理，含尾部 `/autoclaw`） |
| `AUTOCLAW_INTL_USERINFO_ALT_BASE_URL` | `https://autoglm-api.autoglm.ai`（国际版 user-info 的备用账号域） |
| `AUTOCLAW_USAGE_STATE_FILE` | `$XDG_CONFIG_HOME/magpie/autoclaw-usage.json` → `$HOME/.config/magpie/autoclaw-usage.json`（Windows 用 `USERPROFILE` 兜底；存「本轮消耗」的本地基线；两个 provider 的键前缀不同） |
| `AGENT2API_DB` | `~/.agent2api/agent2api.db`（导入源，只读） |

`AUTOCLAW_USAGE_STATE_FILE` 存的是本地记账基线 `{ accts: { "<key>": { peak, balance, day, daySpent, dayGained, at } } }`：写入走临时文件 + rename、权限 `0600`、30 天未动自动清理，日界按北京时间。换机器/多实例会丢基线（首轮不出「本轮消耗」行），可接受。

## 网页版快捷登录链接（web CLI）

网页端 `checkToken()` 会读取 `?autoglm_token=`、Bearer 化后写入浏览器登录态，因此 access token 本身就是一条免密登录链接。magpie 的 Usage 表格会把长文本截断且没有复制动作（`white-space: nowrap` + 固定列宽、单元格不在可选中区、`usage.windows` 也没有 url/link 字段），链接便改由包内的 `web.mjs` 打印：

```
# 本地自用（bin 入口，Windows 上 npm 生成 .cmd）
bunx magpie-autoclaw-cn-auth web [--account <key>] [--print]
npx magpie-autoclaw-cn-auth web [--account <key>] [--print]
# 直接跑包内脚本
bun packages/autoclaw-cn-auth/web.mjs [--account autoclaw#9q9l5x] [--print]
node packages/autoclaw-cn-auth/web.mjs [--account autoclaw#9q9l5x] [--print]
```

| 参数 | 作用 |
|---|---|
| `--account <key>` | `plugin-auth.json` 的账号键，默认 `autoclaw`；第二账号形如 `autoclaw#9q9l5x` |
| `--print` | 只打印链接，不打开浏览器（stdout 保持干净，便于管道） |
| `--no-open` | 同 `--print` |
| `--base <url>` | 覆盖网页站点，等价 `AUTOCLAW_WEB_BASE_URL`（便于自测） |

输出三行（账号 / 链接 / 有效至，时间为北京时间）：

```
账号：185****9906（autoclaw）
链接：https://autoglm.zhipuai.cn/?autoglm_token=eyJ…
有效至：2026-11-26 11:52（北京时间）   ← 链接随 access 过期失效
```

token 距过期不足 5 分钟（`REFRESH_LEAD`）且有 refresh token 时，脚本先走插件的续期协议、再打印新链接（此后至少还有 5 分钟可用）；没有 refresh token 则不续期，只在 stderr 提示剩余分钟数。默认按平台打开浏览器：`start`（win32）/ `open`（darwin）/ `xdg-open`（linux），spawn 失败退回只打印。

### 凭据定位与写回锁

凭据文件（OpenCode `auth.json` 形状）按以下顺序定位，Windows 上空 `HOME` 绝不会退化成盘根（`C:\.config`）：

`AUTOCLAW_AUTH_FILE`（显式文件）→ `AUTOCLAW_CONFIG_DIR` → `$XDG_CONFIG_HOME/magpie` → `$HOME/.config/magpie` → `%USERPROFILE%\.config\magpie` → `os.homedir()`。

续期结果写回时严格遵守宿主的锁协议（`host.js` 的 `lockAuth`/`writeAuth`）：

- 互斥文件 `plugin-auth.json.lock`，`openSync(lock, "wx", 0o600)` 成功即持有；`EEXIST` 时按 5–50ms 退避重试；
- 锁文件 mtime 超过 **10 秒**视为崩溃残留，删除后继续；总等待上限 **20 秒**，超时报错；
- **加锁后重新读取**文件，只改目标账号的 `access/refresh/expires`，其他账号保持读到的最新值（不会覆盖宿主刚写入的别家 token）；
- 原子写：临时文件 `plugin-auth.json.<pid>.tmp` → `rename`，内容 `JSON.stringify(all, null, 2) + "\n"`，权限 `0600`；结束后无论成败都删锁。

写回失败（目录不可写等）时**仍然打印链接**（当前 access 仍有效），只在 stderr 警告「续期成功但写回失败…magpie 中的 refresh 已失效，请重新登录」，退出码仍为 `0`。

续期请求本身失败（网络错误 / refresh 已失效）时：当前 access 还没过期就仍打印链接并在 stderr 告警「续期失败…链接即将失效」；access 已过期则按未登录退出码 `2`。`expires` 缺失（token 无 `exp` claim）时不猜测、不续期，`有效至` 显示为「未知」。

### 退出码

| 码 | 场景 |
|---|---|
| `0` | 已打印链接（含「写回失败」「无法自动打开浏览器」等警告；锁等待超时也走写回失败告警，不改变退出码） |
| `1` | 参数错误、I/O 错误 |
| `2` | 未登录：账号键不存在、`type !== "oauth"`、缺 `access`、凭据文件缺失或损坏 |

### 安全提示

- 链接**等同于实时登录凭证**：`--print` 输出、终端回滚、截图、日志、工单、聊天记录里都不要带完整链接；
- 脚本只读本机 `plugin-auth.json`（续期时按上面的锁协议写回），不联网保存、不外发链接；但它属于完全受信的执行，不要在不可信的 cwd 里跑外来副本；
- 链接随 `access` 过期失效；需要更长的可用时间就在 magpie 里重新登录。

## 测试

```
cd packages/autoclaw-cn-auth && bun test
```

测试打到本地 fake 上游（`fake.mjs`），**不触网、不使用真实 token**：fake 会重新计算并校验 `X-Auth-Sign`、校验 `X-Authorization`/`X-Request-Model`/`body.model`、模拟 406 预校验与 `400002` 降级、每日任务的幂等两态与失败开关、`taskListMode`/`taskCompleteMode = "retired"` 的 404、以及 user-info 官方指纹头校验、task-list 状态/失败/403 额度与封禁、`ledgers_std` 可配置流水（含 `occurred_at`/`metadata`）与 5xx、user-info 到达后追加今日活动 credit 的 `creditOnUserInfo` 开关、聊天 403 额度/封禁。新手任务两条路由（`identity-tasks` GET 与 `identity-tasks/complete` POST）可配置 `newbieTasks`、`newbieCompleteCode`/`newbieCompleteMsg`、`newbieCompleteNoFlip`、`identityStatus`/`identityCode`，complete 校验六字段 body 并把对应项翻成 `completed`（除 `newbieCompleteNoFlip`），记录 `identityCalls`/`identityCompleteCalls`/`lastIdentityCompleteBody`。签到卡的两条路由（`checkin/card`、`checkin/claim`）可配置可见性、可领金额、状态、日金额、北京日、领取结果/条目（`cardClaimResult`/`cardClaimItems`）、连接断开（`cardClaimDrop`）、回读状态序列（`cardReadSequence`）、连签字段（`cardStreak`）与各业务码/HTTP 状态（`cardVisible`/`cardClaimable`/`cardStatus`/`cardDailyAmount`/`cardMode`/`cardReadCode`/`cardClaimCode`/`cardReadStatus`/`cardClaimStatus`），并校验客户端头（无 `X-Harness-Type`/`X-Client-Type`、`X-Request-ID` 与 `x-trace-id` 为独立 UUID、`X-Version: 2.6.0`、伪装 UA、Bearer、签名）与 UUID 形态的 `client_request_id`；记录 `cardCalls`/`claimCalls`/`lastCardHeaders`/`claimRequestIds`，领取成功后卡状态翻为 `claimed`，`reset()` 复位。到账核对的两条读数走独立可控项：钱包余额序列 `walletSequence`、积分收入流水序列 `incomeSequence`（`ledgers_std` 按 query 把 `wallet_scope=campaign` 与 `flow_direction=income` 分流；空的 `incomeSequence` 返回空 `entries`，不回落到活动流水），以及 `walletStatus`/`incomeStatus` 读数失败开关；转发侧有 `proxy406Empty` 空 406。`AUTOCLAW_USAGE_STATE_FILE` 在测试中由 `_internal.setUsageStatePath` 指向临时目录，绝不写真实 `~/.config/magpie`。0.11.0 起 fake 另增默认关闭的开关：`refreshHttpStatus`/`agentRefreshHttpStatus`、`refreshCodeOverride`/`agentRefreshCodeOverride`、`refreshStaticData`（固定续期 `data`）、`walletCode`（v2 钱包业务码）、`walletLegacyCode`/`walletLegacyStatus`（v1 钱包）与 `cardOmitVisible`（读卡省略 `card_visible`，`cardReadSequence` 元素也支持 `{ status, omitVisible: true }`），以及 `cardReadBodyCode`（非 2xx `cardReadStatus` 时的 body 业务码，默认 `500_000`）与 `cardClaimedAmountValue`（指定已领卡的 `claimed_amount`，默认取 `cardDailyAmount`）。

当前基线（0.11.0）：`bun test` **270 pass / 0 fail / 1056 expect() calls**，共 5 个测试文件（原 240 条用例与断言零修改全绿，新增 30 条覆盖续期失效码与凭据推进保护、聊天 401 强刷 `400000`、wallets 200+410000、无 `card_visible` 的 `claimed` 卡对账与下线行展示、通用身份子句改写及 INTL 抽测）。

`forward.test.mjs` 覆盖转发链路的防御：历史思考字段三键删除且 `tool_calls` 结构/id 不变、`FOREIGN_IDENTITIES` 每条改写规则逐条断言、裸词 `cursor` 不被改写、改写只作用于 system/developer 角色（含多模态 text part，user/assistant/tool 不动）、通用身份子句改写边界（Grok `released by`/`powered by`、中文前缀、混合大小写、8 词窗口、句号与无句号换行、React `built on` 不误伤、`Current model:` 优先级）、空 406 归类为内容策略拒收。

`web.test.mjs` 覆盖 `web` CLI：凭据文件与锁文件全部在 `mkdtemp` 目录内（通过 `AUTOCLAW_AUTH_FILE` 指向），续期只打 fake 的 `127.0.0.1`，`opener` 与「现在时间」均为注入，测试不启动任何浏览器；用例包括不续期只打印、临期续期 + 带锁写回保留他键、等待他人锁、清理 10 秒残留锁、写回失败仍输出、无 refresh 的剩余分钟提示、未登录退出码 2、`--account` 第二账号、`--print`/`--no-open` 不开浏览器等。

`intl.test.mjs` 覆盖国际版：fake 起第二个 server（独立 state 与端口，`AUTOCLAW_INTL_*` 指向它），用例包括裸数组任务列表解析与国内版信封不变的对照、无「网页版快捷登录」窗口、`plan` 为「AutoClaw 国际版」、中文钱包标签、签到卡 + 400/日任务全流程（含到账核对）、已领 / 无卡 / 未跨日分支、旧任务接口 404 降级与新手任务领取的国际版 host 隔离、国际版目录 6 模型与 `glm-5.4` 聊天路由、国际版 host 上的续期，以及订阅接口调用次数为 0。

## 许可

MIT。请求逻辑移植自 aimod-cc/agent2api（MIT）。
