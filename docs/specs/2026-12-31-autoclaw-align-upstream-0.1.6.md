# AutoClaw 对齐上游 v0.1.6（续期失效与错误码保护）+ 通用身份句改写与签到/积分缺口补齐

- 日期：2026-12-31
- 仓库：`magpie-plugins`，包 `packages/autoclaw-cn-auth`（0.10.0 → 0.11.0）
- 分支：`master`；任务起始 HEAD：`ed12f29`（工作区在本任务开始前已有 22 个已修改文件与未跟踪项，属既有 WIP，不得回退或覆盖）
- 上游参考：
  - `ProvidersPlugin/Agent2Providers` `origin/main`（`71128ce`）：国内 v0.1.6 `9bd2ada`（tag `wasm-autoclaw-v0.1.6`）、国际 v0.1.6 `d340292`（tag `wasm-autoclaw-intl-v0.1.6`）。注意：v0.1.6 在 `main`，`origin/beta`（`5f4daaf`）不含。
  - 通用身份子句改写来源：`b7b08a0`（2026-11-29，`prompt.rs`），v0.1.6 未再改。
  - 社区实证：`magpie-community/plugins` `packages/autoclaw` 0.2.42（`7e3d615f`）、0.2.44（`ad9d272f`）、0.2.45（`c5521333`）+ 0.2.46（`2872b50d`）。
  - 本地只读上游副本：`D:/Desktop/AI/Agent/.scratch/recon/Agent2Providers`（只准 `git show`/`git log` 查对象库，禁止 checkout / merge / 改工作区）。
- 状态：**已实施（0.11.0，2026-12-31，已推送 GitHub、发布 npm 并换装 magpie，安装后真机验证通过）**

## Comments

- 2026-12-31 用户拍板（`ask_user_question` 三问，均选推荐项）：
  - **批准范围（本地改动与验证）**：版本 `0.10.0 → 0.11.0`，同步以下四项并更新对应测试、包 README 与根 README 指定行、顺手修 12-22 spec 过时状态行：
    1. 上游 v0.1.6 核心续期失效与错误码保护（映射到 magpie 的 `signIn: "expired"` 契约）。
    2. 上游通用身份子句改写 `rewriteAgentIdentityClause`（放在本地固定表之后）。
    3. 社区实证的积分接口 HTTP 200 + `code:410000` 登录失效识别（及非 2xx body 鉴权码）。
    4. 签到卡 `claim_status: "claimed"` 在无 `card_visible` 时的复核/对账与 usage 行展示，以及旧任务已下线但卡已领时的行展示。
    以及后续的 `bun test` 离线验证、独立 reviewer 验收、主会话真机只读/小流量验证（不得因验证脚本自身消耗一次性 refresh token 而不写回）。
  - **未批余项 / 明确不做**：
    - git commit、git push、npm publish、`magpie plugin rm/add` 换装（均须用户事后逐步单独批准）。
    - 不跟随上游移除国际版 Google OAuth 入口（用户拍板保留）。
    - 不把普通非配额/封禁 403 改成保留登录（用户拍板保持本地 0.3.0 规格：非 401 普通 403 仍 `signIn: "expired"`）。
    - 不改 `810001` 在两地区均按配额 429 的本地现状；不改国际卡头版本 `2.6.0`（不跟上游 `2.6.1`）；不移植 `stripNewlineKeepalive` / `newline_only` 换行分片丢弃、`rewrite_glm_powered_by` 与 agent2api 专属 `error_semantics` / `needsRelogin` 字段。
- 2026-12-31 用户追加批准（原话：「按流程提交推送发布换装」）：
  - **批准范围**：授权在 `master` 上做本票代码/规格 commit 及发布记录 commit、推送到 `lin2670/magpie-plugins`（快进，禁止 force push）、`npm publish` 发布 `magpie-autoclaw-cn-auth@0.11.0` 并轮询 latest、备份后执行 `magpie plugin rm` / `magpie plugin add magpie-autoclaw-cn-auth@0.11.0` 换装及安装后真机复测。
  - **未批余项**：根 `README.md` 本次**不提交不推送**（含其他会话未提交的文档 WIP，且第 89 行引用的 `docs/README.md` 尚未跟踪入 git，推上去会产生死链；本地 0.11.0 行修改保留在工作区）；其余既有 WIP 文件（22 个已改文件中的其他项与未跟踪包/文件）均不纳入本次提交；不替用户重新登录 4 个已失效国内账号；不主动重启网关系统服务（换装按既有 rm/add 热加载流程）。

## 1. 背景与已核实证据

### 1.1 上游 v0.1.5 → v0.1.6 改动实质

v0.1.5→v0.1.6 只改 `client.rs`、`lib.rs`、`refresh.rs` 与版本文件；`chat.rs`/`errors.rs`/`checkin.rs`/`prompt.rs` blob 哈希不变。可移植到 magpie 的增量（agent2api 的 `error_semantics` 握手是宿主 12-26 新机制，magpie 不消费，对应物为 magpie `signIn` 契约）：

- 续期上游 HTTP 401 或业务码 `401/400000/410000` → 登录失效（上游打 `code="refresh_token_expired"`；magpie 抛 `expired(...)` 即带 `signIn:"expired"`）。`400002` 签名失败（含降级后仍 400002）、`410004` 封禁、网络超时/5xx **不**判登录失效。
- 缺 `refresh_token` → 登录失效（上游 401 + `refresh_token_expired`；magpie `signIn:"expired"`）。
- 续期返回未推进或已过期凭据（`9bd2ada:wasm/autoclaw/src/refresh.rs:98-113`）：
  - 新旧 `access` 与 `refresh` 均相同且新有效期缺失或已过期（`unchanged && expires.is_none_or(<= now)`）→ 拒绝。
  - 新 token 已过期（`expires.is_some_and(<= now)`，即使与旧不同也拒绝）→ 拒绝。

### 1.2 本地 0.10.0 现状缺口（已逐行核对，国内/国际共用工厂代码）

- `renewTokens`（`index.mjs` 约 855–880 行）：
  - `unauthorized` 只判 `code === 401 || code === 410_000`，漏 `400_000`（`AUTH_EXPIRED_CODES` 含 `{410_000, 400_000}` 却没用上）。
  - `userapiRequest` 非 2xx（非 401）抛普通 `Error` 只带 `httpStatus`，即使 body 带 `code:410000` 也不是 `expired`。
  - 无 token 未推进/已过期校验，`expires: jwtEnd(nextAccess) || toNum(a?.expires) || 0` 会用旧 `expires` 掩盖问题。
- `auth.refresh`（约 2743–2746 行）：`!auth.refresh` 时返回 `undefined`。当前宿主（2026-12-31 `magpie.exe` 内嵌 `host.js`）对到期返回非对象记普通失败（`gone:false`）并按 30s–30min 指数退避无限重试，**不标 Lapsed、不停续期**；而 `auth.refresh` 抛 `signIn:"expired"` 会让宿主记 `gone:true` 对该凭据 secret 永久停自动续期并写 `Login.Lapsed`。
- 通用身份句：`rewriteIdentities`（约 1791 行）只跑 `FOREIGN_IDENTITIES` 固定表，漏 `You are Grok 4.7 released by xAI.` 等变体。
- 积分读取：`usage()`（约 2850–2864 行）只在 `code === 0` 时采用 wallets 结果；HTTP 200 + `code:410000` 时 v2、v1 都失败后抛普通 `Error("积分查询返回异常 code=410000")`，catch 返回 `signIn:"kept"`，用户只看到「积分查询返回异常」而不是重登提示（社区 #2706 实测 wallets 失效返回 200+410000）。
- 签到卡：
  - `readableCardStatus`（约 552 行）要求 `card.visible`（即 `card_visible === true`）才返回状态，导致真实「无 `card_visible` 但 `claim_status:"claimed"`」响应在 `reconcileCardClaim` 里被判 `failed`、在 `verifyCardClaim` 里无法确认到账（社区 #2706）。
  - `usage()` 行 `cardCounts = card?.visible === true`；`taskRetired` 时即使卡已领也只显示「任务接口已下线」（社区 #2688 / 0.2.44）。
- `checkinCardRequest` 非 2xx Error 未挂 `httpStatus`，与 `userapiRequest` 不一致。

### 1.3 magpie 宿主契约要点（实施时遵守，不写多余字段）

- `expired(msg)` 定义于 `index.mjs:318`，产生带 `signIn: "expired"` 的 Error。
- `usage()` catch 已写为 `return { error: ..., signIn: e?.signIn === "expired" ? "expired" : "kept" }`（约 2993 行）→ 在 `usage` 内抛 `expired(...)` 即自动得到 `signIn: "expired"`，无需改 catch。
- `checkin()` 读卡 catch 与 `readCardAfterWrite` 已显式传播 `e?.signIn === "expired"`。

## 2. 详细设计（只改下述位置，未列出的逻辑不动）

> 行号为任务起始快照参考；实现按函数名/代码内容定位。

### 2.1 非 2xx Error 补 `upstreamCode` 与共享 `isAuthError(e)`

1. `userapiRequest`（约 396–402 行）非 2xx 分支：保留原有消息文本与 `err.httpStatus = res.status`，新增 `err.upstreamCode = codeOf(payload)`（`codeOf` 在 409 行，已支持数字与数字字符串）。**不**在 `userapiRequest` 内直接抛 `expired`（它也被短信/OAuth 登录接口调用，避免改变登录错误路径）。
2. `checkinCardRequest`（约 455–470 行）非 2xx 分支：保留原有消息文本，新增 `err.httpStatus = res.status` 与 `err.upstreamCode = codeOf(payload)`。HTTP 401 分支保持直接抛 `expired` 不变。
3. 在 `expired` 定义附近新增内部辅助（不导出也可，测试经公开入口验证）：

```js
const isAuthError = (e) =>
  e?.signIn === "expired" ||
  e?.httpStatus === 401 ||
  e?.upstreamCode === 401 ||
  (e?.upstreamCode != null && AUTH_EXPIRED_CODES.has(e.upstreamCode))

const isAuthCode = (code) => code === 401 || (code != null && AUTH_EXPIRED_CODES.has(code))
```

### 2.2 `renewTokens(a, region)` 续期保护

保持现有请求顺序与 400002 单次降级不变，按下面结构改写：

- 定义内部 `postRefresh(path)`：调用 `userapiRequest("POST", path, { token: access, body }, region)`，catch 到错误时：若 `isAuthError(e)` 则抛 `expired("AutoClaw 登录态已失效，请重新登录")`，否则原样抛 `e`。
- 首次调 `postRefresh("/userapi/v1/refresh")`；若 `codeOf(payload) === REFRESH_FALLBACK_CODE`（400002），仍调 `postRefresh("/userapi/v1/agent-refresh")` **一次**（降级响应由外层统一按下方 `code` 判定，**不**在 400002 时抛 expired）。
- `const code = codeOf(payload)`；`unauthorized = isAuthCode(code)`（即补上了 `400_000` 与 `401`，并覆盖 `410_000`）。`if (code !== 0 || !nextAccess)` 分支内用 `unauthorized` 决定抛 `expired(...)` 还是普通 `Error`（普通 `Error` 文本保持 `AutoClaw token 刷新失败 code=... msg=...`，供现有 `/失效|刷新失败/` 断言与 400002 失败区分使用）。
- 通过 `code === 0 && nextAccess` 后做凭据推进与有效期校验（对应上游 `refresh.rs:98-113`）：

```js
const nextRefresh = stripBearer(data.refresh_token) || refresh
const nextTokenExp = jwtEnd(nextAccess) // ms 时间戳；非 JWT / 无 exp 返回 0
const unchanged = nextAccess === access && nextRefresh === refresh // access 已是 stripBearer(a?.access)
if ((nextTokenExp > 0 && nextTokenExp <= Date.now()) || (unchanged && nextTokenExp === 0)) {
  throw expired("AutoClaw 续期返回了已过期或无法确认有效期的旧凭据，请重新登录")
}
return {
  access: nextAccess,
  refresh: nextRefresh,
  expires: nextTokenExp || toNum(a?.expires) || 0,
}
```

边界说明（与上游一致，勿扩大）：
- 新旧完全未变（`unchanged`）但新 JWT `exp` 明确在未来 → 允许（上游 `updated` 分支允许）。
- 新旧完全未变且 `jwtEnd` 为 0（非 JWT 无法确认有效期）→ 抛 `expired`。
- 新旧有变化但非 JWT（`nextTokenExp === 0`）→ 不拦截，沿用 `a.expires` 兜底（不误伤不透明 token）。
- `410004` / `400002`（降级后仍 400002）/ 网络错误 / 5xx → 普通 `Error`（`signIn` 不为 `expired`）。

### 2.3 `auth.refresh` 钩子无 refresh_token 抛 `expired`

将（约 2743–2746 行）：

```js
if (auth?.type !== "oauth" || !auth.refresh) return undefined
return locked(() => renewOf(auth))
```

改为：

```js
if (auth?.type !== "oauth") return undefined
if (!auth.refresh) throw expired("AutoClaw 登录态没有 refreshToken，无法续期（请重新登录）")
return locked(() => renewOf(auth))
```

`renewTokens` 开头的 `if (!refresh) throw expired(...)` 保持不变（供 `fresh()` 内部路径）。

### 2.4 积分 wallets 与签到卡读取的鉴权码识别

1. `usage()` wallets 段（约 2848–2864 行）：
   - v2 `userapiRequest` catch：若 `isAuthError(e)` → 抛 `expired("积分接口拒绝了当前登录，请重新登录该账号")`（否则维持原逻辑继续尝试 v1 fallback）。
   - v2 成功返回 payload 后：先取 `v2Code = codeOf(v2)`，若 `isAuthCode(v2Code)` → 抛 `expired(`积分接口拒绝了当前登录（code ${v2Code}），请重新登录该账号`)`；再检查原有 `v2Code === 0 && Array.isArray(...)`。
   - legacy `LEGACY_WALLETS_PATH` 调用包 try/catch：若 `isAuthError(e)` → 抛 `expired("积分接口拒绝了当前登录，请重新登录该账号")`，其他错误原样抛出；返回后若 `isAuthCode(codeOf(legacy))` → 抛同样的 `expired`；否则保持 `code !== 0` 抛普通 `Error("积分查询返回异常 code=...")`。
2. `readCheckinCard`（约 497 行）：`const code = codeOf(payload)` 后先判 `if (isAuthCode(code)) throw expired("AutoClaw 登录态已失效，请重新登录")`，再执行 `if (code !== 0) return null`。`checkinCardRequest` 抛出的非 2xx Error 若 `isAuthError(e)` 也转抛 `expired(...)`（可在 `readCheckinCard` 包一层 try/catch）。`checkin` 主流程已有 catch 重新抛出 `expired`，不会误吞。

### 2.5 签到卡无 `card_visible` 的 `claimed` 与 `usage` 行

1. `readableCardStatus`（约 552 行）改为：

```js
const readableCardStatus = (card) => {
  if (!card || card.dayNotTurned) return ""
  const status = String(card.status ?? "").toLowerCase()
  return card.visible || status === "claimed" ? status : ""
}
```

   - 效果：`verifyCardClaim` / `reconcileCardClaim` 在卡无 `card_visible` 但 `status === "claimed"` 且未跨日时，能确认 `claimed` / `done`。
   - **不改** `checkin` 主流程的领取门槛（仍为 `card && card.visible` 才发起新 claim；隐藏卡不主动写），跨日守卫 `dayNotTurned` 仍优先于 `claimed`（既有 `the cross-day check wins over card_visible:false` 等测试必须原样通过）。

2. `usage()` 每日签到行（约 2900–2920 行）：
   - `cardCounts = card?.visible === true || card?.status === "claimed"`；`cardTaken` 公式不变（`cardCounts && (card.status === "claimed" || card.claimed > 0)`）。
   - `taskRetired` 分支细化（其余 `done` / 非 `taskRetired` 分支公式一律不变）：
     - 当 `taskRetired` 且 `card?.status === "claimed"`：显示已签。金额取 `card.claimed > 0 ? card.claimed : card.dailyAmount`；金额 `> 0` 时文本为 `今日已签 ✓ +${fmtPoints(amount)}`，否则为 `今日已签 ✓`。
     - 当 `taskRetired` 且卡未确认已领：保持原有 `"任务接口已下线"` 或 `"任务接口已下线（+N 签到卡）"` 文本逐字不变（现有 `index.test.mjs` 两条精确断言必须不改而绿）。

### 2.6 通用身份子句改写 `rewriteAgentIdentityClause`（上游 `b7b08a0` 移植）

- 在 `rewriteIdentities(text)` 中，**先**跑完现有 `FOREIGN_IDENTITIES` 固定表替换，**再**调 `text = rewriteAgentIdentityClause(text)`（函数返回新字符串；未命中时返回原串）。
- 严格只经 `rewriteIdentities` 作用于 system / developer（`normalizeSystemPrompt` 已限定 `isSystemRole`，含多模态 text part），**不改** user / assistant / tool。
- 逐行核对上游源码：`git -C D:/Desktop/AI/Agent/.scratch/recon/Agent2Providers show origin/main:wasm/autoclaw/src/prompt.rs` 的 233–262 行（常量 `AGENT_IDENTITY_VERBS`、`AGENT_ROLE_WORDS`）、408–520 行（`rewrite_agent_identity_clause` / `match_agent_identity_tail`）、651–657 行（`is_word_byte` / `is_identity_token_byte`）、624–643 行（`find_line_end` / `find_sentence_end`）。
- JS 实现纪律（吸取 0.10.0 字节下标切碎中文的教训，本包教训见交接文档 §3.2）：
  - 直接用 JS 字符串下标（UTF-16 code unit）操作，**禁止**用 `Buffer.byteLength` / 字节数组下标切字符串。下列字符集合全是 ASCII（单 code unit），用 `charCodeAt` 判断即可与 Rust 字节语义完全一致。
  - 常量照抄：
    - `AGENT_IDENTITY_VERBS`（8 个，注意均带尾部空格）：`"powered by "`、`"built on "`、`"built by "`、`"created by "`、`"developed by "`、`"made by "`、`"trained by "`、`"released by "`。匹配顺序与数组顺序一致。
    - `AGENT_ROLE_WORDS`（15 个，逐字摘自上游 `prompt.rs:246-262`）：`"agent"`、`"assistant"`、`"model"`、`"ai"`、`"llm"`、`"bot"`、`"copilot"`、`"grok"`、`"claude"`、`"gpt"`、`"gemini"`、`"deepseek"`、`"qwen"`、`"kimi"`、`"codex"`。
  - 前缀 `"you are "`（ASCII 大小写不敏感）匹配时，前一个字符若存在且 `isWordByte`（ASCII 字母数字或 `_`）则跳过该次匹配；`after` 只取到本行 `\r` 或 `\n` 之前。
  - `matchAgentIdentityTail(after)`：
    - 循环跳过空格/`\t`；若 `words > 0` 且当前字符为 `,` 则跳过一个逗号并再跳空格/`\t`。
    - 当 `words === 0 || hasRole` 时，若 `after` 从当前位置起以某 verb 开头（ASCII 忽略大小写，按数组顺序取第一个命中），调用 `findSentenceEnd(after, pos + verb.length)`：从给定起点向后找 `.`，要求该 `.` 在 `after` 末尾或下一个字符不是 ASCII 字母数字；找到返回 `[endInAfter, true]`（`endInAfter` 是该句号后一位在 **`after` 内**的下标），否则返回 `[after.length, false]`。随后计算 `clauseEnd = start + "you are ".length + endInAfter`，返回 `{ clauseEnd, endedWithPeriod }`。
    - 若 `words >= 8 || pos >= after.length` → 返回 `null`。
    - 否则读取连续 identity token（字符满足 ASCII 字母数字或 `-`、`_`、`.`、`'`）作为一个 word；若 `pos` 未前进（遇到非 token 字符，如中文或括号开头）→ 返回 `null`。word 去掉末尾所有 `.`（`trim_end_matches('.')` 等价）后若与某个 role word 忽略大小写相等，则 `hasRole = true`；`words += 1`，继续循环。
  - 命中替换文本：`endedWithPeriod` 为 true 用 `"You are a helpful coding assistant."`，否则 `"You are a helpful coding assistant"`；未匹配区间原样拼接。
- 不要移植 `rewrite_glm_powered_by`（本地 `You are powered by the model (named)` → `Current model (name):` 固定规则已在真机实测 200，且先执行后句首不再带 `You are `，通用规则不会破坏它）。
- 验证过的对照例（必须全部满足）：
  - `"You are Grok 4.7 released by xAI."` → `"You are a helpful coding assistant."`
  - `"中文说明\nYou are an AI assistant, developed by Example Corp. Keep this."` → 第一行不变，第二行变为 `"You are a helpful coding assistant. Keep this."`
  - `"You are writing a web app built on React."` → **原样不变**（`hasRole` 为 false 时不在后续词前查动词，上游单测同款）
  - `"You are powered by the model GLM-5.4 · routing group (id: auto/glm-5.4, provider: magpie)."` → 固定表先改为 `"Current model: GLM-5.4 · routing group (id: auto/glm-5.4, provider: magpie)."`，通用规则不再改动它。

## 3. 测试设计（fake-only、零外网）

- `fake.mjs` 允许新增**默认关闭**的开关以支持新用例（例如 `refreshCodeOverride` / `refreshHttpStatus` / `refreshStaticBody` / `walletCode` / 卡响应省略 `card_visible` 的开关等，命名可与现有风格统一）；**默认行为与现有响应格式不得改变**，以保证既有 240 条用例零修改通过（除规格明确允许外不得改既有断言——本规格预期**一条既有断言都不用改**）。
- 测试状态文件隔离沿用现有测试基建（不得写真实 `~/.config/magpie`）。
- 必须新增的用例（放在合适的 `index.test.mjs` / `intl.test.mjs` / `forward.test.mjs` 中，国内共用逻辑至少 CN 全覆盖，关键跨地区路径如 `renewTokens`/`auth.refresh`/usage 410000 用 INTL 各至少抽 1–2 条验证地区透传）：
  1. 续期返回业务码 `400000`（HTTP 200）→ `auth.refresh` 与内部续期均抛 `signIn:"expired"`；返回 `401` body 码同理。
  2. 续期非 2xx（如 HTTP 400/403）body 带 `410000`/`400000` → 抛 `expired`；聊天 401 强刷路径遇到 `400000` 续期响应 → 返回 HTTP 401 + `X-Magpie-Sign-In: expired`（旧实现返回 502 无头，直接抓住本 bug）。
  3. 反向不误伤：续期返回 `400002` 且降级 `agent-refresh` 也返回 `400002`（或降级返回 HTTP 500）→ **不**抛 `signIn:"expired"`；续期返回 `410004` → 不抛 `expired`；续期网络/HTTP 500 → 普通 Error。
  4. 缺 `refresh`：`plugin.auth.refresh({ type: "oauth", access: "a", refresh: "" })` reject 且 `e.signIn === "expired"`（旧实现 resolve `undefined`）；非 oauth `plugin.auth.refresh({ type: "api" })` 仍 resolve `undefined`。
  5. 旧/坏 token 校验：
     - 新旧 access/refresh 均不变且响应非 JWT（无 exp）→ `expired`；
     - 新 access 是已过期 JWT（`exp` 在过去）即使 refresh 变了 → `expired`；
     - 新旧未变但新 JWT `exp` 在未来 → 正常成功；
     - 新 access/refresh 变化但新 token 为不透明非 JWT 字符串 → 正常成功并保留 `a.expires` 兜底。
  6. `usage` wallets：v2（或 v2+v1）HTTP 200 返回 `{code:410000, msg:"用户未登录，请重新登录"}` → `usage.signIn === "expired"` 且 `usage.error` 含「重新登录」（旧实现为 `kept` + 「返回异常」）；`intl` 同样验证一条。
  7. 签到卡 `claimed` 无 `card_visible`：
     - `readableCardStatus` 经 `checkin` 对账/复核链验证：构造卡响应省略 `card_visible`、`claim_status:"claimed"`，使 claim 写响应走未知码/丢响应触发 `reconcileCardClaim`（或复核 `verifyCardClaim`），确认结果不为 failed、能识别已到账（不得调用额外 claim 或乱判）；并验证 `dayNotTurned` 的 claimed 卡仍不确认（跨日守卫优先）。
     - `usage` 行：`taskListMode = "retired"` + 卡已领（有 `card_visible` 与无 `card_visible` 各一条）→ `每日签到` display 为 `今日已签 ✓ +300`（或对应金额）；既有 `任务接口已下线` 两条断言原样通过。
  8. 通用身份子句改写（通过 `loader.fetch` 打到 fake 后检查 `fake.state.chatCalls[...].messages`，同时覆盖字符串与多模态 text part）：
     - Grok `released by`、Grok `powered by`、Claude/GPT 等带角色词变体、>8 词含 role 词命中、无 role 词不触发动词改写（含 `"You are writing a web app built on React."` 原样保留）；
     - **带中文前缀**的 `中文...\nYou are Grok 4.7 released by xAI.`（验证无下标错位）；
     - 大小写混合（`yOu ArE GrOk 4.7 ReLeAsEd By xAI.`）；
     - 有句号保留句号、换行前无句号不加句号且换行与后文保留；
     - `You are powered by the model GLM-5.4 ...` 仍为 0.10.0 的 `Current model: ...` 结果；
     - user / assistant / tool 消息里放 `You are Grok 4.7 released by xAI.` **原样不动**。

## 4. 文档同步（保护既有未提交 WIP）

1. `packages/autoclaw-cn-auth/package.json`：`"version"` 改为 `"0.11.0"`（无 lock 文件）。
2. `packages/autoclaw-cn-auth/README.md`：
   - 在对应章节更新：续期失效（无 refresh_token / 401 / `400000` / `410000` / 未推进或已过期 token → 标记需重登并停自动续期；400002/410004 不误判）、积分 200+410000 识别、签到卡 `claimed` 无 `card_visible` 与行展示、出站整形身份句规则段（补通用子句规则及与 `Current model:` 的顺序关系）、测试段基线数字更新为最终实测 `bun test` 结果（pass / fail / expect 数与文件数）。
3. 根 `README.md`（**当前是未提交 WIP 文件，只准局部精确 edit，不得整文件重写或改其他行**）：
   - 第 16 行 `| autoclaw-cn-auth 0.8.0 |` 改为 `| autoclaw-cn-auth 0.11.0 |`。
   - 在「沿革」（约 39–41 行 AutoClaw 附近，按现有日期序列位置）补三条简短沿革：`2026-12-22` AutoClaw 0.9.0 旧任务接口退役降级与新手任务、`2026-12-23` 0.10.0 pi 1.11 模型行 406 改写修复、`2026-12-31` 0.11.0 对齐上游 v0.1.6 续期失效保护、通用身份子句改写与积分/签到卡口径修正（包内 0.9.0/0.10.0 已发布，本次 0.11.0 发布状态未发布前措辞写「实现」或日期，不提前写「已发布」）。同时 `GLOSSARY.md` 如引用版本处无需改则不改（GLOSSARY 当前无 AutoClaw 版本号行）。
4. `docs/specs/2026-12-22-autoclaw-task-endpoint-retired.md`（既有 WIP，仅改头部状态行）：`- 状态：**待实施**` → `- 状态：**已实施（0.9.0，2026-12-22）**`。
5. 本 spec 的 `状态` 行由**主会话**在验收完成后更新；builder 不改状态行，可在文末追加 `## 8. 实施记录（builder）` 写实现摘要、测试结果与未验证项（勿写 `## Comments` 之外的东西覆盖已有小节）。

## 5. 验收标准与流程

1. builder 自测：`cd D:/Desktop/AI/magpie-plugins/packages/autoclaw-cn-auth && bun test` → 退出码 0，`0 fail`，用例数 ≥ 240 + 新增数；全程只打本地 fake（127.0.0.1），无真实外网请求。
2. 主会话核对真实 diff（区分既有 WIP 与本次改动）并亲自重跑 `bun test`。
3. 独立 `reviewer` 对照本 spec 验收（只读），重点检查：错误码边界（400002/410004 不误伤、普通 403 本地规格不变）、token 推进判据边界、中文前缀下标安全、user 消息不被改写、既有断言零削弱、新用例在旧实现下确实失败。
4. 主会话真机验证（单独做，builder 禁止访问真实凭据或真实 AutoClaw 外网接口）：
   - 直接 import 本地工作树 `index.mjs`（不是已装的 npm 0.10.0），读 `~/.config/magpie/plugin-auth.json`（不回显任何 token/手机号）。
   - **防烧一次性 refresh token 铁律**：注入 mock `client = { auth: { set: async ({ body }) => ... } }` 接住任何续期结果，并在调用前挑选 `expires`（或 `jwtEnd(access)`）距现在 **> 10 分钟** 的账号；若所有候选账号 access 都临期（≤10 分钟），**停止真机写类调用并报告用户**，不得在宿主不知情下消耗 refresh token。
   - 只读 `usage()` 验证：正常账号返回积分与 `signIn` 状态正常（请求间隔 ≥ 3 秒防 429）。
   - 小流量聊天验证（CN 账号 1 次非流式极小请求）：system 含中文前缀 + `You are Grok 4.7 released by xAI.` + 0.10.0 pi 模型行 → 期望 HTTP 200（非 406），且无 401 强刷发生（mock `auth.set` 未被调用）。
5. 提交、推送、发 npm、换装与安装后真机验证：每一步都须用户另行明确批准后才执行，结果记录到本 spec 新增「发布与安装记录」节。

## 6. 风险与不做清单

- 风险：`userapiRequest` 新增 `err.upstreamCode` 属性与 `checkinCardRequest` 新增 `err.httpStatus` 为纯附加字段，不改变既有错误消息与类型；`readCheckinCard` 遇 auth code 改抛 `expired` 会使 `checkin` 在 token 真失效时直接整轮报 expired 而非继续跑任务——这与 `checkin` 注释声明的「an auth failure ends the whole check-in as expired」一致。
- 风险：通用子句改写虽限制在 `You are ...` 起首、≤8 词且含角色词或紧接动词的窄窗口内，仍属模式改写；因此严格放在已验证的固定表之后，并配 8+ 条正反边界用例防误伤普通开发指令（如 React built on）。
- 明确不做：见 `## Comments` 的未批余项清单。

## 8. 实施记录（builder）

- 实现日期：2026-12-31（builder 实施，未 commit / push，未改本文件状态行与 `## Comments`）。
- 代码改动摘要：
  - `index.mjs`：新增 `isAuthError` / `isAuthCode` 辅助；`userapiRequest` 非 2xx Error 附加 `upstreamCode`、`checkinCardRequest` 非 2xx Error 附加 `httpStatus` 与 `upstreamCode`（HTTP 401 仍直接抛 `expired`，普通非鉴权 403 本地 `signIn: "expired"` 规格不变）；`renewTokens` 补 `400000`/`401`/`410000` 与非 2xx body 鉴权码识别、凭据推进/有效期校验（未变非 JWT、已过期 JWT 抛 `expired`；未变未来 exp JWT、变化不透明 token 放行）；`auth.refresh` 缺 `refresh` 抛 `expired`（非 oauth 仍返回 `undefined`）；`usage` wallets v2/v1 识别鉴权码返回 `signIn: "expired"`；`readCheckinCard` 遇鉴权码/鉴权错误抛 `expired`；`readableCardStatus` 支持省略 `card_visible` 的 `claimed`（`dayNotTurned` 仍优先，主流程新 claim 门槛仍要求 `card.visible`）；`usage` 每日签到行 `cardCounts` 与 `taskRetired` 已领分支细化；`rewriteIdentities` 在固定表后追加 `rewriteAgentIdentityClause`（全 JS UTF-16 下标，逐行/8 词窗口/角色词规则与上游 `b7b08a0` 对齐），并导出到 `_internal`。
  - `fake.mjs`：仅新增默认关闭开关并在 `reset()` 复位（续期 HTTP/业务码/`data` 覆盖、v2/v1 钱包业务码与 HTTP 状态、`cardOmitVisible` 与 `cardReadSequence` 的 `omitVisible`）；默认响应与文本未变。
  - 测试：新增 30 条用例（`index.test.mjs` +18、`forward.test.mjs` +8、`intl.test.mjs` +4），既有 240 条断言零修改。
- 测试结果与退出码：
  - `cd D:/Desktop/AI/magpie-plugins/packages/autoclaw-cn-auth && bun test` → 退出码 0，`270 pass / 0 fail / 1055 expect() calls`，5 个测试文件。
  - 临时目录（系统 Temp，用完已删）放置 `git show ed12f29:.../index.mjs` 跑关键 10 项断言脚本 → 退出码 0，`SUMMARY: reproduced 10/10 failures on old index.mjs; React control unchanged`（覆盖续期 400000、非 2xx body 410000、聊天 401 强刷 400000 旧版返回 502、缺 refresh、未推进非 JWT、已过期 JWT、usage 200+410000 旧版 kept、无 `card_visible` 已领卡对账旧版 failed、Grok `released by` 改写、中文前缀下标安全）。
- 文档同步：`package.json` version → `0.11.0`；包 `README.md` 更新续期/积分/签到卡/身份句/测试基线；根 `README.md` 仅将第 16 行 `0.8.0` 改为 `0.11.0` 并在沿革末尾补三条（与 `pre-0.11.0-wip.patch` diff 核对无其他改动）；`2026-12-22` spec 仅改头部状态行为 `已实施（0.9.0，2026-12-22）`。
- 未验证项：真机只读 `usage` / 小流量聊天、独立 reviewer 验收、npm 发布与换装（均由主会话按规格 §5 后续步骤执行）。注：上列 `1055 expect` 为 builder 初稿计数；主会话随后为修复 reviewer 提出的 3 条 P3 在既有用例内补了 1 条断言，最终计数见下节 `1056 expect`。

## 9. 验收与真机验证记录（2026-12-31，主会话执行）

### 9.1 离线测试与独立评审

- 主会话亲自复跑 `cd packages/autoclaw-cn-auth && bun test`：**270 pass / 0 fail / 1056 expect() calls**，5 个测试文件，退出码 0（含修完 P3 后的最终复跑）。既有 240 条断言零修改（三个测试文件相对基线 `ed12f29` 删行均为 0）。
- 根 `README.md` 相对开工前留底 `.state/tasks/pre-0.11.0-wip.patch` 仅多出指定第 16 行版本号与 3 条沿革；12-22 spec 仅改状态行；builder 未改本文件状态行与 `## Comments`。
- 独立 `reviewer`（sessionId `01a2cb72-bf77-703b-8ea8-32ccdcb6382c`）给出 **ACCEPT / pass（0 条 P1、0 条 P2）**：
  - reviewer 在系统临时目录以基线 `ed12f29` 的 `index.mjs` 跑全部新用例反证：`247 pass / 23 fail`（23 条正向用例在旧实现上全失败，另 7 条反向对照用例在旧版通过符合预期），临时目录已清理干净。
  - 对照上游 `prompt.rs`（blob `d8ec626`）核对 8 个动词、15 个角色词与全部下标/边界逻辑等价。
  - reviewer 提出的 3 条 P3（读卡非 2xx 鉴权 body 测试名实不符、README 通用规则措辞漏 `words==0` 分支、`claimed_amount` 为 0 回退分支未真实触发）已由主会话补 `cardReadBodyCode`/`cardClaimedAmountValue` fake 开关与断言、修正 README 措辞与测试基线数字后闭环，并额外确认 README 补记 `cardReadBodyCode`/`cardClaimedAmountValue` 两个开关。

### 9.2 真机验证（主会话直接 import 本地 0.11.0 工作树 `index.mjs`）

| 项目 | 结果 | 说明与约束核对 |
|---|---|---|
| INTL `usage()`（账号 `autoclaw-intl` 下 token 剩余约 22 小时的账号，mock `client`） | 正常返回，`error: null`、`plan: "AutoClaw 国际版"`、`signIn: "kept"`；窗口含 `每日签到: 今日已签 ✓ +300`、`积分余额: 4100`、`活动积分: 剩 4,221（3 个活动）…`；**`refreshWrites: 0`** | 零消耗 refresh token；本地 usage 状态文件通过 `AUTOCLAW_USAGE_STATE_FILE` 指向系统临时文件并在脚本退出前删除，未污染宿主状态 |
| INTL `loader.fetch` 聊天（非流式，`model: glm-5.3`，system 含中文前缀 + `You are Grok 4.7 released by xAI.`） | **HTTP 200**，`content-type: application/json; charset=UTF-8`，回复正文 `"ok"`，回写 `model: "glm-5.3"`，**`refreshWrites: 0`** | 两次调用间隔 3s；未故意向真机发送未改写的 Grok 句去制造 406（避免无意义探测） |
| CN 对照基线（经运行中的 magpie 网关 `model: autoclaw/glm-5.3` 发 1 次极小聊天，此时网关跑的是已装 npm 0.10.0） | 网关回 **HTTP 502**，body 含 `AutoClaw token 刷新失败 code=400000 msg=用户未登录，请重新登录` | 证明真机上 0.10.0 把上游 refresh 的 `400000` 判成了普通 502（不标失效），与上游 v0.1.6 修复动机完全吻合 |
| CN 0.11.0 `plugin.auth.refresh` 探测（对其中 1 个 refresh token 已被服务端拒绝的 CN 账号调 1 次） | reject，实测 `message: "AutoClaw 登录态已失效，请重新登录（用户未登录，请重新登录）"`、`signIn: "expired"` | 上游真实 `400000` 被 0.11.0 正确映射为 magpie 的 `signIn:"expired"`（在 `auth.refresh` 中抛出会令宿主停止该凭据自动续期并标 Lapsed）。未发生续期成功，无需回写凭据 |

**真机未覆盖项与账号现状提醒**：

- 真机 CN 账号共 4 个，其 access token 在本任务开始时均已过期约 7 小时，且 refresh 接口实测返回 `code=400000 用户未登录`（说明其存储的 refresh token 在服务端已失效/被顶掉）。因此 **0.11.0 的 CN 聊天 200 端到端未在真机跑到**（CN 的 401 强刷 → `expired` 已由离线测试覆盖，CN refresh `400000` → `expired` 已真机实证）。这 4 个国内账号需要在 magpie 中重新登录（短信/导入/粘贴 token）后才恢复可用。
- npm 发布、`magpie plugin` 换装与安装后真机复测：已由用户于 2026-12-31 批准并完成，记录见 §10。

## 10. 发布与安装记录（2026-12-31）

- 代码与规格提交：`1d97b84`（`autoclaw: align with upstream 0.1.6 renewal failure semantics and identity rewriting`，9 个文件）。根 `README.md` 按授权边界未提交（含其他会话未提交 WIP，且引用了尚未入 git 的 `docs/README.md`；本地工作区已保留 0.11.0 改动）。
- GitHub 推送：以 `gh auth token` 直连 `github.com`（`-c http.sslVerify=false`）快进推送 `master` 成功；`gh api repos/lin2670/magpie-plugins/commits/master` 核实远端 SHA 为 `1d97b8432691ba96b30061e6884fdb59e01f7826`，并已同步本地 `refs/remotes/origin/master`。
- npm 发布：`npm publish --registry https://registry.npmjs.org` → `+ magpie-autoclaw-cn-auth@0.11.0`。registry 版本时间戳 `time["0.11.0"] = 2026-12-31T10:52:53.406Z`（本次从 publish 返回到 `latest` 生效耗时约 5 分钟，非历史的约 1 分钟）。另发现裸 tarball URL 在传播窗口被 Cloudflare 边缘缓存了 404（`cache-control: public, max-age=300`），带 `?nocache=` 参数绕过缓存打源站已是 200（72836 字节），裸 URL 直到缓存满 300s 过期后才变 200。
- 换装备份：`~/.config/magpie/plugins.json.bak-before-autoclaw-011-20261231-185311` 与 `plugin-auth.json.bak-before-autoclaw-011-20261231-185311`。换装前 spec 为 `magpie-autoclaw-cn-auth@0.10.0`，账号 4 CN + 2 INTL。
- 换装过程与一次失败处理：
  - `magpie plugin rm "magpie-autoclaw-cn-auth@0.10.0"` 成功（`RM_EXIT=0`）。
  - 首次 `magpie plugin add magpie-autoclaw-cn-auth@0.11.0` 失败（`ADD_EXIT=1`）：magpie 内调的 `bun add` 读取 `~/.npmrc` 的默认 `registry=https://registry.npmmirror.com`，npmmirror 尚未同步 0.11.0 报 `No version matching "0.11.0" found`。
  - 未修改用户 `.npmrc`，仅在单次命令环境变量注入 `NPM_CONFIG_REGISTRY=https://registry.npmjs.org` 与 `npm_config_registry=https://registry.npmjs.org` 重新执行 `magpie plugin add magpie-autoclaw-cn-auth@0.11.0` → exit 0（`✓ added magpie-autoclaw-cn-auth@0.11.0`），恢复后全程未留下插件缺失状态。
- 安装后核对：`magpie plugin list --json` → loaded spec 为 `magpie-autoclaw-cn-auth@0.11.0`、`provides: ["autoclaw", "autoclaw-intl"]`；providers 中 `autoclaw` 4 个账号、`autoclaw-intl` 2 个账号（6 个原样保留）。运行中的 magpie 网关热加载了 0.11.0，未重启系统服务。
- 安装后网关真机测试（`http://127.0.0.1:3425/v1/chat/completions`）：

| 路由与请求 | 结果 |
|---|---|
| `autoclaw/glm-5.3`（非流式小请求） | **HTTP 401**（换装前同路由实测为 **502**），消息 `AutoClaw 国内版: AutoClaw 登录态已失效，请重新登录（用户未登录，请重新登录）`；`X-Magpie-Sign-In` 响应头被宿主按契约剥除；`usage.jsonl` 记录 `provider: autoclaw, model: glm-5.3, status: 401` |
| `autoclaw-intl/glm-5.3`（system 含中文前缀 + `You are Grok 4.7 released by xAI.`，非流式） | **HTTP 200**，回复正文 `"ok"`，模型名回写 `autoclaw-intl/glm-5.3`；`usage.jsonl` 记录 `provider: autoclaw-intl, model: glm-5.3, status: 200` |

- 遗留提醒：4 个国内账号因上游已拒绝其 refresh token（`code 400000`），现已被 0.11.0 如实标为登录失效（401）；需在 magpie 中重新登录（短信/导入/粘贴 token）后才恢复使用。
