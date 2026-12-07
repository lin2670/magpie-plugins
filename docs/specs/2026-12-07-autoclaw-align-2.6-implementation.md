# 实施文档：AutoClaw 国内版对齐 2.6 签到卡片与转发链路

- 对应 spec：[2026-12-07-autoclaw-align-2.6-checkin-and-forwarding.md](2026-12-07-autoclaw-align-2.6-checkin-and-forwarding.md)
- 包：`packages/autoclaw-cn-auth`（0.6.1 → 0.7.0）
- 参照实现本地克隆：`D:\Desktop\AI\Agent\.scratch\recon\Agent2Providers`（`wasm/autoclaw/src/`）
- 测试命令：`cd packages/autoclaw-cn-auth && bun test`（**必须用 bun**，测试文件 import `bun:test` 与 `bun:sqlite`，node 跑会报 `ERR_UNSUPPORTED_ESM_URL_SCHEME: bun:`）
- 当前基线：实施前 **121 pass / 0 fail / 499 expect()**，2 个文件；实施完成（2026-12-07）**166 pass / 0 fail / 685 expect()**，3 个文件（`index.test.mjs` / `forward.test.mjs` / `web.test.mjs`）

## 0. 实施前必读

### 0.1 三条硬约束

1. **不动既有对外契约**。`auth.checkin` 返回值形状、`usage()` 的窗口集合与字段、签名与渠道头策略、鉴权失效语义（401 / 410000 → `signIn: "expired"`）、403 配额（810000/810001）与封禁（410004）语义 —— 全部保持。
2. **签到卡路径必须像官方桌面客户端**。卡片路径**不带** `X-Harness-Type` / `X-Client-Type`（这路径由不认识 magpie 的代码解析）。账号域的 `userapiRequest` 相反，**不要连带改它**。
3. **领取是真实写操作**。全部验证走 fake；不要在实施过程中用真实账号跑签到。

### 0.2 工作区现状

`git status` 有未提交改动（`README.md` / `fake.mjs` / `index.mjs` / `index.test.mjs` / `package.json`），内容是「灵感中心任务退休」（`daily_inspiration_center` 不再按压 —— 服务端标记完成但从不付款）。**保留这些改动**，与本次一起收进 0.7.0。实施前先 `git diff` 看清，避免覆盖。

### 0.3 术语（按 `GLOSSARY.md`）

「上游」= 厂商 AutoClaw（智谱 autoglm）。agent2api 一律称「参照实现」。「北京日」= `beijingDayOf()`（`new Date(d.getTime() + 8*3600e3).toISOString().slice(0,10)`）。

### 0.4 验收口径（每个阶段结束都要满足）

- `bun test` 全绿，且用例数不低于该阶段的预期下限。
- 不新增对真实网络的依赖：fake-only，凭据与状态文件隔离到临时目录。
- 改动不涉及 `packages/` 下其它四个包。
- 大文件用局部编辑（Edit），不整体重写 `index.mjs`（当前约 2030 行）。

## 1. 阶段划分

| 阶段 | 内容 | 优先级 | 预期用例数 |
|---|---|---|---|
| A | fake 扩展（可控场景） | 前置 | 121（不变，仅加可控项） |
| B | 跨日保护 + 卡片头对齐 2.6 | P1 | 121 + 8 = 129 |
| C | 领取后回读 + partial/replay 语义 + streak 字段 | P2/P3 | 129 + 14 = 143 |
| D | 一次性到账核对 | P2 | 143 + 8 = 151 |
| E | 转发链路三处防御 | P2 | 151 + 12 = 163 |
| F | 版本、README、收口 | — | 163 全绿（实际 166） |

阶段 A 是 B/C/D 的前置（fake 要先能造场景）。B、C、D、E 之间**无依赖**，可并行派子代理；但 B、C、D 都改 `index.mjs` 的签到段，**同一文件同一区域不要并行改** —— 建议 B→C→D 顺序串行，E 独立并行（改转发段，与签到段不重叠）。

## 2. 阶段 A：fake 扩展（前置）

**文件**：`packages/autoclaw-cn-auth/fake.mjs`

现有可控项（`fake.mjs:64-80`）：`cardVisible` / `cardStatus` / `cardClaimable` / `cardDailyAmount` / `cardBizDate` / `cardMode` / `cardReadCode` / `cardClaimCode` / `cardReadStatus` / `cardClaimStatus` / `cardCalls` / `claimCalls` / `claimRequestIds` / `lastCardHeaders`。

### A.1 新增可控项

| 新增项 | 类型 | 默认 | 用途 |
|---|---|---|---|
| `cardClaimResult` | `""` \| `"success"` \| `"partial_success"` \| `"invalid"` | `""`（= success） | 用例 13、18 |
| `cardClaimItems` | `null` \| `[{amount,status,replayed}]` | `null`（= 单条非 replay） | 用例 14 |
| `cardClaimDrop` | boolean | `false` | 用例 15-17（claim 连接失败） |
| `cardReadSequence` | `string[]`（状态序列） | `[]`（= 每次用 `cardStatus`） | 用例 9-12（回读序列） |
| `cardStreak` | `null` \| `{current_streak_days?, projected_current_streak_days?, days?}` | `{days: 1}` | 用例 35-38 |
| `walletSequence` | `number[]`（余额序列，按调用次序） | `[]`（= 每次用 `walletTotal`） | 用例 22-24 |
| `incomeSequence` | `Array<entries[]>`（流水序列） | `[]`（**空 = 返回空 `entries`**，不回落到 `campaignEntries`） | 用例 21、25、26 |
| `walletStatus` / `incomeStatus` | number | `0` | 用例 24（核对读数失败） |
| `proxy406Empty` | boolean | `false` | 用例 34（空 406） |

### A.2 关键实现要求

- **fake 的 `ledgers_std` 路由必须按 query 分流**（**已核实的坑**）：`fake.mjs:167-168` 用 `url.pathname` 匹配，**不含 query**。而 campaign 流水（`wallet_scope=campaign`）与阶段 D 新增的 income 流水（`asset_type=point&wallet_type=all&flow_direction=income`）**pathname 相同**（都是 `/agent-assetmgr/api/v1/ledgers_std`）。若不按 `url.searchParams` 分流，到账核对会读到活动流水，核对结果全错。
  - 分流判据：`searchParams.get("wallet_scope") === "campaign"` → 走现有 `campaignEntries`；`searchParams.get("flow_direction") === "income"` → 走新增的 `incomeSequence`。
  - `state.ledgerCalls` 拆成 `campaignLedgerCalls` 与 `incomeLedgerCalls` 两个计数（用例 27 要断言 income 调用次数不增加）。
  - 现有 121 条断言里若有依赖 `ledgerCalls` 的，需同步调整。
- **`cardReadSequence`**：读卡路由每次被调用时按下标取状态，用尽后保持最后一个值。跨日场景要把 `biz_date` 与状态**一起**按序返回（序列元素可以是 `{status, bizDate}` 对象）。
- **`cardClaimDrop`**：让 claim 请求直接断开连接（`server.stop` 太重，用 `req.socket.destroy()` 或返回无法解析的响应体并配合 `cardClaimStatus`）。**注意**：`claimCalls` 仍需 +1（断言「发起了 claim」）。
- **`incomeSequence` 的空值语义（阶段 A 实施时的修正）**：空序列必须返回**空 `entries`**，**不能**回落到 `campaignEntries`。理由：到账核对会排除活动（campaign）流水，若忘了设 `incomeSequence` 而兜底返回活动流水，「读到活动流水」与「没读到」表现相同 —— 忘记设序列的用例会静默通过，掩盖 bug。已核实无任何现有代码调用 income 端点（`flow_direction` 只出现在 fake 自己的分流里），因此空值兜底改为 `[]` 不影响现有 121 条。
- **不破坏现有 121 条**：所有新项默认值必须让现有用例的行为**逐字不变**。改完先跑 `bun test` 确认 121 pass，再进阶段 B。

### A.3 验收

- `bun test` 121 pass（新增可控项不改任何现有行为）。
- 手工确认：把 `cardBizDate` 设为昨天、跑一次 `plugin.auth.checkin()`，`claimCalls` 仍为 1（证明 fake 能造出「昨天的卡」且插件当前会领 —— 这是阶段 B 的回归起点）。

## 3. 阶段 B：跨日保护 + 卡片头对齐 2.6（P1）

**文件**：`index.mjs`（卡片段，约 155-445 行）、`index.test.mjs`、`fake.mjs`（`cardRequestOk` 校验）

### B.1 跨日保护

**改哪里**：`readCheckinCard()`（`index.mjs:375-395`）返回的归一化对象增加一个跨日标志；`checkin()` 的卡片段（`index.mjs:1765-1800`）在 claim 前判定。

**语义（对照 `wasm/autoclaw/src/checkin_card.rs:250-270`）**：

```
validIsoDay(s) := s.length === 10 && s[4] === "-" && s[7] === "-" && 其余全为 ASCII 数字
dayNotTurned   := validIsoDay(bizDate) && bizDate < beijingDayOf()
```

- 判定顺序：**先跨日，再可见性，再状态**（`biz_date` 是昨天 + `card_visible: false` → 仍报未跨日）。
- `biz_date` 缺失或格式非法 → `readCheckinCard` 返回 `null`（读卡失败），不猜、不领。
- 未跨日 → **不发 claim**、不删 `cardCache`、卡片段结果为 `{ kind: "dayNotTurned", bizDate }`。

**任务段与活动段的行为**（`checkin()` 内，约 `index.mjs:1800-1900`）：

- 未跨日 → 任务段**不按压**（不查任务列表、不发 `task-complete`），直接走「无任务」分支。对照 `checkin.rs:285-289`（卡片 DayNotTurned 时 `TaskPart::Inactive`）。
- 未跨日 → 活动奖励段（user-info 登录事件 + campaign 流水）**照常执行**。对照 `checkin.rs:454-458`。
- 最终 `outcome` 为 `"inactive"`，message 含服务端日期与「稍后自动重试」（例如 `官方签到尚未跨日（服务端日期 2026-11-30），稍后自动重试`）。

**注意**：`beijingDayOf` 已导出在 `_internal`（`index.mjs:2025`），直接用，不要新造。

### B.2 卡片头对齐 2.6

**改哪里**：`CHECKIN_CARD_VERSION`（`index.mjs:160`）、`checkinCardHeaders()`（`index.mjs:330-345`）。

| 头 | 现状 | 改为 |
|---|---|---|
| `X-Version` | `2.5.3` | `2.6.0` |
| `User-Agent` | 无（运行时默认） | `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) zwork/2.6.0 Chrome/152.0.7977.130 Electron/44.7.0 Safari/537.36` |
| `x-trace-id` | 无 | UUID（与 `X-Request-ID` **各自独立**生成） |
| `X-Tm` | `platformTm()`（跟随宿主） | 固定 `"win"` |

- UA 里的版本号从 `CHECKIN_CARD_VERSION` 拼入，**不写死两处**（参照实现 `headers.rs:49-53` 是模板拼装）。
- 保持不变：`X-Auth-Appid` / `X-Auth-TimeStamp` / `X-Auth-Sign`（`md5(appId&ts&appKey)`）、`X-Product: autoclaw`、`X-Lang: zh-CN`、`X-Channel: official`、`X-Request-ID`、`Accept: application/json`、`Authorization: Bearer`，**不带** `X-Harness-Type` / `X-Client-Type`。
- `fake.mjs` 的 `cardRequestOk`（`fake.mjs:31-34`）当前硬校验 `x-version === "2.5.3"` —— 必须同步改为 `2.6.0`，并加上 UA 与 `x-trace-id` 的校验，否则现有用例会红。

### B.3 新增用例（8 条）

| # | 场景 | 断言 |
|---|---|---|
| 1 | `biz_date` 昨天 + unclaimed + claimable 300 | `outcome === "inactive"`、`claimCalls === 0`、message 含「尚未跨日」与 `2026-11-30` |
| 2 | 同上 | `pressed()` 为空（任务不按压）、`taskListCalls === 0` |
| 3 | `biz_date` 昨天 + `card_visible: false` | 仍报未跨日（判定优先于可见性） |
| 4 | `biz_date` 为 `2026/11/30` / `abc` / 空串 | 不发 claim、卡片段 skipped |
| 5 | `biz_date` 今天 | 正常 claimed（回归） |
| 6 | `biz_date` 明天 | 正常 claimed（只拦早于今天） |
| 7 | 卡片头 | `x-version === "2.6.0"`、UA 含 `zwork/2.6.0` 与 `Chrome/152.0.7977.130`、`x-trace-id` 与 `x-request-id` 均为 UUID 形态且**互不相同**、`x-harness-type` / `x-client-type` 为 undefined、`x-tm === "win"`、`x-auth-sign` 可复算 |
| 8 | 卡片头签名 | `md5("100003&" + x-auth-timestamp + "&38d2391985e2369a5fb8227d8e6cd5e5")` === `x-auth-sign` |

### B.4 验收

- `bun test` ≥ 129 pass。
- 阶段 A 的「昨天的卡会被领掉」探针行为已消失（`claimCalls === 0`）。
- 现有签到卡 13 条用例全绿（含 `x-version` 断言已更新）。

### B.5 回滚点

跨日判定与卡片头是独立的两处改动，若卡片头改动导致 fake 校验或真机异常，可单独回滚 `checkinCardHeaders` 而保留跨日保护（跨日保护是 P1 里更关键的一条）。

## 4. 阶段 C：领取后回读 + partial/replay 语义 + streak（P2/P3）

**文件**：`index.mjs`（`claimCheckinCard`、`readCheckinCard`、`checkin()` 卡片段）

### C.1 领取后回读

**语义（对照 `checkin_card.rs:392-434` 的 `verify_after_claim` 与 `reconcile_after_uncertain`）**：

claim 返回 `result === "success"` 后**回读一次卡片**：
- 回读 `claimed` → `outcome: claimed`，金额取**回读的** `claimed_amount`（缺失则用 claim 的金额），标记服务端已确认；
- 回读 `unclaimed` → `await sleep(800)` 再读一次；仍 `unclaimed` → `outcome: failed`，message 含「提交后复核卡片仍为未领取，请稍后重试」；
- 回读 `processing` → `outcome: inactive`（**不用 pending**，见 C.4），message 含「已提交，奖励发放中，稍后再查」；
- 回读失败 / 不可见 / 未跨日 → 用 claim 的金额报 claimed，标记未服务端确认（**不因复核读不到而丢掉已领取的额度**）。

claim 结果不确定（无响应 / 返回格式无效 / 未知业务码）时走 `reconcile_after_uncertain`：
- 回读 `claimed` → claimed；`processing` → `inactive`（同 C.4）；其余 → failed（message 含原因 + 「请稍后重试」）。

### C.2 语义变更（**破坏性，需显式确认**）

| 场景 | 现状 | 改为 | 理由 |
|---|---|---|---|
| `result === "partial_success"` | `outcome: claimed`，credit 取 `claimed_amount` | `outcome: failed`，message「部分到账 +N，其余稍后重试」，**credit 不计** | 让 magpie 下一轮轮询能补领（现状会把当天标成 done） |
| 所有 `items[].replayed === true` | 按金额算 claimed | `outcome: done`（今日已领），message 不含「+N」 | 重复触发不虚报新增 |
| `650302`（处理中） | `{ kind: "done" }` | `outcome: inactive`（**不用 pending**，见 C.4） | 处理中不是已完成；让后续轮询看到最终态 |

**金额如实性已实测**：现状 `partial_success` + `claimed_amount: 100` → `credit=100`（无虚报）。改动只改 outcome 语义，**不要改 `claimedCardAmount` 的金额计算**。

### C.3 streak 字段

读卡与 claim 的 streak 取值顺序：`current_streak_days` → `projected_current_streak_days` → `days` / `count` / `streak_days`（**保留旧字段兜底**）。只取正整数；0 或缺失 → 不显示连签天数。

现有实现（`index.mjs:390`）：`toNum(streak?.days) ?? toNum(streak?.count) ?? toNum(streak?.streak_days) ?? 0` —— 在最前面插入两个新字段。

message 文案：与参照实现对齐用「连续 N 天」/「连签 N 天」（阶段 F 统一文案）。

### C.4 `pending` 状态的处理（**已改保守方案**）

`outcome: pending` 是**新增**的返回值。**magpie 宿主源码不在本机**（`D:\Desktop\AI\Agent` 是另一个项目，只有 backend/frontend/u9c-mcp-server，无 magpie 主仓库），因此**无法本地验证宿主是否认识 `pending`**。

**决定：不引入新的 `outcome` 值。** 待定语义一律用现有 `outcome: "inactive"` 表达，message 说明「已提交，奖励发放中，稍后再查」。理由：宿主不认的 outcome 可能被当成异常或吞掉，而 `inactive` 是宿主已确认能消费的既有值。

对照表：

| 场景 | outcome | message |
|---|---|---|
| claim success → 回读 `processing` | `inactive` | 「连续签到已提交，奖励发放中，稍后再查」 |
| claim 无响应 → 回读 `processing` | `inactive` | 同上 |
| 到账核对两接口都读不到 | **保持原 outcome** | 附「余额与流水复核暂不可用，请以官方余额为准」 |

`650302`（处理中）的语义变更同理：从 `done` 改为 `inactive`（而非 `pending`）。

**这是与参照实现的刻意偏离**（参照实现用 `pending` + `retryAt`），原因是不引入宿主未验证的状态值。若安安后续能提供 magpie 宿主对 `outcome` 的消费逻辑，可再评估是否引入 `pending`。

### C.5 新增用例（14 条）

| # | 场景 | 断言 |
|---|---|---|
| 9 | claim success → 回读 claimed | `outcome: claimed`，金额取回读值 |
| 10 | claim success → 回读 unclaimed → 800ms → claimed | `outcome: claimed` |
| 11 | claim success → 回读两次都 unclaimed | `outcome: failed`，message 含「复核卡片仍为未领取」 |
| 12 | claim success → 回读 processing | `outcome: inactive`（**不用 pending**，见 C.4），message 含「发放中」 |
| 13 | claim `partial_success` + `claimed_amount: 100` | `outcome: failed`、message 含「部分到账」与 `100`、`credit` 不为 100 |
| 14 | claim success + items 全 `replayed: true` | `outcome: done`，message 不含新增金额语义 |
| 15 | claim 无响应 → 回读 claimed | `outcome: claimed`，`claimCalls === 1` |
| 16 | claim 无响应 → 回读 processing | `outcome: inactive`，message 含「发放中」 |
| 17 | claim 无响应 → 回读 unclaimed | `outcome: failed` |
| 18 | claim 返回格式无效（无 `result` / data 非对象） | 走回读定状态（断言不抛异常） |
| 19 | 业务码回归 | `650304` → done；`650302` → **inactive**（见 C.4）；`650301` → ineligible 且 `claimCalls === 1`；`650303` → failed；`410000` → 抛 expired |
| 20 | 读卡 401 | 整次签到 `signIn: "expired"` |
| 35 | `current_streak_days: 3` | message 含「3 天」 |
| 36 | 只有 `projected_current_streak_days: 2` | message 含「2 天」 |
| 37 | 只有旧字段 `days: 5` | message 含「5 天」（兜底） |
| 38 | streak 全缺失 / 为 0 | message 不含「天」 |

（编号沿用 spec 的清单，35-38 属 P3。）

### C.6 验收

- `bun test` ≥ 143 pass。
- 阶段 B 的 8 条与现有 121 条全绿。

## 5. 阶段 D：一次性到账核对（P2）

**文件**：`index.mjs`（新增核对段 + `checkin()` 编排）、`index.test.mjs`、`fake.mjs`

### D.1 范围界定

**做**：领取前快照钱包余额与积分流水 → 领取后读一次 → diff → 真到账才报 claimed。

**不做**（阶段 2）：持久签到台账（`inFlightUntil` / `retryAt` / `completed` / `verified` / `creditWatch`）、30 分钟 watch 复核状态机、账号变化中止（`ensure_same`）、手动/自动签到区分。

### D.2 快照与 diff

**领取前**（在卡片段与任务段之前）读：
- 钱包总余额：走现有 `WALLETS_PATH`（`/agent-assetmgr/api/v2/wallets?biz_app_id=autoclaw`），取 `data.total_balance`（wire 字段是下划线形态，原文 `totalBalance` 有误，见 spec 8.6）；
- 积分收入流水：`/agent-assetmgr/api/v1/ledgers_std?asset_type=point&wallet_type=all&cursor=&page_size=50&flow_direction=income`，取 `data.entries`（**注意**：这是与 `CAMPAIGN_LEDGER_PATH` 不同的另一个流水端点，现有 `fetchCampaignLedger` 用的是 `wallet_scope=campaign`，不能复用）。

**流水快照**用**条目指纹计数**（对照 `checkin_observe.rs` 的 `snapshot_income` / `diff_income_points`）：指纹取条目的稳定字段组合（`wallet_id` + `wallet_expires_at` + 金额 + 时间戳等），快照记 `Map<fingerprint, count>`；diff 时遍历 after 条目，逐条消耗快照里的计数，未被消耗的计入增量。

**只认非活动（non-campaign）流水**：排除 `metadata.event_type` 前缀为 `autoclaw_user_active` / `autoclaw_user_signup_day` / `autoclaw_weekly_perks` 的条目（与 `promotion.rs` 的 `is_reward` 口径一致）。**避免把活动奖励算进签到积分。**

**领取后**读一次同样的两个接口：

| 观察结果 | 判定 | outcome | message |
|---|---|---|---|
| 流水增量 > 0 | 到账确认 | `claimed` | 附「已核对积分到账 +N」（N = 流水增量） |
| 流水增量 = 0 且余额增量 > 0.001 | 到账确认（余额兜底） | `claimed` | 同上（N = 余额增量四舍五入） |
| 两者都读到、都无新增 | **未到账** | 不报 claimed（`failed` / `inactive`） | 「签到接口返回完成，但余额与积分流水均未见新增积分，请稍后重试」 |
| 两个接口都读不到 | 核对不可用 | **保持原 outcome**（不判死） | 附「余额与流水复核暂不可用，请以官方余额为准」 |

**只在卡片或任务报 claimed 时才核对**；`done` / `inactive` 不发起核对读数（省两次请求）。

**核对读数不写入展示缓存**：不碰 `cardCache` / `campaignCache`，避免签到中间态污染 `usage()` 的展示（`usage()` 的窗口集合不变是硬约束）。

**鉴权失效**：核对期间遇到 401 / 410000 → 抛 `expired`，与其余段落一致。

### D.3 与活动奖励段的边界

现有活动奖励段（`index.mjs:1715-1760`，user-info 登录事件 + campaign 流水确认）**保持不变**。到账核对是**新增的、独立的一段**，两者读的流水端点不同（campaign vs income），判定口径不同（活动前缀 vs 非活动），不要合并。

### D.4 新增用例（8 条）

| # | 场景 | 断言 |
|---|---|---|
| 21 | 领取前后流水新增一条 300 非活动条目 | `outcome: claimed`，message 含「已核对积分到账 +300」 |
| 22 | 流水无新增、余额 +300 | `outcome: claimed`，金额 300（余额兜底） |
| 23 | 流水与余额都读到、都无新增 | **不报 claimed**，message 含「均未见新增积分」 |
| 24 | 钱包与流水接口都失败（`walletStatus` / `incomeStatus` 非 0） | outcome 保持不判死，message 含「复核暂不可用」 |
| 25 | 新增条目 `event_type` 为 `autoclaw_user_active_*` / `autoclaw_weekly_perks_*` | 增量计 0（活动奖励不计入签到） |
| 26 | before 有 2 条同指纹、after 变 3 条 | 增量 1 条而非 2 条（指纹计数，不是比条数） |
| 27 | 签到结果为 `done` / `inactive` | 不发起核对读数（断言 wallets / income 调用次数不增加） |
| 28 | 核对后调 `usage()` | 活动积分窗口不被签到中间态污染（逐窗口断言） |

### D.5 验收

- `bun test` ≥ 151 pass。
- `usage()` 的窗口集合与字段集逐窗口断言不变。
- 签到耗时增加可接受（新增两次读数），但核对失败不判死签到。

### D.6 风险

- 新增的 income 流水端点**未在本插件验证过**（现有代码只用 `wallet_scope=campaign`）。实施时先用一个临时探针确认端点可达、字段形状与 `checkin_observe.rs` 的假设一致；若端点不可用或字段不符，**停下来报告**，不要用 campaign 流水凑合。
- 若上游这两个接口偶发慢，签到可能接近 magpie 超时 —— 核对失败已设计为不判死。

## 6. 阶段 E：转发链路三处防御（P2，与 B/C/D 无文件重叠，可并行）

**文件**：`index.mjs`（转发规范化段，约 719-860 行）

### E.1 历史思考字段移除

新增一个规范化函数（与 `normalizeSystemPrompt` 并列），转发前对 `body.messages` 每条消息删除三个键：`reasoning_content` / `reasoning` / `reasoningContent`。

- **只删不改写**：不拼进正文（参照实现 12-04 从「拼入正文」改为「直接移除」，理由是避免诱发模型模仿输出标记污染会话）。
- 工具调用 id、结果、图片、轮次顺序不动。
- 现有 `normalizeMaxTokens`（`index.mjs:722`）与 `normalizeSystemPrompt`（`index.mjs:821`）的行为不变。

### E.2 身份句改写表扩充

在 `FOREIGN_IDENTITIES`（`index.mjs:739-764`）**追加**，保持「同族内长的在前、不被更短规则遮蔽」的顺序约束。

| from | to |
|---|---|
| `You are ZCode, an interactive agent` | `You are an interactive coding agent` |
| `an agent for ZCode` | `an agent for a coding assistant` |
| `Anthropic's Claude Agent SDK` | `the agent framework` |
| `the Claude Agent SDK` | `the agent framework` |
| `You are an AI agent, powered by DeepSeek Harness` | `You are a helpful coding assistant` |
| `DeepSeek Harness` | `local coding harness` |
| `You operate exclusively in Cursor, the world's best IDE` | `You operate inside a local code editor` |
| `You operate exclusively in Cursor` | `You operate inside a local code editor` |
| `operating in Cursor` | `operating in a local code editor` |
| `running in Cursor` | `running in a local code editor` |
| `powered by Cursor` | `powered by a local assistant` |
| `an agent for Cursor` | `an agent for a coding assistant` |
| `You are Cursor` | `You are a coding agent` |
| `Cursor Agent` | `the coding agent` |
| `Cursor IDE` | `the local IDE` |
| `You are Kimi Code` | `You are a coding agent` |
| `Hermes Agent` | `a coding agent` |

**现有规则的改动**：`You are an AI agent, powered by DeepSeek Harness.` → `... powered by a local coding harness` 改为上表的 `You are a helpful coding assistant`（参照实现 12-06 的口径）。

**防误伤硬要求**：**不对裸词 `cursor` 做替换**（`cursor` 是常见英文词：光标/游标）。只匹配上列带 IDE 语境的完整短语。用例 32 专门防这个。

改写仍只作用于 system 角色消息（现有 `normalizeSystemPrompt` 的遍历逻辑，`isSystemRole`）。

### E.3 空 406 归类

转发响应状态 406 且响应体为空（或解析不出业务码）时，归类为「内容策略拒收」：
- **不**计入账号额度/冷却惩罚（避免同家多号白撞）；
- 提示文案保持中性多方向（① max_tokens 预校验 ② system 首句指纹 ③ 请求形态风控），**不单指提示词**。

**实施前确认**：magpie 宿主如何消费插件返回的错误/状态 —— 若宿主只读 `outcome` 与 `message`，这一步只影响文案与本地归类，不改宿主行为。参照实现 `errors.rs` 的 `classify` / `failure` 是插件内部归类。

### E.4 新增用例（12 条）

| # | 场景 | 断言 |
|---|---|---|
| 29 | 历史 assistant 消息含三个思考键 | 转发体中三键均不存在，`content` 原样不变 |
| 30 | 含 `tool_calls` 的 assistant 消息 | `tool_calls` 结构与 id 不变 |
| 31 | 每条身份句各一条（17 条规则分组覆盖） | 转发体首句为中性措辞（逐条断言 `to` 出现、`from` 不出现） |
| 32 | user 消息含裸词 `cursor`（「移动 cursor 到行尾」） | **不**被改写 |
| 33 | user / assistant 内容含身份句 | 不改写（只 system 角色改写） |
| 34 | 转发响应空 406 | 归类为内容策略拒收，提示含多方向关键词，不触发账号冷却/额度惩罚路径 |

（用例 31 按规则数展开为多条，合计约 12 条新增。）

### E.5 验收

- `bun test` ≥ 163 pass。
- 现有转发相关用例（`normalizeMaxTokens` / `normalizeSystemPrompt` / 模型名回写）全绿。

## 7. 阶段 F：版本、README、收口

**文件**：`package.json`、`README.md`、`docs/specs/` 两个文档（`index.mjs` 无需改动 —— `_internal` 导出已够测试所需）

1. `package.json` 版本 `0.6.1` → `0.7.0`（签到语义有变更：partial_success 改判 failed、650302 改判 inactive（待定语义复用 `inactive`，见 spec 8.6）、跨日不再领取 —— 升 minor）。
2. `_internal` 导出：**实测无需新增**。测试所需的 `beijingDayOf` / `readCheckinCard` / `claimCheckinCard` / `checkinCardHeaders` / `cardCache` / `campaignCache` 在 0.6.1 已导出，阶段 F 未改 `index.mjs`。
3. README 同步：
   - 签到卡段落：2.6 形态（版本、UA、`x-trace-id`）、跨日保护、领取后回读、partial/replay 语义、连签字段；
   - 新增到账核对段落（说明只认非活动流水、指纹计数、失败不判死、阶段 2 不做项）；
   - 转发链路段落：历史思考字段移除、身份句表扩充（27 条、不碰裸词 `cursor`）、空 406 归类；
   - 测试段落：2.6 头校验与 fake 新增可控项。
4. 最终验收：
   - `bun test` 全绿（**实测 166 pass / 0 fail / 685 expect()**，3 个文件）；
   - `git status` 只含本包 6 个文件（`README.md` / `fake.mjs` / `index.mjs` / `index.test.mjs` / `package.json` / `forward.test.mjs`）+ `docs/specs/` 两个文档 + 仓库原有未跟踪项；
   - 既有断言无一被删除或弱化：`git diff index.test.mjs` 的删除项全部是「灵感中心任务退休」（工作区既有改动）或阶段 B/C/D 的必要行为更新（如 `2.5.3` → `2.6.0`、`650302` done → inactive、回读新增一次 `cardCalls`），详见 §10。

## 8. 派子代理的切分建议

| 子代理 | 阶段 | 文件范围 | 依赖 |
|---|---|---|---|
| 1 | A（fake 扩展） | `fake.mjs` | 无（先行） |
| 2 | B（跨日 + 卡片头） | `index.mjs` 卡片段、`fake.mjs` 校验、`index.test.mjs` | A 完成 |
| 3 | C（回读 + partial + streak） | `index.mjs` 卡片段、`index.test.mjs` | A、B 完成（同区域，串行） |
| 4 | D（到账核对） | `index.mjs` 签到段、`fake.mjs`、`index.test.mjs` | A、B、C 完成（同区域，串行） |
| 5 | E（转发链路） | `index.mjs` 转发段、`index.test.mjs` | A 完成即可（**与 2/3/4 并行**，改的是转发段不重叠） |

**并行注意**：`index.mjs` 的签到段（卡片段 + `checkin()`）与转发段（规范化函数）不重叠，但 `index.test.mjs` 是同一文件 —— 并行的子代理 5 与 2/3/4 同时改 `index.test.mjs` 会冲突。**建议子代理 5 用独立的测试文件**（如 `forward.test.mjs`），或等 2/3/4 收口后再做 E。

## 9. 每阶段提交建议

每个阶段结束单独提交，message 用 `autoclaw:` 前缀（沿用仓库既有风格，如 `9a850c0 autoclaw: print the web link from a CLI and claim the desktop check-in card`）：

```
autoclaw: fake upstream can stage the 2.6 card scenarios
autoclaw: never claim the card before the vendor's day has turned
autoclaw: look like the 2.6 desktop client on the check-in card
autoclaw: read the card back before calling a claim successful
autoclaw: confirm the credit actually landed before reporting success
autoclaw: drop history reasoning and the refused harness identities
autoclaw: 0.7.0 — align the check-in card and forwarding with 2.6
```

**不要**在未获安安确认时 `git push` 或发布 npm（发布需走官方源，见记忆 `npm-publish-official-registry`）。

## 10. 实施结果与偏离（2026-12-07 收口）

### 10.1 实际落地

- 版本：`packages/autoclaw-cn-auth/package.json` `0.6.1` → `0.7.0`。
- 测试：`cd packages/autoclaw-cn-auth && bun test` → **166 pass / 0 fail / 685 expect()**，3 个文件（`index.test.mjs` / `forward.test.mjs` / `web.test.mjs`）。测试与 fake 未在阶段 F 改动。
- `index.mjs`：阶段 F 未改任何实现逻辑，也未新增 `_internal` 导出。
- README：局部编辑，保留工作区既有的「灵感中心任务退休」改动；新增签到卡 2.6 / 跨日保护 / 领取后回读 / 语义变更 / 连签字段、一次性到账核对、转发三处防御、`beijingDayOf` 字典序前提、测试段 fake 可控项。

### 10.2 三处实施偏离（与 spec 原文字面不符，均有意保留）

1. **待定状态用 `inactive` 而非 `pending`**（阶段 C.4 已记录，收口确认仍准确）。magpie 宿主源码不在本机，无法验证宿主是否认识 `pending`；`inactive` 是宿主已确认能消费的既有值。`claim` 回读 `processing` 与 `650302` 均报 `inactive`。
2. **到账核对「流水前后都为空」判为「不可用」而非「未到账」**（阶段 D 裁决）。空流水没有基线可比，分不清「没到账」与「该账号流水从未有过记录」；判 `unavailable`（保持原 outcome）。真实未到账形态（流水有历史条目 + 无新增 + 余额不变）仍判 `failed`，由用例 23 实测确认。fake 默认不建模签到入账，严格语义会让 26 条既有用例降级 —— 那是补 fake 建模，不是改插件逻辑。
3. **余额字段是 `data.total_balance` 而非 spec 写的 `totalBalance`**。实际 wire 字段（现有 `usage()` 也读这个），实现以实际字段为准。

### 10.3 既有断言审计（`git diff index.test.mjs`）

删除的断言只有两类，均有对应更新而非弱化：

- 「灵感中心任务退休」（工作区既有改动）：`daily_inspiration_center` 的按压/消息/credit 400 断言移除，改为 `["daily_signin"]` 与 credit 200；灵感中心专有失败用例随任务退休删除或并入 sign-in 用例。
- 阶段 B/C/D 的必要行为更新：`X-Version: 2.5.3` → `2.6.0`；`650302` 由 done 改 inactive；`650303` 由 ineligible 改 failed；claim 成功回读使 `cardCalls` 增加一次；`claimCheckinCard` 返回值新增 `serverVerified`；读卡归一化对象新增 `dayNotTurned`。
- 其余均为新增用例（阶段 B 8 条、C 14 条、D 8 条、E 12 条；`forward.test.mjs` 为新文件）。

未发现既有断言被静默删除或放宽（无 `toBe` → `not.toBe`、`toEqual` → `toContain` 之类的单向弱化）。
