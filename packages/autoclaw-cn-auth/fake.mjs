// the fake AutoClaw upstream: the account domain (signed login / refresh /
// points / check-in / model catalog) and the LLM proxy, both on one local
// port (they share a host in the real vendor).

import { createHash } from "node:crypto"
import { _internal } from "./index.mjs"

// the client version the plugin stamps on identity-tasks traffic — read from
// the plugin itself so a bump there cannot silently stale the fake's checks
const NEWBIE_CLIENT_VERSION = _internal.NEWBIE_CLIENT_VERSION

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

// a JWT-shaped token whose payload carries exp / user_id / device_id, so the
// plugin's jwtEnd (and the real server's claims) see the same shape
function jwt(exp, userId, deviceId) {
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString("base64url")
  return `${enc({ alg: "HS256", typ: "JWT" })}.${enc({ user_id: userId, device_id: deviceId, exp })}.sig`
}

// an ISO timestamp in the vendor's ledger shape (`+08:00`), so every row's
// Beijing day is unambiguous
const beijingIso = (ms = Date.now()) => new Date(ms + 8 * 3600e3).toISOString().replace(/\.\d+Z$/, "+08:00")

// the vendor's day runs on Beijing time (the card's `biz_date`)
const beijingDay = (ms = Date.now()) => new Date(ms + 8 * 3600e3).toISOString().slice(0, 10)

const APP_ID = "100003"
const APP_KEY = "38d2391985e2369a5fb8227d8e6cd5e5"

// the desktop client's 「签到卡」 routes and the idempotency key's UUID shape
const CARD_PATH = "/asset-operation/api/v1/checkin/card"
const CLAIM_PATH = "/asset-operation/api/v1/checkin/claim"
const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

// the 2.6 client's card headers: signed, an `X-Request-ID` plus an independent
// `x-trace-id`, the masquerade UA, `X-Version` 2.6.0, and none of magpie's
// harness headers (the plugin must look like the desktop app on these paths)
const CARD_UA = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) zwork/2.6.0 Chrome/152.0.7977.130 Electron/44.7.0 Safari/537.36`
const cardRequestOk = (h) =>
  !h.get("x-harness-type") &&
  !h.get("x-client-type") &&
  Boolean(h.get("x-request-id")) &&
  UUID_SHAPE.test(h.get("x-trace-id") ?? "") &&
  h.get("x-version") === "2.6.0" &&
  h.get("user-agent") === CARD_UA

// ── the two deployments ────────────────────────────────────────────────────
// The 国际版 differs on the wire in exactly the places below (measured
// 2026-12-12): the task list is a bare array with four tasks (daily_signin pays
// 400/day), there is no subscribe-info route (404), the catalog ships glm-5.4
// (six models), and the wallets are the same v2 shape with 奖励积分 labels.
// Everything else (signing, check-in card, ledgers, user-info, proxy) is shared.
const CN_TASK_IDS = ["daily_signin", "daily_inspiration_center"]
const INTL_TASK_IDS = ["daily_signin", "daily_inspiration_center", "invite_friends", "upgrade_pc_app"]
const CN_SIGNIN_REWARD = 200
const INTL_SIGNIN_REWARD = 400
const CN_WALLETS = [
  { public_wallet_type: "daily", display_name: "赠送积分", balance: 200, display: true, priority: 1 },
  { public_wallet_type: "long_term", display_name: "通用积分", balance: 12500, display: true, priority: 3 },
  { public_wallet_type: "hidden", display_name: "隐藏", balance: 999, display: false, priority: 2 },
]
const INTL_WALLETS = [
  { public_wallet_type: "reward", display_name: "奖励积分", balance: 10700, balance_view: "1w", display: true, priority: 10 },
]

const CN_CATALOG = [
  { id: "zaicoding_glm-5.3", name: "GLM-5.3", reasoning: true, input: ["text"], contextWindow: 1048576, maxTokens: 307200, creditConsumptionLevel: "低" },
  { id: "zai_glm-5.3-flash", name: "GLM-5.3-Flash", reasoning: true, input: ["text", "image"], contextWindow: 1048576, maxTokens: 131072, creditConsumptionLevel: "中" },
  { id: "zai_auto", name: "Auto", reasoning: true, input: ["text", "image"] },
  { id: "zai_auto-fast", name: "Auto Fast", reasoning: true, input: ["text"] },
]
const INTL_CATALOG = [
  { id: "zai_auto", name: "Auto", reasoning: true, input: ["text", "image"] },
  { id: "zai_auto-fast", name: "Auto Fast", reasoning: true, input: ["text"] },
  { id: "zai_glm-5.4", name: "GLM-5.4", reasoning: true, input: ["text", "image"], contextWindow: 1048576, maxTokens: 131072, creditConsumptionLevel: "低" },
  { id: "zaicoding_glm-5.3", name: "GLM-5.3", reasoning: true, input: ["text"], contextWindow: 1048576, maxTokens: 307200, creditConsumptionLevel: "低" },
  { id: "zai_glm-5.3-flash", name: "GLM-5.3-Flash", reasoning: true, input: ["text", "image"], contextWindow: 1048576, maxTokens: 131072, creditConsumptionLevel: "中" },
  { id: "zai_glm-5.3-flashx-legal", name: "GLM-5.3-FlashX-Legal", reasoning: true, input: ["text"], contextWindow: 1048576, maxTokens: 131072 },
]

// one deployment's mutable fake state. The two never share fields, so a case
// staged on the 国际版 cannot leak into the 国内版 assertions.
function makeState(kind) {
  const intl = kind === "intl"
  const state = {
    phone: "13800138000",
    code: 123456,
    userId: "20260001",
    deviceId: "0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0",
    access: jwt(Math.floor(Date.now() / 1000) + 3600, "20260001", "0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0"),
    refresh: "refresh-1",
    signinDone: false,
    // a non-auth business failure for one task (0 = healthy): the plugin must
    // report it and still press the other task
    signinError: 0,
    inspirationError: 0,
    // when true, /userapi/v1/refresh answers 400002 and the plugin must
    // degrade to /userapi/v1/agent-refresh
    refreshNeedsFallback: false,
    // optional refresh overrides (0 / null = default behaviour): HTTP status
    // and business code per endpoint, or a fixed `data` object for code 0
    refreshHttpStatus: 0,
    agentRefreshHttpStatus: 0,
    refreshCodeOverride: 0,
    agentRefreshCodeOverride: 0,
    refreshStaticData: null,
    // user-info: a non-zero code models a failed login event (the plugin must
    // not treat it as reached)
    userInfoCode: 0,
    // the wallets payload (null = the deployment's default rows)
    walletTotal: intl ? 10700 : 12700,
    walletRows: intl ? INTL_WALLETS : null,
    // per-call balance sequence (empty = always walletTotal) and an HTTP
    // status to fail the wallets read with
    walletSequence: [],
    walletStatus: 0,
    // v2 wallet business code override (0 = normal code 0); legacy v1 wallet
    // overrides (0 = keep the fake's default 404 on wallet-instances)
    walletCode: 0,
    walletLegacyCode: 0,
    walletLegacyStatus: 0,
    // task-list answering: normal | empty | error | quota | banned | retired
    taskListMode: "normal",
    // task-complete answering: "" = follow taskListMode (retired → 404);
    // "retired" forces the submit route's 404 while the list stays readable
    taskCompleteMode: "",
    // the newbie tasks (identity-tasks): the configured list (default empty)
    // and optional HTTP / business-code overrides for the read. complete flips
    // the matching item to completed unless newbieCompleteNoFlip is set.
    newbieTasks: [],
    newbieCompleteCode: 0,
    newbieCompleteMsg: "",
    newbieCompleteNoFlip: false,
    identityStatus: 0,
    identityCode: 0,
    identityCalls: 0,
    identityCompleteCalls: 0,
    lastIdentityCompleteBody: null,
    // the campaign ledger rows and an HTTP status to fail with
    campaignEntries: [],
    ledgerStatus: 0,
    // the income (points) ledger sequence: each element is an entries[] read
    // one per call (empty = campaignEntries); an HTTP status to fail with
    incomeSequence: [],
    incomeStatus: 0,
    // the desktop client's 「签到卡」 (2.5.x). Hidden unless a case shows it, so
    // the task-only expectations stay exactly as they were. cardMode picks a
    // canned server behaviour: normal | hidden | error | notEligible |
    // alreadyClaimed | processing; cardReadCode / cardClaimCode override the
    // business code and cardReadStatus / cardClaimStatus the HTTP status.
    cardVisible: false,
    cardClaimable: 300,
    cardStatus: "unclaimed", // unclaimed | claimed | processing
    cardDailyAmount: 300,
    cardBizDate: "", // "" = today's Beijing day
    cardMode: "normal",
    cardReadCode: 0,
    cardClaimCode: 0,
    cardReadStatus: 0,
    cardReadBodyCode: 0, // optional body code for non-2xx cardReadStatus (0 = 500_000)
    cardClaimedAmountValue: null, // null = claimed_amount mirrors cardDailyAmount
    cardClaimStatus: 0,
    // the check-in scenarios the later phases stage: the claim's `data.result`
    // ("" = success), the claim's `items` (null = one non-replayed item), and a
    // transport-level claim drop (the counter still advances)
    cardClaimResult: "",
    cardClaimItems: null,
    cardClaimDrop: false,
    // the card read sequence, consumed one per read (a status string or a
    // `{status, bizDate}` pair); empty = use cardStatus / cardBizDate
    cardReadSequence: [],
    // omit the `card_visible` field from card reads altogether (default false)
    cardOmitVisible: false,
    // the card's `daily.streak` payload; null = no streak block
    cardStreak: { days: 1 },
    cardCalls: 0,
    claimCalls: 0,
    claimRequestIds: [],
    lastCardHeaders: null,
    // the login hook: when set, a successful user-info pays one today-dated
    // activity credit into the ledger (amount / description configurable) —
    // the vendor's auto-grant, so the check-in's read-back has something to see
    creditOnUserInfo: null,
    creditOnUserInfoPaid: false,
    // a chat refusal to model: null | "quota" | "banned" | 401 (proxy HTTP status)
    chatRefusal: null,
    proxyStatus: 0,
    sendCodeCalls: [],
    loginCalls: [],
    refreshCalls: [],
    agentRefreshCalls: [],
    taskCalls: [],
    taskListCalls: 0,
    userInfoCalls: [],
    // ── the 国际版's web OAuth (see docs/specs/2026-12-12-autoclaw-intl.md) ──
    // captcha config step ①; `enabled: true` models the Aliyun slider
    captchaConfig: { enabled: true, region: "cn", prefix: "x", scene_id: "s", captcha_supplier: "aliyun" },
    // the `state` step ② puts into the consent URL, and the authorization
    // code step ④ accepts
    oauthState: "state-123",
    oauthCode: "code-ok",
    // a business code for step ② (0 = the normal answer)
    oauthUrlCode: 0,
    // an explicit consent URL ("" = the standard one carrying oauthState)
    oauthUrl: "",
    // the loopback ports step ② accepts (the client's registered four)
    oauthPorts: [18432, 19654, 19723, 53699],
    // step ④'s tokens (the access token carries the standard JWT claims)
    oauthAccess: jwt(Math.floor(Date.now() / 1000) + 3600, "intl-1001", "1".repeat(64)),
    oauthRefresh: "intl-refresh-1",
    oauthUserId: "intl-1001",
    // the login route's `user_name`. "" = the deployment default: the 国际版
    // answers the server's own `"None"`, the 国内版 keeps a real-looking name
    oauthUserName: "",
    // the account profile (the 国际版的 display-name fallback): a non-zero HTTP
    // status fails the read, and the email supplies the name's local part
    profileStatus: 0,
    profileEmail: "tester@example.com",
    profileCalls: 0,
    lastProfileHeaders: null,
    lastProfileBody: null,
    // every ①②④ call: { path, body }
    oauthCalls: [],
    // the campaign / income ledgers share a pathname, so their call counts are
    // tracked separately; `ledgerCalls` stays the campaign alias existing
    // assertions rely on
    campaignLedgerCalls: 0,
    incomeLedgerCalls: 0,
    ledgerCalls: 0,
    // the subscription read: the 国际版 route answers 404 and the plugin must
    // never call it; the counter proves that
    subscribeCalls: 0,
    walletCalls: 0,
    chatCalls: [],
    catalogCalls: 0,
    lastUserapiHeaders: null,
    lastUserInfoHeaders: null,
    lastProxyHeaders: null,
    lastAuthHeader: null,
    // force an empty 406 from the LLM proxy (the content-policy refusal shape)
    proxy406Empty: false,
    reset() {
      state.signinDone = false
      state.signinError = 0
      state.inspirationError = 0
      state.refreshNeedsFallback = false
      state.refreshHttpStatus = 0
      state.agentRefreshHttpStatus = 0
      state.refreshCodeOverride = 0
      state.agentRefreshCodeOverride = 0
      state.refreshStaticData = null
      state.userInfoCode = 0
      state.walletTotal = intl ? 10700 : 12700
      state.walletRows = intl ? INTL_WALLETS : null
      state.walletSequence = []
      state.walletStatus = 0
      state.walletCode = 0
      state.walletLegacyCode = 0
      state.walletLegacyStatus = 0
      state.taskListMode = "normal"
      state.taskCompleteMode = ""
      state.newbieTasks = []
      state.newbieCompleteCode = 0
      state.newbieCompleteMsg = ""
      state.newbieCompleteNoFlip = false
      state.identityStatus = 0
      state.identityCode = 0
      state.identityCalls = 0
      state.identityCompleteCalls = 0
      state.lastIdentityCompleteBody = null
      state.campaignEntries = []
      state.ledgerStatus = 0
      state.incomeSequence = []
      state.incomeStatus = 0
      state.cardVisible = false
      state.cardClaimable = 300
      state.cardStatus = "unclaimed"
      state.cardDailyAmount = 300
      state.cardBizDate = ""
      state.cardMode = "normal"
      state.cardReadCode = 0
      state.cardClaimCode = 0
      state.cardReadStatus = 0
      state.cardReadBodyCode = 0
      state.cardClaimedAmountValue = null
      state.cardClaimStatus = 0
      state.cardClaimResult = ""
      state.cardClaimItems = null
      state.cardClaimDrop = false
      state.cardReadSequence = []
      state.cardOmitVisible = false
      state.cardStreak = { days: 1 }
      state.cardCalls = 0
      state.claimCalls = 0
      state.claimRequestIds = []
      state.lastCardHeaders = null
      state.creditOnUserInfo = null
      state.creditOnUserInfoPaid = false
      state.chatRefusal = null
      state.proxyStatus = 0
      state.proxy406Empty = false
      state.sendCodeCalls = []
      state.loginCalls = []
      state.refreshCalls = []
      state.agentRefreshCalls = []
      state.taskCalls = []
      state.taskListCalls = 0
      state.userInfoCalls = []
      state.campaignLedgerCalls = 0
      state.incomeLedgerCalls = 0
      state.ledgerCalls = 0
      state.subscribeCalls = 0
      state.walletCalls = 0
      state.chatCalls = []
      state.catalogCalls = 0
      state.lastUserapiHeaders = null
      state.lastUserInfoHeaders = null
      state.lastProxyHeaders = null
      state.lastAuthHeader = null
      state.captchaConfig = { enabled: true, region: "cn", prefix: "x", scene_id: "s", captcha_supplier: "aliyun" }
      state.oauthState = "state-123"
      state.oauthCode = "code-ok"
      state.oauthUrlCode = 0
      state.oauthUrl = ""
      state.oauthPorts = [18432, 19654, 19723, 53699]
      state.oauthAccess = jwt(Math.floor(Date.now() / 1000) + 3600, "intl-1001", "1".repeat(64))
      state.oauthRefresh = "intl-refresh-1"
      state.oauthUserId = "intl-1001"
      state.oauthUserName = ""
      state.profileStatus = 0
      state.profileEmail = "tester@example.com"
      state.profileCalls = 0
      state.lastProfileHeaders = null
      state.lastProfileBody = null
      state.oauthCalls = []
    },
  }
  return state
}

export function fakeAutoClaw() {
  const state = makeState("cn")
  const intlState = makeState("intl")

  // every account-domain request must carry the client's fingerprint: the
  // sign is recomputed from the appId it names and the timestamp it sent
  const signedOk = (headers) => {
    const appId = headers.get("x-auth-appid") ?? ""
    const ts = headers.get("x-auth-timestamp") ?? ""
    const sign = headers.get("x-auth-sign") ?? ""
    if (appId !== APP_ID) return false
    const expect = createHash("md5").update(`${appId}&${ts}&${APP_KEY}`).digest("hex")
    if (sign !== expect) return false
    // the real intl gateway's WAF answers Bun's own User-Agent with 405
    // (measured 2026-12-12): guard the client UA so a regression fails here
    // rather than as a mystery 405 on real sign-ins
    const ua = headers.get("user-agent") ?? ""
    return ua !== "" && !/^Bun\//.test(ua)
  }

  // one request against one deployment's state. `kind` is "cn" or "intl": the
  // two answer differently only where the vendor does (task-list shape and
  // task ids/rewards, the absent subscribe route, the catalog, wallet labels).
  async function handle(req, state, kind) {
    const intl = kind === "intl"
    {
      const url = new URL(req.url)
      const path = url.pathname
      const signed = signedOk(req.headers)

      // paths that need a live Bearer token as well as the signature
      const AUTHED = new Set([
        "/agent-assetmgr/api/v2/wallets",
        "/agent-assetmgr/api/v1/points/expiring",
        "/agent-assetmgr/api/v1/ledgers_std",
        "/agent-assetmgr/api/v1/identity-tasks",
        "/agent-assetmgr/api/v1/identity-tasks/complete",
        "/agentpay/v1/assistant/subscribe-info",
        "/autoclaw-proxy/proxy/autoclaw-task-complete",
        "/autoclaw-proxy/proxy/autoclaw-task-list",
        "/asset-operation/api/v1/checkin/card",
        "/asset-operation/api/v1/checkin/claim",
      ])
      const isAccountDomain =
        path.startsWith("/userapi/") || path.startsWith("/agent-assetmgr/") || path.startsWith("/agentpay/") || AUTHED.has(path)

      // ── account domain ────────────────────────────────────────────────
      if (isAccountDomain) {
        if (!signed) return json(401, { code: 400_002, msg: "签名校验失败" })
        state.lastUserapiHeaders = Object.fromEntries(req.headers)
        state.lastAuthHeader = req.headers.get("authorization")
        if (AUTHED.has(path) && state.lastAuthHeader !== `Bearer ${state.access}`)
          return json(401, { code: 410_000, msg: "登录态已失效" })
        const body = await req.json().catch(() => ({}))

        if (path === "/userapi/v1/agent-send-code") {
          state.sendCodeCalls.push(body)
          if (body.phone !== state.phone) return json(200, { code: 400_001, msg: "请求数据有问题,请检查后重试" })
          if (!body.device_id) return json(200, { code: 400_001, msg: "请求数据有问题,请检查后重试" })
          return json(200, { code: 0, msg: "ok", data: { result: true } })
        }

        if (path === "/userapi/v1/agent-login/") {
          state.loginCalls.push(body)
          // the code must be a JSON number (agent2api's lesson)
          if (typeof body.code !== "number") return json(200, { code: 400_001, msg: "请求数据有问题,请检查后重试" })
          if (body.code !== state.code) return json(200, { code: 630_202, msg: "抱歉,验证码错误，请输入正确验证码！" })
          if (body.platform !== "web") return json(200, { code: 400_001, msg: "请求数据有问题,请检查后重试" })
          state.access = jwt(Math.floor(Date.now() / 1000) + 3600, state.userId, body.device_id)
          state.refresh = "refresh-2"
          return json(200, { code: 0, msg: "ok", data: { access_token: state.access, refresh_token: state.refresh } })
        }

        if (path === "/userapi/v1/refresh" || path === "/userapi/v1/agent-refresh") {
          const isFallback = path.endsWith("agent-refresh")
          ;(isFallback ? state.agentRefreshCalls : state.refreshCalls).push(body)
          const codeOverride = isFallback ? state.agentRefreshCodeOverride : state.refreshCodeOverride
          const httpOverride = isFallback ? state.agentRefreshHttpStatus : state.refreshHttpStatus
          if (httpOverride) return json(httpOverride, { code: codeOverride || 500_000, msg: "token 刷新接口异常" })
          if (state.refreshNeedsFallback && !isFallback) return json(200, { code: 400_002, msg: "签名校验失败" })
          if (codeOverride) return json(200, { code: codeOverride, msg: codeOverride === 400_002 ? "签名校验失败" : "登录态已失效" })
          if (body.refresh_token !== state.refresh) return json(200, { code: 401, msg: "登录态已失效" })
          if (body.source_id !== "autoclaw") return json(200, { code: 400_001, msg: "参数错误" })
          if (state.refreshStaticData) return json(200, { code: 0, msg: "ok", data: state.refreshStaticData })
          state.access = jwt(Math.floor(Date.now() / 1000) + 3600, state.userId, state.deviceId)
          state.refresh = `refresh-${state.refreshCalls.length + state.agentRefreshCalls.length + 2}`
          return json(200, { code: 0, msg: "ok", data: { access_token: state.access, refresh_token: state.refresh } })
        }

        if (path === "/userapi/v1/user-info") {
          state.lastUserInfoHeaders = Object.fromEntries(req.headers)
          state.userInfoCalls.push(body)
          const h = req.headers
          // the server only records the login event under the official desktop
          // fingerprint (UA / 2.2.0 / win-x64 / AutoClaw20)
          const official =
            h.get("user-agent") === "AutoClaw/2.2.0 (win-x64)" &&
            h.get("x-version") === "2.2.0" &&
            h.get("x-tm") === "win-x64" &&
            h.get("x-channel") === "AutoClaw20" &&
            h.get("x-product") === "autoclaw" &&
            h.get("x-lang") === "zh-CN" &&
            h.get("authorization") === `Bearer ${state.access}`
          if (!official) return json(403, { code: 400_002, msg: "客户端指纹不匹配" })
          if (body.source_id !== "autoclaw" || !body.device_id) return json(200, { code: 400_001, msg: "参数错误" })
          if (state.userInfoCode) return json(200, { code: state.userInfoCode, msg: "登录事件记录失败" })
          // the login hook pays the activity (idempotent: one credit per day)
          if (state.creditOnUserInfo && !state.creditOnUserInfoPaid) {
            state.creditOnUserInfoPaid = true
            state.campaignEntries.push({
              wallet_id: "w-login",
              wallet_scope: "campaign",
              mutation_type: "credit",
              amount: state.creditOnUserInfo.amount ?? 10000,
              occurred_at: beijingIso(),
              metadata: {
                event_type: state.creditOnUserInfo.event_type ?? "autoclaw_user_active",
                activity_id: state.creditOnUserInfo.activity_id ?? "autoclaw_user_active_reward_202611",
                description: state.creditOnUserInfo.description ?? "每周限时激励",
              },
            })
          }
          return json(200, { code: 0, msg: "ok", data: { daily_check_in_completed_on_request: false } })
        }

        if (path === "/agent-assetmgr/api/v2/wallets") {
          const readIndex = state.walletCalls++
          if (state.walletStatus) return json(state.walletStatus, { code: 500_000, msg: "内部错误" })
          if (state.walletCode) return json(200, { code: state.walletCode, msg: "用户未登录，请重新登录" })
          const wallets = state.walletRows ?? CN_WALLETS
          // a staged balance sequence wins over the fixed total (the last value
          // repeats once the sequence is exhausted)
          const seq = state.walletSequence
          const total = seq.length ? seq[Math.min(readIndex, seq.length - 1)] : state.walletTotal
          return json(200, {
            code: 0,
            msg: "ok",
            data: { total_balance: total, wallets },
          })
        }

        if (path === "/agent-assetmgr/api/v1/wallet-instances") {
          if (state.walletLegacyStatus) return json(state.walletLegacyStatus, { code: state.walletLegacyCode || 500_000, msg: "钱包查询失败" })
          if (state.walletLegacyCode) return json(200, { code: state.walletLegacyCode, msg: "用户未登录，请重新登录" })
          return json(404, { code: 400_001, msg: "no route" })
        }

        if (path === "/agent-assetmgr/api/v1/ledgers_std") {
          // the campaign ledger and the income (points) ledger share this
          // pathname; only the query separates them, so the route must branch
          // on searchParams (never on pathname alone)
          const campaign = url.searchParams.get("wallet_scope") === "campaign"
          const income = url.searchParams.get("flow_direction") === "income"
          if (income && !campaign) {
            const readIndex = state.incomeLedgerCalls++
            if (state.incomeStatus) return json(state.incomeStatus, { code: 500_000, msg: "内部错误" })
            const seq = state.incomeSequence
            // an empty sequence reads as "no income rows". Falling back to the
            // campaign rows would hide a forgotten `incomeSequence`: the credit
            // check excludes campaign rows, so a missing sequence would look
            // exactly like "nothing landed" and a staged bug would pass. No
            // existing caller reads this endpoint, so nothing pre-existing
            // depends on the fallback.
            const entries = seq.length ? seq[Math.min(readIndex, seq.length - 1)] : []
            return json(200, { code: 0, msg: "ok", data: { entries } })
          }
          // campaign, or neither filter: keep the original behaviour (never a
          // 404 — the plugin may omit the scope on some reads)
          state.campaignLedgerCalls++
          state.ledgerCalls++
          if (state.ledgerStatus) return json(state.ledgerStatus, { code: 500_000, msg: "内部错误" })
          return json(200, { code: 0, msg: "ok", data: { entries: state.campaignEntries } })
        }

        if (path === "/agent-assetmgr/api/v1/points/expiring") {
          return json(200, { code: 0, msg: "ok", data: { expiring_points: 200, total_points: 12700 } })
        }

        if (path === "/agentpay/v1/assistant/subscribe-info") {
          state.subscribeCalls++
          // the 国际版 does not mount a subscription route (the 国内版 path 404s
          // on its host too, measured 2026-12-12); the plugin must not call it
          if (intl) return json(404, { code: 400_001, msg: "no route" })
          return json(200, { code: 0, msg: "ok", data: { subscribeInfo: { productName: "Coding Plan", status: "active" } } })
        }

        if (path === "/autoclaw-proxy/proxy/autoclaw-task-complete") {
          state.taskCalls.push(body)
          const completeMode = state.taskCompleteMode || state.taskListMode
          if (completeMode === "retired")
            return new Response("404 page not found", { status: 404, headers: { "content-type": "text/plain" } })
          const id = body.task_id
          const ids = intl ? INTL_TASK_IDS : CN_TASK_IDS
          if (!ids.includes(id)) return json(200, { code: 400_001, msg: "参数错误" })
          const signinReward = intl ? INTL_SIGNIN_REWARD : CN_SIGNIN_REWARD
          // the 国际版's two extra tasks are informational: completed, unpaid
          if (id === "invite_friends" || id === "upgrade_pc_app")
            return json(200, { code: 0, msg: "ok", data: { already_completed: true, reward_points: 0, success: false, task_id: id } })
          // each task has its own idempotent state and its own failure switch;
          // the plugin only presses daily_signin (the inspiration center is
          // retired: answered already_completed, never paid)
          const inspiration = id === "daily_inspiration_center"
          const error = inspiration ? state.inspirationError : state.signinError
          if (error) return json(200, { code: error, msg: inspiration ? "灵感中心任务暂不可用" : "签到任务暂不可用" })
          if (inspiration) {
            // the zombie task: completed, yet its reward never lands
            return json(200, { code: 0, msg: "ok", data: { already_completed: true, reward_points: 0, success: false, task_id: id } })
          }
          if (state.signinDone)
            return json(200, { code: 0, msg: "ok", data: { already_completed: true, reward_points: 0, success: false, task_id: id } })
          state.signinDone = true
          return json(200, { code: 0, msg: "ok", data: { already_completed: false, reward_points: signinReward, success: true, task_id: id } })
        }

        if (path === "/autoclaw-proxy/proxy/autoclaw-task-list") {
          state.taskListCalls++
          if (state.taskListMode === "retired")
            return new Response("404 page not found", { status: 404, headers: { "content-type": "text/plain" } })
          if (state.taskListMode === "error") return json(500, { code: 500_000, msg: "内部错误" })
          if (state.taskListMode === "quota") return json(403, { code: 810_000, message: "GLM-5.3 免费额度已用完，请升级会员" })
          if (state.taskListMode === "banned") return json(403, { code: 410_004, message: "The account has been banned" })
          // the 国际版 answers the task list as a bare array (measured
          // 2026-12-12); the 国内版 keeps the `{code, data}` envelope
          if (intl) {
            if (state.taskListMode === "empty") return json(200, [])
            return json(200, [
              { task_id: "daily_signin", status: state.signinDone ? "completed" : "active", reward_points: INTL_SIGNIN_REWARD },
              { task_id: "daily_inspiration_center", status: "completed", reward_points: 200, display: false, client_triggered: true },
              { task_id: "invite_friends", status: "active", reward_points: 1000 },
              { task_id: "upgrade_pc_app", status: "active", reward_points: 500 },
            ])
          }
          if (state.taskListMode === "empty") return json(200, { code: 0, msg: "ok", data: [] })
          return json(200, {
            code: 0,
            msg: "ok",
            data: [
              { task_id: "daily_signin", status: state.signinDone ? "completed" : "active", reward_points: 200 },
              // the retired task: always completed, its 200 never paid
              { task_id: "daily_inspiration_center", status: "completed", reward_points: 200, client_triggered: true },
            ],
          })
        }

        // ── newbie tasks (identity-tasks) ───────────────────────────────
        // The vendor's onboarding reward surface; read by GET, claimed by
        // POST with the six client fields, confirmed by a list read-back.
        if (path === "/agent-assetmgr/api/v1/identity-tasks") {
          state.identityCalls++
          if (
            url.searchParams.get("biz_app_id") !== "autoclaw" ||
            url.searchParams.get("client_version") !== NEWBIE_CLIENT_VERSION ||
            url.searchParams.get("os") !== "win"
          )
            return json(400, { code: 400_001, msg: "参数错误" })
          if (state.identityStatus) return json(state.identityStatus, { code: 500_000, msg: "内部错误" })
          if (state.identityCode) return json(200, { code: state.identityCode, msg: "查询失败" })
          const done = (t) => ["completed", "claimed", "done"].includes(String(t?.status ?? "").trim().toLowerCase())
          return json(200, {
            code: 0,
            msg: "ok",
            data: {
              all_tasks_completed: state.newbieTasks.length > 0 && state.newbieTasks.every(done),
              tasks: state.newbieTasks,
            },
          })
        }

        if (path === "/agent-assetmgr/api/v1/identity-tasks/complete") {
          state.identityCompleteCalls++
          state.lastIdentityCompleteBody = body
          const required = ["biz_app_id", "client_version", "os", "source_id", "device_id", "task_category"]
          if (required.some((key) => typeof body?.[key] !== "string" || body[key].trim() === ""))
            return json(200, { code: 400_001, msg: "参数错误" })
          if (
            body.biz_app_id !== "autoclaw" ||
            body.client_version !== NEWBIE_CLIENT_VERSION ||
            body.os !== "win" ||
            body.source_id !== "autoclaw"
          )
            return json(200, { code: 400_001, msg: "参数错误" })
          if (state.newbieCompleteCode)
            return json(200, { code: state.newbieCompleteCode, msg: state.newbieCompleteMsg || "领取失败" })
          const categoryOf = (t) => String(t?.task_category ?? t?.category ?? t?.id ?? "").trim()
          const task = state.newbieTasks.find((t) => categoryOf(t) === body.task_category)
          if (!task) return json(200, { code: 400_001, msg: "参数错误" })
          if (!state.newbieCompleteNoFlip) task.status = "completed"
          return json(200, { code: 0, msg: "ok", data: { already_completed: false } })
        }

        // ── the desktop client's 「签到卡」 (2.5.x) ─────────────────────
        // The client's own protocol: signed, Bearer, an `X-Request-ID`, and
        // none of magpie's harness headers (the plugin must look like the
        // desktop app on these paths).
        if (path === CARD_PATH) {
          const readIndex = state.cardCalls++
          state.lastCardHeaders = Object.fromEntries(req.headers)
          if (!cardRequestOk(req.headers)) return json(400, { code: 400_001, msg: "请求头不符合客户端" })
          if (state.cardReadStatus) return json(state.cardReadStatus, { code: state.cardReadBodyCode || 500_000, msg: "内部错误" })
          if (state.cardReadCode) return json(200, { code: state.cardReadCode, msg: "读卡失败" })
          if (state.cardMode === "error") return json(500, { code: 500_000, msg: "内部错误" })
          const visible = state.cardMode === "hidden" ? false : state.cardVisible
          // a staged read sequence (status string or `{status, bizDate}`) wins
          // over cardStatus; the last entry repeats once it is exhausted
          const seq = state.cardReadSequence
          const seqItem = seq.length ? seq[Math.min(readIndex, seq.length - 1)] : null
          const seqStatus = typeof seqItem === "string" ? seqItem : seqItem && typeof seqItem === "object" ? seqItem.status : undefined
          const seqBizDate = seqItem && typeof seqItem === "object" ? seqItem.bizDate : undefined
          const status = seqStatus ?? (state.cardMode === "processing" ? "processing" : state.cardStatus)
          const bizDate = seqBizDate ?? (state.cardBizDate || beijingDay())
          const claimed = status === "claimed" ? (state.cardClaimedAmountValue ?? state.cardDailyAmount) : 0
          // a claimed / processing card has nothing left to take
          const claimable = visible && status === "unclaimed" ? state.cardClaimable : 0
          const omitVisible = state.cardOmitVisible || (seqItem && typeof seqItem === "object" && seqItem.omitVisible === true)
          return json(200, {
            code: 0,
            msg: "ok",
            data: {
              biz_date: bizDate,
              ...(omitVisible ? {} : { card_visible: visible }),
              claim_status: status,
              total_claimable_amount: claimable,
              claimed_amount: claimed,
              daily: { amount: state.cardDailyAmount, title: "签到卡", validity_seconds: 86_400, streak: state.cardStreak },
              events: [],
              claimed_items: claimed ? [{ amount: claimed, status: "success", replayed: false }] : [],
              vip_benefit: { text_type: "upgrade" },
              cta: {},
            },
          })
        }

        if (path === CLAIM_PATH) {
          state.claimCalls++
          const requestId = body?.client_request_id
          state.claimRequestIds.push(requestId)
          // a transport-level drop: the counter still advanced, but the plugin
          // gets an unparseable body (never a business verdict)
          if (state.cardClaimDrop) return new Response("", { status: 200, headers: { "content-type": "application/json" } })
          if (!cardRequestOk(req.headers)) return json(400, { code: 400_001, msg: "请求头不符合客户端" })
          if (typeof requestId !== "string" || !UUID_SHAPE.test(requestId))
            return json(400, { code: 400_001, msg: "client_request_id 缺失或格式错误" })
          if (state.cardClaimStatus) return json(state.cardClaimStatus, { code: 500_000, msg: "内部错误" })
          if (state.cardClaimCode) return json(200, { code: state.cardClaimCode, msg: "领取失败" })
          if (state.cardMode === "notEligible") return json(200, { code: 650_301, msg: "账号暂无领取资格" })
          if (state.cardMode === "alreadyClaimed") return json(200, { code: 650_304, msg: "今日已领取" })
          if (state.cardMode === "processing") return json(200, { code: 650_302, msg: "领取处理中" })
          if (!state.cardVisible) return json(200, { code: 650_303, msg: "身份不可用" })
          if (state.cardStatus === "claimed") return json(200, { code: 650_304, msg: "今日已领取" })
          if (!(state.cardClaimable > 0)) return json(200, { code: 650_301, msg: "账号暂无领取资格" })
          const result = state.cardClaimResult || "success"
          // a malformed claim body (no `result`): the plugin must reconcile by
          // reading the card back
          if (result === "invalid")
            return json(200, { code: 0, msg: "ok", data: { biz_date: state.cardBizDate || beijingDay(), retryable: false } })
          const items = state.cardClaimItems ?? [
            { amount: state.cardDailyAmount, status: "success", replayed: false, reward_source: "checkin_card", title: "签到卡" },
          ]
          const claimedAmount = state.cardClaimItems
            ? items.reduce((sum, item) => sum + (typeof item?.amount === "number" ? item.amount : 0), 0)
            : state.cardDailyAmount
          // a full success takes the card: the next read reports it as claimed
          if (result === "success") {
            state.cardStatus = "claimed"
            state.cardClaimable = 0
          }
          return json(200, {
            code: 0,
            msg: "ok",
            data: {
              result,
              biz_date: state.cardBizDate || beijingDay(),
              claimed_amount: claimedAmount,
              retryable: false,
              items,
              popup_reward_groups: [],
            },
          })
        }

        // ── the 国际版's web OAuth ────────────────────────────────────────
        // Signed like every account-domain call (the plugin has no token
        // before step ④). The captcha receipt is required by step ② only.
        if (path === "/userapi/overseasv1/oauth-captcha-config") {
          state.oauthCalls.push({ path, body })
          return json(200, { code: 0, msg: "ok", data: state.captchaConfig })
        }

        const oauthMatch = path.match(/^\/userapi\/overseasv1\/(zai|google)-oauth-(url|login)$/)
        if (oauthMatch) {
          const vendor = oauthMatch[1]
          const kind = oauthMatch[2]
          state.oauthCalls.push({ path, body })
          if (kind === "url") {
            const captcha = String(body.ali_captcha_verify_param ?? "").trim()
            // the vendor validates the captcha well before the callback URI,
            // so a missing receipt is 631002 regardless of everything else
            if (!captcha) return json(200, { code: 631_002, msg: "当前版本已停止服务，请前往官网下载最新版" })
            if (state.oauthUrlCode) return json(200, { code: state.oauthUrlCode, msg: "审核失败" })
            let navigate
            try {
              navigate = new URL(String(body.navigate_uri ?? ""))
            } catch {
              return json(200, { code: 400_001, msg: "参数错误" })
            }
            if (navigate.protocol !== "http:" || navigate.hostname !== "localhost")
              return json(200, { code: 400_001, msg: "参数错误" })
            if (!state.oauthPorts.includes(Number(navigate.port))) return json(200, { code: 400_001, msg: "参数错误" })
            if (navigate.pathname !== `/auth/callback-${vendor}`) return json(200, { code: 400_001, msg: "参数错误" })
            const url = state.oauthUrl || `https://auth.example.test/oauth?state=${encodeURIComponent(state.oauthState)}`
            return json(200, { code: 0, msg: "ok", data: { oauth_url: url } })
          }
          if (String(body.state ?? "") !== state.oauthState) return json(200, { code: 631_001, msg: "User login error" })
          if (body.code !== state.oauthCode) return json(200, { code: 631_001, msg: "User login error" })
          return json(200, {
            code: 0,
            msg: "ok",
            data: {
              access_token: state.oauthAccess,
              refresh_token: state.oauthRefresh,
              user_id: state.oauthUserId,
              // the real 国际版 answers its server default `"None"`; a case can
              // stage a real name to prove the profile read is skipped
              user_name: state.oauthUserName || (intl ? "None" : "Intl User"),
              first_login: false,
            },
          })
        }

        // the 国际版's account profile: the display-name fallback after the
        // login's `user_name: "None"`. Only the 国际版 mounts it.
        if (intl && path === "/userapi/v1/user-profile") {
          state.profileCalls++
          state.lastProfileHeaders = Object.fromEntries(req.headers)
          state.lastProfileBody = body
          if (state.lastAuthHeader !== `Bearer ${state.oauthAccess}`)
            return json(401, { code: 410_000, msg: "登录态已失效" })
          if (body.source_id !== "autoclaw" || !body.device_id) return json(200, { code: 400_001, msg: "参数错误" })
          if (state.profileStatus) return json(state.profileStatus, { code: 500_000, msg: "内部错误" })
          return json(200, {
            code: 0,
            msg: "ok",
            data: { user_id: state.oauthUserId, user_name: "None", email: state.profileEmail },
          })
        }

        return json(404, { code: 400_001, msg: "no route" })
      }

      // ── LLM proxy ─────────────────────────────────────────────────────
      if (path === "/autoclaw-proxy/proxy/autoclaw-model-config") {
        if (!signed) return json(401, { code: 400_002, msg: "签名校验失败" })
        state.catalogCalls++
        return json(200, { models: intl ? INTL_CATALOG : CN_CATALOG })
      }

      if (path === "/autoclaw-proxy/proxy/autoclaw/chat/completions") {
        state.lastProxyHeaders = Object.fromEntries(req.headers)
        const auth = req.headers.get("x-authorization") ?? ""
        if (auth !== `Bearer ${state.access}`) return json(401, { message: "unauthorized" })
        if (state.proxyStatus) return json(state.proxyStatus, { message: "unauthorized" })
        // an empty 406 on demand: the content-policy refusal shape
        if (state.proxy406Empty) return new Response("", { status: 406 })
        // a 403 that is the account's own state (spent quota / ban)
        if (state.chatRefusal === "quota")
          return json(403, { code: 810_000, message: "GLM-5.3 免费额度已用完，请升级会员后继续使用" })
        if (state.chatRefusal === "banned") return json(403, { code: 410_004, message: "The account has been banned" })
        // the proxy pre-refuses a small max_tokens (406, empty body)
        const body = await req.json().catch(() => ({}))
        if (typeof body.max_tokens === "number" && body.max_tokens > 0 && body.max_tokens < 10_000)
          return new Response("", { status: 406 })
        state.chatCalls.push(body)
        const model = body.stream ? body.model : body.model
        const reply = body.stream
          ? new Response(
              [
                `data: ${JSON.stringify({ id: "c1", model: "zai_auto", choices: [{ index: 0, delta: { role: "assistant", content: "你" } }] })}\n\n`,
                `data: ${JSON.stringify({ id: "c1", model: "zai_auto", choices: [{ index: 0, delta: { content: "好" } }] })}\n\n`,
                `data: ${JSON.stringify({ id: "c1", model: "zai_auto", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`,
                "data: [DONE]\n\n",
              ].join(""),
              { headers: { "content-type": "text/event-stream" } },
            )
          : json(200, { id: "c1", model: "zai_auto", choices: [{ index: 0, message: { role: "assistant", content: `你好（${model}）` }, finish_reason: "stop" }] })
        return reply
      }

      return json(404, { message: "no route" })
    }
  }

  // two servers, one per deployment: each keeps its own state and port, and a
  // test points each region's env at its own base
  const listen = (state, kind) => {
    const server = Bun.serve({ port: 0, fetch: (req) => handle(req, state, kind) })
    const base = `http://127.0.0.1:${server.port}`
    return { server, base, proxyBase: `${base}/autoclaw-proxy/proxy/autoclaw` }
  }
  const cn = listen(state, "cn")
  const intl = listen(intlState, "intl")

  return {
    server: cn.server,
    state,
    base: cn.base,
    proxyBase: cn.proxyBase,
    intlServer: intl.server,
    intlState,
    intlBase: intl.base,
    intlProxyBase: intl.proxyBase,
    jwt,
  }
}
