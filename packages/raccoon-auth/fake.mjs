// the fake 小浣熊 upstream: every route the plugin asks, on a local port.
// The refresh token rotates strictly (a spent one is refused), the chat
// frames carry the vendor's own model name, and today's point grant only
// shows in the bills once setting_info was asked.

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

// one queued fake reply: { status, body (object|string), headers, sseFrames }
function replyOf(item) {
  if (!item) return null
  const h = { ...(item.headers ?? {}) }
  if (Array.isArray(item.sseFrames)) {
    h["content-type"] = h["content-type"] || "text/event-stream"
    return new Response(sse(item.sseFrames), { status: item.status ?? 200, headers: h })
  }
  if (typeof item.body === "string") {
    h["content-type"] = h["content-type"] || "text/plain"
    return new Response(item.body, { status: item.status ?? 200, headers: h })
  }
  if (Object.keys(h).some((k) => k.toLowerCase() === "content-type")) {
    return new Response(JSON.stringify(item.body ?? {}), { status: item.status ?? 200, headers: h })
  }
  return json(item.status ?? 200, item.body ?? {})
}

const sse = (frames) => frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join("") + "data: [DONE]\n\n"

const beijingNow = () => new Date(Date.now() + 8 * 3600e3).toISOString()

export function fakeRaccoon() {
  const state = {
    access: "access-1",
    refresh: "refresh-1",
    refreshCalls: 0,
    chatCalls: [],
    chatHeaders: [],
    settingCalls: 0,
    settingHeaders: [],
    // when set (200108 / 200109), every chat answers the vendor's risk-control
    // 429 instead of a completion
    riskCode: 0,
    riskBody: "检测到异常调用或非官方客户端访问，账号已临时限制使用",
    // every request that reached the server, whatever route it took
    requestCount: 0,
    // the session's device state: unbound until devices_current_bind is called
    // how long a chat request is held open, and how many were ever in
    // flight at once (the concurrency gate is measured through these)
    chatDelayMs: 0,
    chatInFlight: 0,
    maxChatInFlight: 0,
    deviceBindState: "unbound",
    bindCalls: 0,
    bindBodies: [],
    bindStatus: 200,
    bindRisk: 0,
    grantAfterSetting: true,
    grantedToday: false,
    // setting_info's daily_point_claim as the vendor answers it since
    // 2026-12-09 (null: the account's credits are not claimed by hand, the
    // older shape, where setting_info itself hands out the day's grant)
    claim: null,
    // every daily-claim request the plugin sent: it must send none, the
    // captcha's answer is a person's to give in Raccoon's own page
    claimCalls: [],
    webCode: "web-code-1",
    spentCodes: new Set(),
    // when >= 400, user_info fails (the sign-in's profile read is best-effort)
    user_infoStatus: 200,
    // the IAM RaccoonWork product agreement: GET access answers whether this
    // account accepted it; POST confirm records the consent. Both recorded so
    // a test can see the check happened (and that the confirm stayed bodyless)
    workAccess: { status: 200, body: { code: "OK", data: { allowed: true } } },
    workAccessCalls: 0,
    workAccessHeaders: [],
    workConfirm: { status: 200, body: { code: "OK" } },
    workConfirmCalls: 0,
    workConfirmHeaders: [],
    workConfirmBodies: [],
    // POST /api/web/auth/v1/iam/confirm (body is `{}`, success code is numeric 0)
    iamConfirm: { status: 200, body: { code: 0 } },
    iamConfirmCalls: 0,
    iamConfirmHeaders: [],
    iamConfirmBodies: [],
    // FIFO overrides: chatQueue items are consumed one per chat call;
    // jsonFailures maps a pathname to an array of queued replies consumed
    // before the normal route handler
    chatQueue: [],
    jsonFailures: {},
    grantMethods: [],
    // every route the plugin asked, in order ({ path, method }): lets a test
    // assert that the agreement check went out before the call that follows it
    requestLog: [],
    grantedFirstLogin: new Set(),
    grantCalls: 0,
    models: [
      { name: "sn-test-1", display_name: "Test One", description: "TestOne", params: { context_window: 1000, max_tokens: 100 }, tags: [] },
      { name: "sn-test-1", display_name: "Duplicate skipped", tags: [] },
      { name: "sn-test-2", description: "A codename standing in as the display name", params: { context_window: 2000, max_tokens: 200 }, tags: ["vision"] },
    ],
    reset() {
      state.access = "access-1"
      state.refresh = "refresh-1"
      state.refreshCalls = 0
      state.chatCalls = []
      state.chatHeaders = []
      state.settingCalls = 0
      state.settingHeaders = []
      state.riskCode = 0
      state.requestCount = 0
      state.chatDelayMs = 0
      state.chatInFlight = 0
      state.maxChatInFlight = 0
      state.deviceBindState = "unbound"
      state.bindCalls = 0
      state.bindBodies = []
      state.bindStatus = 200
      state.bindRisk = 0
      state.riskBody = "检测到异常调用或非官方客户端访问，账号已临时限制使用"
      state.grantAfterSetting = true
      state.grantedToday = false
      state.claim = null
      state.claimCalls = []
      state.webCode = "web-code-1"
      state.spentCodes = new Set()
      state.user_infoStatus = 200
      state.workAccess = { status: 200, body: { code: "OK", data: { allowed: true } } }
      state.workAccessCalls = 0
      state.workAccessHeaders = []
      state.workConfirm = { status: 200, body: { code: "OK" } }
      state.workConfirmCalls = 0
      state.workConfirmHeaders = []
      state.workConfirmBodies = []
      state.iamConfirm = { status: 200, body: { code: 0 } }
      state.iamConfirmCalls = 0
      state.iamConfirmHeaders = []
      state.iamConfirmBodies = []
      state.chatQueue = []
      state.jsonFailures = {}
      state.grantMethods = []
      state.requestLog = []
      state.grantedFirstLogin = new Set()
      state.grantCalls = 0
    },
  }
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      state.requestCount++
      const url = new URL(req.url)
      state.requestLog.push({ path: url.pathname, method: req.method })
      const auth = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "")

      if (url.pathname === "/api/web/auth/v1/refresh") {
        state.refreshCalls++
        const body = await req.json().catch(() => ({}))
        if (body.refresh_token !== state.refresh) return json(401, { code: 401, message: "refresh token refused" })
        state.access = `access-${state.refreshCalls + 1}`
        state.refresh = `refresh-${state.refreshCalls + 1}`
        return json(200, { code: 0, data: { access_token: state.access, refresh_token: state.refresh } })
      }

      // the web sign-in's code exchange (login_with_authorization_code): a
      // one-time code → a token pair; a spent code answers the real vendor's
      // 200035 instead of failing the request
      if (url.pathname === "/api/web/auth/v1/login_with_authorization_code") {
        const body = await req.json().catch(() => ({}))
        const code = String(body?.authorization_code ?? "").trim()
        if (!code || code !== state.webCode || state.spentCodes.has(code))
          return json(200, { code: 200035, message: "authorization code expired" })
        state.spentCodes.add(code)
        state.access = "web-access-1"
        state.refresh = "web-refresh-1"
        return json(200, {
          code: 0,
          data: {
            access_token: state.access,
            refresh_token: state.refresh,
            office_identity: "office-id-1",
            office_org_name: "测试组织",
            office_org_role: "member",
          },
        })
      }

      if (auth !== state.access) return json(401, { code: 401, message: "token refused" })

      // account-level risk control hits every authenticated endpoint, not
      // just chat: the whole account is flagged
      if (state.riskCode)
        return json(429, { error: { code: state.riskCode, message: state.riskBody, type: "rate_limit_error" } })

      // the IAM RaccoonWork product agreement: GET access, then POST confirm
      // (the confirm carries no body; recorded verbatim to prove it)
      if (url.pathname === "/api/iam/v1/products/work/access") {
        state.workAccessCalls++
        state.workAccessHeaders.push(Object.fromEntries(req.headers))
        return json(state.workAccess.status, state.workAccess.body)
      }
      if (url.pathname === "/api/iam/v1/products/work/agreements/confirm") {
        state.workConfirmCalls++
        state.workConfirmHeaders.push(Object.fromEntries(req.headers))
        const raw = await req.text().catch(() => "")
        state.workConfirmBodies.push(raw)
        return json(state.workConfirm.status, state.workConfirm.body)
      }

      if (url.pathname === "/api/web/auth/v1/iam/confirm") {
        state.iamConfirmCalls++
        state.iamConfirmHeaders.push(Object.fromEntries(req.headers))
        state.iamConfirmBodies.push(await req.text().catch(() => ""))
        return replyOf(state.iamConfirm)
      }


      if (state.jsonFailures[url.pathname]?.length) {
        // still bump route counters for instrumented endpoints so a failed/200901
        // attempt on bind/user_info/setting_info is visible in those counters
        if (url.pathname === "/api/web/auth/v1/devices_current_bind") state.bindCalls++
        return replyOf(state.jsonFailures[url.pathname].shift())
      }

      if (url.pathname === "/api/web/llm/v2/chat/completions") {
        state.chatInFlight++
        state.maxChatInFlight = Math.max(state.maxChatInFlight, state.chatInFlight)
        if (state.chatDelayMs) await new Promise((r) => setTimeout(r, state.chatDelayMs))
        state.chatInFlight--
        const body = await req.json().catch(() => ({}))
        state.chatCalls.push({ auth, body })
        state.chatHeaders.push(Object.fromEntries(req.headers))
        if (state.chatQueue.length) return replyOf(state.chatQueue.shift())
        if (body.stream === false)
          return json(200, { id: "c1", model: "internal-1", choices: [{ index: 0, message: { role: "assistant", content: "你好" }, finish_reason: "stop" }] })
        return new Response(
          sse([
            { id: "c1", model: "internal-1", choices: [{ index: 0, delta: { content: "你" } }] },
            { id: "c1", model: "internal-1", choices: [{ index: 0, delta: { content: "好" } }] },
            { id: "c1", model: "internal-1", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
          ]),
          { headers: { "content-type": "text/event-stream" } },
        )
      }

      if (url.pathname === "/api/web/llm/v2/model_catalog")
        return json(200, { code: 0, data: { categories: [{ type: "chat", models: state.models }] } })

      if (url.pathname === "/api/web/office/v3/setting_info") {
        state.settingCalls++
        state.settingHeaders.push(Object.fromEntries(req.headers))
        if (state.grantAfterSetting) state.grantedToday = true
        // daily_point_claim rides along only for accounts whose credits are
        // claimed by hand
        return json(200, {
          code: 0,
          data: { point_grant_popups: null, point_grant_toast: null, ...(state.claim ? { daily_point_claim: state.claim } : {}) },
        })
      }

      // the hand claim (prepare, then daily-claim with the captcha's answer):
      // recorded, and refused, so a test can prove the plugin never asks
      if (url.pathname === "/api/web/points/v2/daily-claim/prepare" || url.pathname === "/api/web/points/v2/daily-claim") {
        state.claimCalls.push(url.pathname)
        return json(400, { code: 100000, message: "request_body_error" })
      }

      // the one-time first-login grants: one per endpoint per account
      // (desktop and mobile are two separate grants), refused forever after
      if (url.pathname === "/api/web/desktop/v1/login/points/grant" || url.pathname === "/api/web/mobile/v1/login/points/grant") {
        state.grantCalls++
        state.grantMethods.push(req.method)
        if (state.grantedFirstLogin.has(url.pathname)) return json(200, { code: 0, data: { granted: false } })
        state.grantedFirstLogin.add(url.pathname)
        return json(200, { code: 0, data: { granted: true, popup: { source: "login", points: 3000, expire_at: "2027-01-01" } } })
      }

      if (url.pathname === "/api/web/points/v1/bills") {
        // the vendor's grant bill carries its own biz_type (daily_grant)
        const items = state.grantedToday
          ? [{ points: 6000, created_at: beijingNow(), event_name: state.claim ? "每日积分发放" : "每日登录", biz_type: "daily_grant" }]
          : []
        return json(200, { code: 0, data: { items } })
      }

      if (url.pathname === "/api/web/points/v1/balance")
        return json(200, {
          code: 0,
          data: { available_points: 6300, daily_points: 6000, monthly_points: 0, reward_points: 300, topup_points: 0 },
        })

      if (url.pathname === "/api/web/auth/v1/entitlement_info")
        return json(200, { code: 0, data: { office: { pro_enable: true, active_plan: { type: "pro" }, pro_expired_time: "2027-01-01" } } })

      if (url.pathname === "/api/web/auth/v1/user_info") {
        if (state.user_infoStatus >= 400) return json(state.user_infoStatus, { code: 500, message: "user_info refused" })
        return json(200, {
          code: 0,
          data: {
            name: "chenan",
            id: "8373133",
            trusted_device: {
              device_bind_state: state.deviceBindState,
              bound: state.deviceBindState === "bound",
              trusted: state.deviceBindState === "bound",
              needs_bind: state.deviceBindState === "unbound",
              needs_relogin: state.deviceBindState === "suspicious",
              device_id: state.deviceBindState === "bound" ? "dev-record-1" : "",
            },
          },
        })
      }

      if (url.pathname === "/api/web/auth/v1/devices_current_bind") {
        state.bindCalls++
        if (state.bindRisk) return json(429, { error: { code: state.bindRisk, message: state.riskBody, type: "rate_limit_error" } })
        state.bindBodies.push(await req.json().catch(() => ({})))
        if (state.bindStatus >= 400) return json(state.bindStatus, { code: 400, message: "bind refused" })
        state.deviceBindState = "bound"
        return json(200, { code: 0, data: { device_id: "dev-record-1" } })
      }

      return json(404, { code: 404, message: "no such route" })
    },
  })
  return { server, state, url: `http://127.0.0.1:${server.port}` }
}
