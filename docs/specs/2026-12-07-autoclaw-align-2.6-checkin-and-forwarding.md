# AutoClaw 国内版：与参照实现对齐 2.6 签到卡片与转发链路的防御

- 日期：2026-12-07
- 仓库：`magpie-plugins`，包 `packages/autoclaw-cn-auth`（0.6.1 → 0.7.0）
- 状态：已实施（0.7.0，2026-12-07，`bun test` 166 pass / 0 fail / 685 expect()）；实施偏离见 8.6
- 参照实现：`ProvidersPlugin/Agent2Providers`（`wasm/autoclaw/src/`），本地克隆 `D:\Desktop\AI\Agent\.scratch\recon\Agent2Providers`
- 术语：按 `GLOSSARY.md` —— 「上游」指厂商 AutoClaw（智谱 autoglm）；agent2api 一律称「参照实现」

## 1. 背景

参照实现于 2026-12-01 提交 `3afa98d feat(autoclaw): 接入官方 2.6 连续签到卡片与到账核对并绕过手动签到缓存`，随后 12-04 / 12-06 又给转发链路补了三处防御。本插件的签到卡实现基线是 2026-11-26（`docs/specs/2026-11-26-autoclaw-checkin-card.md`，对应 0.6.0），落后一个关键节点。

参照实现的 provider 实现已于 3.3.0-beta.1 从 agent2api 主仓库迁出到独立仓库 `ProvidersPlugin/Agent2Providers`（见其 `docs/plugin-repo-migration.md`），因此对比对象不再是 `aimod-cc/agent2api`。

### 1.1 已实测验证的差异（2026-12-07，fake 上游，`bun test` 基线 121 pass）

用临时探针（已删除，未进仓库）驱动 `plugin.auth.checkin()`，逐条核对：

| # | 差异 | 实测证据 | 级别 |
|---|---|---|---|
| 1 | **跨日保护缺失** | 服务端 `biz_date=2026-11-30`（昨天）、卡片 unclaimed + claimable=300 时，插件仍发起 claim：`outcome=claimed credit=500 claimCalls=1 cardStatus=claimed` —— 今天的签到卡被昨天的日期领掉 | P1 |
| 2 | 签到卡请求头仍是 2.5.3 形态 | 插件实际发出 `x-version=2.5.3`、无 `x-trace-id`、UA 为运行时默认（`Bun/1.4.5`）；参照实现 2.6.0 用 `zwork/2.6.0 Chrome/152.0.7977.130 Electron/44.7.0` + `x-trace-id` | P1 |
| 3 | `partial_success` 被当作成功 | 实测 claim 返回 `partial_success` + `claimed_amount: 100` → 插件 `outcome=claimed credit=100`。**金额如实（无虚报）**，但当天被标成 done，下一轮不会补领；参照实现判 failed 并提示「其余稍后重试」 | P2 |
| 4 | 无到账核对 | 参照实现 `checkin_observe.rs` 领取前后各读一次钱包余额与积分流水做 diff；本插件只核对活动奖励（campaign 流水），签到卡与任务本身不看余额 | P2 |
| 5 | 历史思考字段原样透传 | `normalizeSystemPrompt` 只遍历 system 角色，不碰 assistant 的 `reasoning_content` / `reasoning` / `reasoningContent`；参照实现直接删除以免上游拒读并诱导模型模仿标记 | P2 |
| 6 | 身份句改写表缺项 | `FOREIGN_IDENTITIES` 10 条，缺 ZCode 子代理句、Claude Agent SDK、DeepSeek 全句与品牌词遮蔽、Cursor 全套、Kimi Code、Hermes（参照实现 `prompt.rs` +341 行） | P2 |
| 7 | 空 406 无账号冷却语义 | 参照实现归类 `content_blocked`（内容策略拒收，不罚账号额度，避免同家多号白撞）；本插件只有 max_tokens / 指纹两类提示 | P2 |
| 8 | streak 字段名过时 | 插件读 `streak.days / count / streak_days`；参照实现 2.6 读 `current_streak_days` / `projected_current_streak_days` | P3 |

### 1.2 已核实无需同步的部分

- 两侧都只按 `daily_signin` 单任务按压（参照实现 `checkin.rs:615`；本插件工作区未提交的「灵感中心退休」改动方向一致，保留）
- `AUTH_APP_ID` / `AUTH_APP_KEY`、渠道头、403 配额（810000/810001）与封禁（410004）码两侧一致
- 凭据、登录、刷新链路无差异

## 2. Problem Statement

安安用本插件每天自动领 AutoClaw 国内版的签到积分。当前实现按 2026-11-26 的官方 2.5.x 客户端形态写成，官方客户端已到 2.6，参照实现也已跟进。这造成两个真实问题：

1. **服务端尚未跨日时会烧掉当天的签到卡**。magpie 的签到调度在凌晨触发时，若服务端 `biz_date` 仍是昨天，插件会用昨天的日期把今天的卡领掉，当天不再有可领额度。
2. **签到「成功」不等于积分到账**。插件按接口返回的 `claimed` 就报成功，既不看余额也不看流水；`partial_success`（部分到账）被当成整天完成，后续轮询不会补领。

另外转发链路缺三处参照实现已补的防御：历史消息里的思考字段会被上游拒读；新增的几家 agent 客户端身份句会被上游 406 拦；空 406 会被当成账号问题。

## 3. Solution

按参照实现的语义补齐，不改变本插件既有的对外契约（`auth.checkin` 的返回值形状、`usage()` 的窗口集合、签名与渠道头策略）：

- **跨日保护**：读卡时若服务端 `biz_date` 早于今天（北京时间），不发 claim，报「官方签到尚未跨日」并让 magpie 稍后重试。
- **卡片头对齐 2.6 客户端形态**：版本号、伪装 UA、`x-trace-id` 与参照实现一致。
- **领取后回读确认**：`partial_success` 与全 replay 都不再虚报成功；领取结果不确定时回读卡片定状态。
- **一次性到账核对**：领取前快照钱包余额与积分流水，领取后 diff；真到账才报 claimed 并附「已核对 +N」，未见新增则不报成功，交给 magpie 现有的 30 分钟轮询重试。
- **转发链路三处防御**：删除历史思考字段、扩充身份句改写表、空 406 归类为内容策略拒收。
- **streak 字段**跟随 2.6 的字段名。

## 4. User Stories

1. 作为安安，我希望签到调度在服务端未跨日时不发起领取，这样凌晨的调度不会把当天的签到卡领掉。
2. 作为安安，我希望服务端未跨日时签到结果明确告诉我「尚未跨日、稍后重试」，这样我能区分「没签上」和「还没到时间」。
3. 作为安安，我希望签到卡请求看起来像官方 2.6 桌面客户端，这样上游的版本门禁或形态校验不会拦下我的请求。
4. 作为安安，我希望部分到账（`partial_success`）被如实报告为未完成，这样后续轮询还能补领，而不是当天被标成已签。
5. 作为安安，我希望签到卡领取结果不确定（网络无响应、格式异常）时回读卡片定状态，这样我不会因为一次网络抖动就丢掉当天的额度。
6. 作为安安，我希望全部 items 都是 `replayed` 时报「今日已领」而不是「领取成功 +N」，这样重复触发不会虚报新增。
7. 作为安安，我希望签到后能看到积分是否真的到账，这样「接口说成功」与「钱到了」是两件可区分的事。
8. 作为安安，我希望到账核对失败时签到不被记为成功，这样 magpie 会继续重试而不是当天就此收工。
9. 作为安安，我希望到账核对的读数失败（钱包或流水接口不可用）不把签到判死，这样上游偶发抖动不会让我丢一天的签到。
10. 作为安安，我希望到账核对只认非活动（non-campaign）流水，这样活动奖励的入账不会被算进签到积分。
11. 作为安安，我希望签到消息里显示连续签到天数，这样我能看到连签进度。
12. 作为安安，我希望历史消息里的思考字段（`reasoning_content` / `reasoning` / `reasoningContent`）在转发前被删除，这样上游不会因为读不了这些字段而拒收我的多轮对话。
13. 作为安安，我希望 ZCode 子代理、Claude Agent SDK、Cursor、Kimi Code、Hermes 等身份句被改写成中性措辞，这样我用这些 agent 客户端时不会被上游 406 拦下。
14. 作为安安，我希望上游返回空 406 时被识别为内容策略拒收，这样同一家的多个账号不会因为一次内容拒收而集体冷却。
15. 作为安安，我希望签到卡与任务的失败互不阻塞，这样卡片读不到时任务签到照常进行（现有行为，需保持）。
16. 作为安安，我希望鉴权失效（401 / 410000）仍然立即结束整次签到并提示重新登录，这样不会带着失效的登录态继续发请求（现有行为，需保持）。
17. 作为安安，我希望幂等键在同一账号同一北京日稳定，这样 magpie 的 30 分钟重试与手动重复点击都落在服务端同一个键上（现有行为，需保持）。
18. 作为安安，我希望 `usage()` 的窗口集合与字段不变，这样 magpie 的路由与展示不受这次同步影响。
19. 作为安安，我希望 README 与实现一致，这样我能看懂每个行为的原因。

## 5. Implementation Decisions

### 5.1 跨日保护（DayNotTurned）

- 判定位置在**读卡之后、claim 之前**：`biz_date` 是合法 ISO 日期（`YYYY-MM-DD`，长度 10、位置 4 与 7 为 `-`、其余为数字）且**字典序早于**今天的北京日（`beijingDayOf()`）时，判为未跨日。
- 判定**优先于** `card_visible` 与 `claim_status`：卡片不可见但日期是昨天，同样报未跨日（与参照实现 `checkin_card.rs:261-263` 的顺序一致）。
- 未跨日时：**不发 claim**、不改卡片缓存、报 `outcome: "inactive"`，message 含服务端日期与「稍后自动重试」。
- 任务段在未跨日时**不按压**（参照实现 `checkin.rs:285-289`：卡片 DayNotTurned 时任务段直接 Inactive）。理由：服务端连日期都没翻，按压任务同样会锁错天。
- 活动奖励段（user-info 登录事件）在未跨日时**照常执行**（参照实现 `checkin.rs:454-458` 只在 DayNotTurned 时跳过 promotion）。
- `biz_date` 缺失或格式非法 → 视为读卡失败（`null` / failed），不猜、不领。

### 5.2 签到卡请求头对齐 2.6

- `CHECKIN_CARD_VERSION` 改为 `2.6.0`。
- 新增伪装 UA：`Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) zwork/2.6.0 Chrome/152.0.7977.130 Electron/44.7.0 Safari/537.36`。版本号由 `CHECKIN_CARD_VERSION` 拼入，不写死两处。
- 新增 `x-trace-id`（UUID），与 `X-Request-ID` 各自独立生成。
- `X-Tm` 在卡片路径固定为 `win`（参照实现如此，不跟随宿主平台）。
- 保持不变：签名三件套（`X-Auth-Appid` / `X-Auth-TimeStamp` / `X-Auth-Sign`）、`X-Product: autoclaw`、`X-Lang`、`X-Channel: official`、`Authorization: Bearer`、**不带** `X-Harness-Type` / `X-Client-Type`。
- 理由（不承诺故障）：与官方 2.6 客户端形态对齐；2026-11-26 的探测显示卡片不按版本下发，故这是形态对齐而非已知故障修复。

### 5.3 领取后回读确认

- claim 成功（`result === "success"`）后**回读一次卡片**确认；若仍是 `unclaimed`，等 800ms 再读一次。
- 回读判定：
  - `claimed` → 金额取回读的 `claimed_amount`（缺失则用 claim 的金额），报 claimed，标记服务端已确认；
  - `processing` → 报待定，`outcome: "inactive"`（**不引入新的 outcome 值**，见下方说明），message「已提交，奖励发放中，稍后再查」；
  - 仍 `unclaimed` → 报 failed，message「提交后复核卡片仍为未领取，请稍后重试」；
  - 读卡失败 / 不可见 / 未跨日 → 用 claim 的金额报 claimed 但标记未服务端确认（不因复核读不到而丢掉已领取的额度）。
- `partial_success` → **报 failed**（不再报 claimed），message「部分到账 +N，其余稍后重试」。这是与现状唯一的语义变化，理由是让 magpie 的下一轮轮询能补领。
- 所有 `items` 都是 `replayed: true` → 报 done（今日已领），不报 claimed。
- claim 无响应 / 返回格式无效 / 业务码未知 → 回读卡片定状态：`claimed` → claimed；`processing` → 待定（`inactive`）；其余 → failed。
- 领取阶段的业务码语义：`650304`（已领）→ done；`650302`（处理中）→ **待定 `inactive`**（现状为 done，改为待定让后续轮询看到最终态）；`650301`（无资格）→ ineligible 不重试；`650303`（身份不可用）→ failed；`410000` → 抛 expired。

**关于待定状态（与参照实现的刻意偏离）**：参照实现用 `outcome: "pending"` + `retryAt` 表达待定。magpie 宿主源码不在本机，**无法验证宿主是否认识 `pending`**，因此本 spec 决定**不引入新的 outcome 值** —— 待定语义一律用既有的 `"inactive"` 表达，由 message 说明原因。理由：宿主不认的 outcome 可能被当成异常或吞掉，而 `inactive` 是宿主已确认能消费的值。若后续能提供 magpie 宿主对 `outcome` 的消费逻辑，可再评估引入 `pending`。

### 5.4 一次性到账核对（阶段 1）

范围限定为**一次性核对**，不引入持久签到台账、不实现 30 分钟 watch 复核状态机（那是阶段 2，本次不做）。

- **领取前**快照：钱包总余额（wire 字段是 `data.total_balance`，spec 初稿写作 `totalBalance`，见 8.6）与积分收入流水（`ledgers_std`，`asset_type=point`、`wallet_type=all`、`flow_direction=income`、page_size 50）的条目指纹计数。
- **领取后**读一次（同上两个接口），做 diff：
  - 流水 diff > 0 → 以**流水增量**为准，报 claimed 并在 message 附「已核对积分到账 +N」；
  - 流水 diff = 0 但余额增量 > 0.001 → 以**余额增量**（四舍五入）为准，同上报 claimed；
  - 两者都读到且都无新增 → **不报 claimed**，报待定/failed，message「签到接口返回完成，但余额与积分流水均未见新增积分，请稍后重试」；
  - 两个接口都读不到 → 视为核对不可用，不因此把签到判死（保持现有 outcome），message 附「余额与流水复核暂不可用，请以官方余额为准」。
- 只认**非活动（non-campaign）**流水条目：排除 `metadata.event_type` 前缀为 `autoclaw_user_active` / `autoclaw_user_signup_day` / `autoclaw_weekly_perks` 的条目，避免把活动奖励算进签到积分。
- 流水 diff 用**条目指纹计数**（不是简单比条数）：指纹取条目稳定字段组合，快照记每个指纹的出现次数，diff 时逐条消耗快照里的计数，未被消耗的计入增量。
- 只在卡片或任务**报 claimed** 时才做核对；`done` / `inactive` 不核对。
- 核对期间遇到鉴权失效（401 / 410000）→ 抛 expired，与其余段落一致。
- 核对用的两次读**不写入** `usage()` 的展示缓存（`cardCache` / `campaignCache`），避免把签到中间态污染到展示。

### 5.5 转发链路三处防御

- **历史思考字段移除**：转发前遍历 `messages`，对每条消息删除 `reasoning_content` / `reasoning` / `reasoningContent` 三个键（不做删除之外的改写，不拼进正文）。与 `normalizeSystemPrompt` 并列，新增一个规范化函数，在转发前调用。工具调用 id、结果、图片、轮次顺序不动。
- **身份句改写表扩充**（保持现有「同族内长的在前」顺序约束，新增项不得被更短的规则遮蔽）：
  - ZCode 子代理句 `You are ZCode, an interactive agent` → `You are an interactive coding agent`；`an agent for ZCode` → `an agent for a coding assistant`
  - Claude Agent SDK：`Anthropic's Claude Agent SDK` / `the Claude Agent SDK` → `the agent framework`
  - DeepSeek Harness：`You are an AI agent, powered by DeepSeek Harness` → `You are a helpful coding assistant`（现有规则改写为 `... powered by a local coding harness`，改为参照实现的中性措辞）；`DeepSeek Harness` → `local coding harness`
  - Cursor：`You operate exclusively in Cursor, the world's best IDE` → `You operate inside a local code editor`；`operating in Cursor` / `running in Cursor` → `... in a local code editor`；`powered by Cursor` → `powered by a local assistant`；`an agent for Cursor` → `an agent for a coding assistant`；`You are Cursor` → `You are a coding agent`；`Cursor Agent` → `the coding agent`；`Cursor IDE` → `the local IDE`
  - `You are Kimi Code` → `You are a coding agent`；`Hermes Agent` → `a coding agent`
  - Cursor 相关规则必须**避免误伤**普通词 `cursor`（光标/游标）：只匹配上列带 IDE 语境的完整短语，不对裸词 `cursor` 做替换。
- **空 406 归类**：转发响应状态 406 且响应体为空（或无法解析出业务码）时，归类为「内容策略拒收」，不计入账号额度/冷却惩罚；提示文案保持中性多方向（max_tokens 预校验 / system 首句指纹 / 请求形态风控），不单指提示词。

### 5.6 streak 字段

- 读卡与 claim 响应的 streak 取值顺序：`current_streak_days` → `projected_current_streak_days` → 现有 `days` / `count` / `streak_days`（保留旧字段作兜底，避免上游回退时丢显示）。
- 只取正整数；0 或缺失视为无连签信息，不显示。

### 5.7 不改动的契约

- `auth.checkin` 返回值形状（`outcome` / `credit` / `message` / `signIn`）不变。
- `usage()` 的窗口集合、字段、缓存策略不变。
- 签名与渠道头策略、鉴权失效语义、403 配额/封禁语义不变。
- 幂等键派生方式（`sha256(accountKey|bizDate)` → UUID 形态）不变。
- 工作区现有未提交的改动（灵感中心任务退休）保留，与本次一起收进 0.7.0。

## 6. Testing Decisions

**测试接缝（已确认）**：沿用现有 fake 上游。全部用例走 `plugin.auth.checkin()` / 插件的转发入口，fake 是本地端口上的 HTTP 服务；只断言外部行为 —— `outcome` / `credit` / `message`，以及 fake 侧收到的请求（`claimCalls`、`claimRequestIds`、`lastCardHeaders`、`taskCalls`）。不测内部函数、不 mock 插件内部模块。

**什么算好测试**：只断言插件对外可见的行为与它发给上游的请求形态。断言「没有发 claim」比断言「某个内部标志为某值」更有价值；断言 message 的关键词而非全文精确匹配（避免文案微调即红）。

**被测模块**：`packages/autoclaw-cn-auth/index.mjs`（签到流程 + 转发规范化）、`fake.mjs`（新增可控场景）、`index.test.mjs`（新增用例）。

**fake 需要新增的可控项**：
- `cardBizDate`（已有）—— 用于跨日场景，设为昨天。
- claim 的 `result` 覆盖（`success` / `partial_success`）与 `items[].replayed` 覆盖。
- claim 无响应（连接失败）与返回格式无效。
- 读卡后回读的状态序列（第一次 `unclaimed`、第二次 `claimed`；或两次都 `unclaimed`；或 `processing`）。
- 钱包余额与积分流水的**成对快照**（before / after），含 `event_type` 为活动前缀的条目（验证被排除）。
- 空 406 响应（转发路径）。

**prior art**：`index.test.mjs` 现有 121 条（`describe("checkin")` 等），全部 fake-only、凭据与状态文件隔离到临时目录、`_internal.setUsageStatePath` 隔离、`campaignCache` / `cardCache` 清理。新增用例沿用同一套 `beforeAll` / `beforeEach` 结构与断言风格（`expect(pressed()).toEqual([...])`、`expect(fake.state.claimCalls)`、`expect(result.message).toContain(...)`）。

**新增用例清单**：

*跨日保护（P1）*
1. `biz_date` 为昨天 + 卡片 unclaimed + claimable → `outcome: inactive`、**`claimCalls === 0`**、message 含「尚未跨日」与服务端日期。
2. 同上场景 → 任务段不按压（`pressed()` 为空）。
3. `biz_date` 为昨天 + `card_visible: false` → 仍报未跨日（判定优先于可见性）。
4. `biz_date` 缺失 / 格式非法（`2026/11/30`、`abc`、空串）→ 不发 claim，按读卡失败处理。
5. `biz_date` 为今天 → 正常 claim（回归，不被误判）。
6. `biz_date` 为明天 → 正常 claim（只拦早于今天，不拦晚于）。

*卡片头（P1）*
7. 卡片路径请求头：`x-version === "2.6.0"`、`user-agent` 含 `zwork/2.6.0` 与 `Chrome/152.0.7977.130`、`x-trace-id` 为 UUID 形态、`x-request-id` 为 UUID 形态、`x-harness-type` / `x-client-type` 为 undefined、`x-tm === "win"`、签名可复算。
8. `x-request-id` 与 `x-trace-id` 互不相同。

*领取后回读（P2）*
9. claim `success` → 回读 `claimed` → `outcome: claimed`、金额取回读值。
10. claim `success` → 回读第一次 `unclaimed`、第二次 `claimed` → claimed（验证 800ms 重读）。
11. claim `success` → 回读两次都 `unclaimed` → `outcome: failed`、message 含「复核卡片仍为未领取」。
12. claim `success` → 回读 `processing` → **inactive（待定）**、message 含「发放中」。
13. claim `partial_success` + `claimed_amount: 100` → **`outcome: failed`**、message 含「部分到账」与金额、`credit` 不计 100（不虚报）。
14. claim `success` + 所有 items `replayed: true` → `outcome: done`、message 不含「+N」新增语义。
15. claim 无响应（连接失败）→ 回读 `claimed` → claimed。
16. claim 无响应 → 回读 `processing` → **inactive（待定）**。
17. claim 无响应 → 回读仍 `unclaimed` → failed。
18. claim 返回格式无效（非对象 / 无 `result`）→ 走回读定状态。
19. `650304` → done；`650302` → **inactive（待定）**；`650301` → ineligible 且 `claimCalls === 1`（不重试）；`650303` → failed；`410000` → 抛 expired。**注意**：`650302` 的语义从现状的 done 改为待定，需一条回归用例覆盖。
20. 鉴权失效（读卡 401）→ 整次签到 expired。

*到账核对（P2）*
21. 领取前后流水新增一条 300 非活动条目 → claimed、message 含「已核对积分到账 +300」。
22. 流水无新增但余额 +300 → claimed、金额 300（余额兜底）。
23. 流水与余额都读到、都无新增 → **不报 claimed**、message 含「均未见新增积分」。
24. 钱包与流水接口都失败 → outcome 保持（不因核对失败判死）、message 含「复核暂不可用」。
25. 流水新增的条目 `event_type` 为 `autoclaw_user_active_*` / `autoclaw_weekly_perks_*` → 增量计 0（活动奖励不计入签到）。
26. 流水 diff 用指纹计数：before 已有 2 条同指纹条目，after 变 3 条 → 增量 1 条而非 2 条。
27. `done` / `inactive` 的签到 → 不发起核对读数（断言 wallets / ledgers 调用次数）。
28. 核对用的读数不写入展示缓存 → 随后 `usage()` 读到的活动积分窗口不被签到中间态污染。

*转发链路（P2）*
29. 历史 assistant 消息含 `reasoning_content` / `reasoning` / `reasoningContent` → 转发体中三个键均不存在，`content` 原样不变。
30. 含 tool_calls 的 assistant 消息 → `tool_calls` 结构与 id 不变。
31. 每条身份句改写规则各一条用例（ZCode 子代理、Claude Agent SDK、DeepSeek 全句与品牌词、Cursor 七条、Kimi Code、Hermes）→ 转发体首句为中性措辞。
32. 裸词 `cursor`（如「移动 cursor 到行尾」）**不**被改写（防误伤）。
33. 改写只作用于 system 角色消息（user / assistant 内容不改写）。
34. 空 406 响应 → 归类为内容策略拒收，提示文案含多方向关键词，且**不**触发账号冷却/额度惩罚路径。

*streak（P3）*
35. `daily.streak.current_streak_days = 3` → message 含「连签 3 天」。
36. 只有 `projected_current_streak_days` → 取该值。
37. 只有旧字段 `days` → 取该值（兜底）。
38. 全部缺失或为 0 → message 不含连签天数。

*回归*
39. 现有 121 条全绿（含签到卡的既有 13 条、web CLI、窗口行、账号导入）。
40. `usage()` 的窗口集合与字段集不变（逐窗口断言）。

## 7. Out of Scope

- **持久签到台账与 30 分钟 watch 复核**（参照实现 `checkin.rs` 的 `inFlightUntil` / `retryAt` / `completed` / `verified` / `creditWatch`）—— 阶段 2，本次只做一次性核对。
- **账号变化中止（`ensure_same` / AccountLock）**：参照实现在每个写操作前后校验账号未变；本插件由 magpie 宿主管理账号切换，本次不加。
- **手动签到与自动签到的区分**（参照实现 `manual` 参数跳过缓存与冷却）：magpie 的 checkin 钩子没有这个入参，本次不加。
- **AutoClaw 国际版**（`wasm/autoclaw-intl`，Google 登录已移除）：本插件只做国内版。
- **账号预热、远端采集同步、Linux 切号**等 agent2api 3.6 的网关侧能力。
- **模型目录 / 余额查询 / 订阅**的对齐（本次核对未发现差异）。
- **真实账号的真机验证**：本 spec 的验收以 fake 为准；真机验证由安安决定何时做（涉及真实写操作）。

## 8. Further Notes

### 8.1 风险

- **领取是真实写操作**。实现后首次真机验证会让账号入账 +300（预期结果）。
- **跨日保护依赖服务端 `biz_date` 的正确性**。若上游把 `biz_date` 写成未来日期，插件不会拦（只拦早于今天）；若上游长期停在昨天，签到会持续报 inactive —— 这与参照实现行为一致，属于「宁可少领不错领」的选择。
- **到账核对新增两次读数**（钱包 + 流水），签到耗时增加。若上游这两个接口偶发慢，签到可能接近 magpie 的超时；核对失败已设计为不判死签到。
- **身份句改写表是字符串匹配**，新增规则有误伤风险 —— 尤其 Cursor 相关规则，`cursor` 是常见英文词。测试清单第 32 条专门防这个。
- **空 406 归类改变**会影响错误提示与冷却语义；需确认 magpie 宿主如何消费该状态（若宿主只读 `outcome` 与 `message`，归类只影响文案）。

### 8.2 参照实现文件索引（实施时对照，不凭记忆）

本地克隆：`D:\Desktop\AI\Agent\.scratch\recon\Agent2Providers`

| 语义 | 参照实现文件 |
|---|---|
| 跨日判定、卡片解析、领取后回读、reconcile | `wasm/autoclaw/src/checkin_card.rs`（630 行） |
| 到账观察、指纹 diff、余额兜底 | `wasm/autoclaw/src/checkin_observe.rs`（222 行） |
| 主流程编排、合并报告、活动奖励挂载 | `wasm/autoclaw/src/checkin.rs`（860 行） |
| 卡片请求头、版本常量 | `wasm/autoclaw/src/headers.rs`、`endpoints.rs` |
| 身份句改写表 | `wasm/autoclaw/src/prompt.rs` |
| 历史思考字段移除 | `wasm/autoclaw/src/chat.rs`（`normalize_history`） |
| 空 406 归类 | `wasm/autoclaw/src/errors.rs` |
| 活动流水判定（非活动排除口径） | `wasm/autoclaw/src/promotion.rs`（`is_reward` / `fetch_income_entries`） |

关键提交：`3afa98d`（2026-12-01，签到卡片与到账核对）、`75bda7f` / `a8f1ed5`（2026-12-04 / 12-06，转发链路）。

### 8.4 fake 上游的一个坑（实施时必读）

`fake.mjs:167-168` 用 `url.pathname` 匹配路由，**不含 query**。而 campaign 流水（`wallet_scope=campaign`）与本 spec 新增的 income 流水（`asset_type=point&wallet_type=all&flow_direction=income`）**pathname 相同**（都是 `/agent-assetmgr/api/v1/ledgers_std`）。fake 必须按 `url.searchParams` 分流，否则到账核对会读到活动流水、结果全错。详见实施文档阶段 A.2。

### 8.5 版本

- `packages/autoclaw-cn-auth/package.json`：`0.6.1` → `0.7.0`（签到语义有变化：partial_success 改判 failed、650302 改判 inactive（待定语义复用 `inactive`，见 5.3 / 8.6）、跨日不再领取 —— 属于行为变更，升 minor）。
- README 需同步：签到卡段落（2.6 形态、跨日保护、到账核对）、转发链路段落（历史思考字段移除、身份句表扩充）。

### 8.6 实施偏离（阶段 F 记录，2026-12-07）

实施以 **166 pass / 0 fail / 685 expect()**（3 个测试文件：`index.test.mjs` / `forward.test.mjs` / `web.test.mjs`）收口，`packages/autoclaw-cn-auth` 从 `0.6.1` 升到 `0.7.0`。以下三处与本文档原文字面不符，均为有意保留：

1. **待定状态用 `inactive` 而非 `pending`**。参照实现用 `outcome: "pending"` + `retryAt`；magpie 宿主源码不在本机，无法验证宿主是否认识 `pending`。宿主不认的 outcome 可能被当成异常或吞掉，而 `inactive` 是宿主已确认能消费的既有值，因此 claim 回读 `processing` 与业务码 `650302` 一律报 `inactive`，由 message 说明「发放中」。保留原因：不引入未验证的对外契约值；后续若能拿到宿主的 outcome 消费逻辑，可再评估引入 `pending`。
2. **到账核对「流水前后都为空」判为「不可用」而非「未到账」**。空流水没有基线可比，分不清「没到账」与「该账号流水从未有过记录」；硬判 `failed` 会让从未有过流水条目的账号每次签到都被判死。实现取保守解：`before.income` 与 `after.income` 都成功但 `entries` 都为空 → `unavailable`（保持原 outcome，附「复核暂不可用，请以官方余额为准」）。真实未到账形态（流水有历史条目 + 无新增 + 余额不变）仍被正确判为 `failed`，已由用例 23 实测确认。附带说明：fake 默认不建模签到入账，若严格按「空流水 = 未到账」判定，26 条既有用例会集体降级 —— 那属于补 fake 建模而不是改插件逻辑，因此不改。
3. **余额字段是 `data.total_balance` 而非 spec 初稿写的 `totalBalance`**。实际 wire 字段是下划线形态（现有 `usage()` 也读 `data.total_balance`）；实现以实际字段为准。

另：阶段 F 未改动 `index.mjs` 的任何实现逻辑，也未新增 `_internal` 导出 —— 测试所需的 `beijingDayOf` / `readCheckinCard` / `claimCheckinCard` / `checkinCardHeaders` / `cardCache` / `campaignCache` 在 0.6.1 已导出。
