import { describe, test, expect, beforeAll, afterAll, beforeEach } from "bun:test"
import { Database } from "bun:sqlite"
import { rmSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { LoomyAuthPlugin, _internal } from "./index.mjs"
import { fakeLoomy } from "./fake.mjs"

// every test runs against the fake upstream in fake.mjs: no network, no real
// token ever leaves this process

let fake
let plugin
let saved = {}
let tmpDir
const client = { auth: { set: async ({ body }) => (saved = body) } }
const getAuth = async () => saved

beforeAll(async () => {
  fake = fakeLoomy()
  tmpDir = mkdtempSync(join(tmpdir(), "loomy-auth-test-"))
  const dbPath = join(tmpDir, "agent2api.db")
  const db = new Database(dbPath)
  db.run("CREATE TABLE accounts (id TEXT PRIMARY KEY, provider TEXT, enabled INTEGER, data TEXT)")
  db.run("INSERT INTO accounts VALUES (?, ?, 1, ?)", [
    "loomy-1",
    "loomy",
    JSON.stringify({ id: "loomy-1", provider: "loomy", accessToken: "sess-1", name: "138****8000", userId: "u9" }),
  ])
  db.close()
  process.env.LOOMY_POINTS_BASE_URL = fake.gatewayUrl
  process.env.LOOMY_WORKSPACE_BASE_URL = fake.workspaceUrl
  process.env.LOOMY_XFYUN_BASE_URL = fake.accountUrl
  process.env.AGENT2API_DB = dbPath
})

afterAll(() => {
  fake.account.stop(true)
  fake.gateway.stop(true)
  fake.workspace.stop(true)
  rmSync(tmpDir, { recursive: true, force: true })
})

beforeEach(async () => {
  fake.state.reset()
  _internal.resetCatalogForTests()
  saved = { type: "oauth", access: fake.state.session, expires: 0, accountId: "138****8000", userId: "u9", name: "138****8000", source: "agent2api" }
  plugin = await LoomyAuthPlugin({ client })
})

describe("sign-in methods", () => {
  test("imports the agent2api account, read-only", async () => {
    const method = plugin.auth.methods.find((m) => m.label.includes("agent2api"))
    expect(method).toBeTruthy()
    const flow = method.authorize()
    const result = await flow.callback()
    expect(result.type).toBe("success")
    expect(result.access).toBe("sess-1")
    expect(result.source).toBe("agent2api")
  })

  test("SMS: sends the code, then trades it for a session with no client-side clock", async () => {
    const method = plugin.auth.methods.find((m) => m.label.includes("SMS"))
    const flow = await method.authorize({ phone: "138 0013 8000" }) // spaces tolerated
    expect(flow.method).toBe("code")
    expect(flow.instructions).toContain("已发送")
    expect(fake.state.smsSent).toBeTruthy()
    // wrong code fails with a reason
    expect((await flow.callback("000000")).type).toBe("failed")
    const result = await flow.callback("123456")
    expect(result.type).toBe("success")
    expect(result.access).toBe("sess-1")
    // no refresh token and no known session lifetime: expiry stays 0 so
    // magpie never lapses the account on its own clock — a live session
    // keeps working until the upstream says otherwise (catpaw's pattern;
    // the 14-day guess lapsed a 34-day-old live session on 2026-11-17)
    expect(result.expires).toBe(0)
    expect(result.refresh).toBe("")
    expect(result.accountId).toBe("138****8000")
  })

  test("paste: a session outlives any client-side clock the same way", async () => {
    const method = plugin.auth.methods.find((m) => m.label.includes("Paste"))
    const result = await method.authorize({ session: "pasted" })
    expect(result.type).toBe("success")
    expect(result.access).toBe("pasted")
    expect(result.expires).toBe(0)
  })

  test("SMS: an invalid phone is refused before anything is sent", async () => {
    const method = plugin.auth.methods.find((m) => m.label.includes("SMS"))
    const bad = await method.authorize({ phone: "12345" })
    expect(bad.type).toBe("failed")
    expect(fake.state.smsSent).toBeNull()
  })

  test("manual paste works", async () => {
    const method = plugin.auth.methods.find((m) => m.label.includes("Paste"))
    const result = await method.authorize({ session: "pasted" })
    expect(result.type).toBe("success")
    expect(result.access).toBe("pasted")
  })

  test("an account clock-lapsed beyond any guess still reports usage fine (the 2026-11-17 lapse)", async () => {
    // a session from 34 days before its "14-day" expires: the upstream still
    // answers 000000, so usage must not say expired — the mark magpie put on
    // the account from the stale expires field has to come back off
    saved = { type: "oauth", access: fake.state.session, expires: Date.now() - 20 * 86400e3, accountId: "138****8000", name: "138****8000", source: "sms" }
    const u = await plugin.auth.usage(getAuth)
    expect(u.windows?.length).toBe(2)
    expect(u.signIn).toBeUndefined()
  })

  test("SMS: the msgid is found in every shape the vendor has used", async () => {
    const method = plugin.auth.methods.find((m) => m.label.includes("SMS"))
    const shapes = [
      (payload) => ({ ...payload, data: { ...payload.data, msgId: payload.data.msgid } }),
      (payload) => ({ ...payload, data: { data: { msgid: payload.data.msgid } } }),
      (payload) => ({ ...payload, data: { data: { msgId: payload.data.msgid } } }),
    ]
    for (const reshape of shapes) {
      fake.state.reset()
      const realFetch = globalThis.fetch
      globalThis.fetch = async (input, init) => {
        const res = await realFetch(input, init)
        if (!String(typeof input === "string" ? input : input?.url ?? input).includes("/login/phone/sendMsgCode")) return res
        const reshaped = reshape(await res.json())
        return new Response(JSON.stringify(reshaped), { status: 200, headers: { "content-type": "application/json" } })
      }
      try {
        const flow = await method.authorize({ phone: "13800138000" })
        expect(flow.type).not.toBe("failed")
        expect(await flow.callback("123456")).toMatchObject({ type: "success", access: "sess-1" })
      } finally {
        globalThis.fetch = realFetch
      }
    }
  })

  test("password: the public key is fetched, the password encrypted, the session kept and the password dropped", async () => {
    const method = plugin.auth.methods.find((m) => m.label.includes("Password"))
    expect(method).toBeTruthy()
    const result = await method.authorize({ loginId: fake.state.phone, password: fake.state.password })
    expect(result.type).toBe("success")
    expect(result.access).toBe("sess-pwd-1")
    expect(result.userId).toBe("pwd-user-1")
    expect(result.source).toBe("password")
    // the stored account must never carry the password
    expect(JSON.stringify(result)).not.toContain(fake.state.password)
    expect(fake.state.passwordLogins).toBe(1)
    expect(fake.state.passwordKeyIssued).toBe(1)
  })

  test("password: a refused login surfaces the vendor's own words", async () => {
    const method = plugin.auth.methods.find((m) => m.label.includes("Password"))
    // the fake cannot tell passwords apart (Bun 1.4 has no PKCS#1 v1.5
    // decryption), so the refusal is modelled by an account it does not know
    const result = await method.authorize({ loginId: "nobody", password: "whatever" })
    expect(result.type).toBe("failed")
    expect(result.error).toContain("no such account")
    expect(fake.state.passwordLogins).toBe(0)
  })

  test("password: an unparseable public key fails without sending the password", async () => {
    const method = plugin.auth.methods.find((m) => m.label.includes("Password"))
    const realFetch = globalThis.fetch
    globalThis.fetch = async (input, init) => {
      const res = await realFetch(input, init)
      if (!String(typeof input === "string" ? input : input?.url ?? input).includes("/login/account/getPuKey")) return res
      return new Response(JSON.stringify({ code: "000000", data: { pukey: "not-base64-der", rcode: "rc-1" } }), { status: 200, headers: { "content-type": "application/json" } })
    }
    try {
      const result = await method.authorize({ loginId: fake.state.phone, password: "whatever" })
      expect(result.type).toBe("failed")
      expect(result.error).toContain("公钥")
    } finally {
      globalThis.fetch = realFetch
    }
    expect(fake.state.passwordLogins).toBe(0)
  })
})

describe("chat", () => {
  test("a video model the live catalog identifies is refused on a fresh direct call", async () => {
    _internal.resetCatalogForTests()
    const loader = await plugin.auth.loader(getAuth)
    const res = await loader.fetch(`${fake.gatewayUrl}/api/v1/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "future-video-model", stream: false, messages: [] }),
    })
    expect(res.status).toBe(400)
    expect((await res.json()).error.code).toBe("video_generation_unsupported")
    expect(fake.state.chatCalls).toHaveLength(0)
    expect(fake.state.modelsReads).toBe(1)
  })

  test("forwards with the double auth headers and streams through", async () => {
    const loader = await plugin.auth.loader(getAuth)
    const res = await loader.fetch(`${fake.gatewayUrl}/api/v1/v1/chat/completions`.replace("/v1/v1/", "/api/v1/"), {
      method: "POST",
      body: JSON.stringify({ model: "spark-x", stream: true, messages: [{ role: "user", content: "hi" }] }),
    })
    expect(res.status).toBe(200)
    const text = await res.text()
    expect(text).toContain('"content":"你"')
    expect(text).toContain("data: [DONE]")
    expect(fake.state.chatCalls.length).toBe(1)
    expect(fake.state.chatCalls[0].body.model).toBe("spark-x")
  })

  test("conversation ids remain stable for magpie and fallback session headers", async () => {
    for (const name of ["x-magpie-session", "x-session-id", "x-opencode-session"]) {
      const first = _internal.modelHeaders("session", new Headers({ [name]: "conversation-1" }), { uid: "u9" })
      const next = _internal.modelHeaders("session", new Headers({ [name]: "conversation-1" }), { uid: "u9" })
      expect(next.ChatId).toBe(first.ChatId)
      expect(next["x-session-affinity"]).toBe(first["x-session-affinity"])
      expect(next.MsgId).not.toBe(first.MsgId)
      expect(next["X-Loomy-Device-ID"]).toBe(_internal.deviceId("u9"))
    }
  })

  test("reasoning effort folds to low/medium/high", async () => {
    const loader = await plugin.auth.loader(getAuth)
    await loader.fetch(`${fake.gatewayUrl}/api/v1/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "spark-x", stream: false, reasoning_effort: "minimal", messages: [] }),
    })
    await loader.fetch(`${fake.gatewayUrl}/api/v1/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "spark-x", stream: false, reasoning_effort: "max", messages: [] }),
    })
    await loader.fetch(`${fake.gatewayUrl}/api/v1/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "spark-x", stream: false, reasoning_effort: "none", messages: [] }),
    })
    expect(fake.state.chatCalls[0].body.reasoning_effort).toBe("low")
    expect(fake.state.chatCalls[1].body.reasoning_effort).toBe("high")
    expect(fake.state.chatCalls[2].body.reasoning_effort).toBeUndefined()
  })

  test("chat carries the 2.0 client identity and stable conversation tracking", async () => {
    const loader = await plugin.auth.loader(getAuth)
    for (let i = 0; i < 2; i++) {
      const res = await loader.fetch(`${fake.gatewayUrl}/api/v1/chat/completions`, {
        method: "POST",
        headers: { "x-magpie-session": "conversation-a" },
        body: JSON.stringify({ model: "spark-x", stream: false, messages: [] }),
      })
      expect(res.status).toBe(200)
    }
    const [first, next] = fake.state.chatCalls
    for (const call of [first, next]) {
      expect(call.headers["x-loomy-client"]).toBe("loomy-desktop/2.0.0")
      expect(call.headers["x-loomy-kernel"]).toBe("pi/1.4.0")
      expect(call.headers["x-loomy-device-id"]).toBe(_internal.deviceId("u9"))
      expect(call.headers["loomy-version"]).toBe("0.9.39")
      expect(call.headers["x-loomy-request-purpose"]).toBe("chat.message")
      expect(call.headers.invokeorigin).toBe("user")
      expect(call.headers.traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/)
      expect(call.headers["x-session-affinity"]).toMatch(/^ses_[0-9a-f]{24}$/)
    }
    expect(first.headers.chatid).toMatch(/^chat-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
    expect(next.headers.chatid).toBe(first.headers.chatid)
    expect(next.headers["x-session-affinity"]).toBe(first.headers["x-session-affinity"])
    expect(next.headers.msgid).toMatch(/^msg-[0-9a-f-]{36}$/)
    expect(next.headers.msgid).not.toBe(first.headers.msgid)
    expect(next.headers.turnid).toBe(next.headers.msgid)
    // a downstream auth header never replaces the account's session
    expect(first.headers.token).toBe("sess-1")
    expect(first.headers.authorization).toBe("Bearer sess-1")
  })

  test("images use the same identity with the image purpose, but no chat version", async () => {
    const loader = await plugin.auth.loader(getAuth)
    const res = await loader.fetch(`${fake.gatewayUrl}/api/v1/images/generations`, {
      method: "POST",
      headers: { "x-magpie-session": "image-conversation" },
      body: JSON.stringify({ model: "spark-image", prompt: "a cat" }),
    })
    expect(res.status).toBe(200)
    const headers = fake.state.imageCalls[0].headers
    expect(headers["x-loomy-client"]).toBe("loomy-desktop/2.0.0")
    expect(headers["x-loomy-kernel"]).toBe("pi/1.4.0")
    expect(headers["x-loomy-device-id"]).toBe(_internal.deviceId("u9"))
    expect(headers["x-loomy-request-purpose"]).toBe("image.generate")
    expect(headers["loomy-version"]).toBeUndefined()
    expect(headers.accept).toBe("application/json")
  })

  test("video generation is refused locally for chat and images", async () => {
    const loader = await plugin.auth.loader(getAuth)
    for (const path of ["chat/completions", "images/generations"]) {
      const res = await loader.fetch(`${fake.gatewayUrl}/api/v1/${path}`, {
        method: "POST",
        body: JSON.stringify({ model: "Seedance-2-5", stream: false, prompt: "cat", messages: [] }),
      })
      expect(res.status).toBe(400)
      const payload = await res.json()
      expect(payload.error.message).toContain("视频生成")
      expect(payload.error.code).toBe("video_generation_unsupported")
    }
    expect(fake.state.chatCalls).toHaveLength(0)
    expect(fake.state.imageCalls).toHaveLength(0)
  })

  test("without a uid there is no fake device id, and a different session gets a different ChatId", async () => {
    delete saved.userId
    const loader = await plugin.auth.loader(getAuth)
    for (const session of ["one", "two"]) {
      await loader.fetch(`${fake.gatewayUrl}/api/v1/chat/completions`, {
        method: "POST",
        headers: { "x-magpie-session": session },
        body: JSON.stringify({ model: "spark-x", stream: false, messages: [] }),
      })
    }
    const [one, two] = fake.state.chatCalls
    expect(one.headers["x-loomy-device-id"]).toBeUndefined()
    expect(two.headers.chatid).not.toBe(one.headers.chatid)
  })

  test("deepseek images become base64 markers merged into the text", async () => {
    const loader = await plugin.auth.loader(getAuth)
    await loader.fetch(`${fake.gatewayUrl}/api/v1/chat/completions`, {
      method: "POST",
      body: JSON.stringify({
        model: "deepseek-v4-flash",
        stream: false,
        messages: [
          { role: "user", content: [
            { type: "text", text: "看这张图" },
            { type: "image_url", image_url: { url: "data:image/png;base64,QUJD" } },
            { type: "image_url", image_url: { url: "https://example.com/x.png" } },
          ] },
        ],
      }),
    })
    const content = fake.state.chatCalls[0].body.messages[0].content
    expect(content).toHaveLength(2)
    expect(content[0].text).toContain("看这张图")
    expect(content[0].text).toContain("<image_base64>data:image/png;base64,QUJD</image_base64>")
    // an http(s) URL stays as it was (no evidence the marker accepts URLs)
    expect(content[1].type).toBe("image_url")
  })

  test("a refused session says 401", async () => {
    saved = { type: "oauth", access: "gone", expires: 0 }
    const loader = await plugin.auth.loader(getAuth)
    const res = await loader.fetch(`${fake.gatewayUrl}/api/v1/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "spark-x", stream: false, messages: [] }),
    })
    expect(res.status).toBe(401)
  })

  test("only chat completions are served", async () => {
    const loader = await plugin.auth.loader(getAuth)
    const res = await loader.fetch(`${fake.gatewayUrl}/api/v1/embeddings`, { method: "POST", body: "{}" })
    expect(res.status).toBe(404)
  })

  test("a quota failure passes through as 402, a rate limit as 429", async () => {
    const loader = await plugin.auth.loader(getAuth)
    fake.state.chatError = "quota"
    const quota = await loader.fetch(`${fake.gatewayUrl}/api/v1/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "spark-x", stream: false, messages: [] }),
    })
    expect(quota.status).toBe(402)
    expect((await quota.json()).error.message).toContain("积分不足")
    fake.state.chatError = "rate"
    const rate = await loader.fetch(`${fake.gatewayUrl}/api/v1/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "spark-x", stream: false, messages: [] }),
    })
    expect(rate.status).toBe(429)
    expect((await rate.json()).error.message).toContain("请求过于频繁")
  })

  test("a body-level failure on HTTP 200 is reported with the status it means", async () => {
    const loader = await plugin.auth.loader(getAuth)
    const answers = [
      [{ code: "020002", desc: "未登录" }, 401],
      [{ code: "100003", desc: "账号已被停用" }, 403],
      [{ code: "999999", desc: "积分不足" }, 402],
      [{ code: "999999", desc: "Request blocked by security policy" }, null],
      [{ code: "999999", desc: "服务繁忙" }, 502],
    ]
    for (const [payload, expected] of answers) {
      const realFetch = globalThis.fetch
      globalThis.fetch = (input, init) => {
        if (String(typeof input === "string" ? input : input?.url ?? input).endsWith("/chat/completions"))
          return Promise.resolve(new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } }))
        return realFetch(input, init)
      }
      try {
        const res = await loader.fetch(`${fake.gatewayUrl}/api/v1/chat/completions`, {
          method: "POST",
          body: JSON.stringify({ model: "spark-x", stream: false, messages: [] }),
        })
        // content moderation keeps the upstream's own status (200 here is
        // not a refusal status, so it lands as a 400-class failure)
        expect(res.status).toBe(expected ?? 400)
      } finally {
        globalThis.fetch = realFetch
      }
    }
  })

  test("images: a generation call is forwarded with the double auth headers", async () => {
    const loader = await plugin.auth.loader(getAuth)
    const res = await loader.fetch(`${fake.gatewayUrl}/api/v1/images/generations`, {
      referrer: `${fake.gatewayUrl}/api/v1`,
      method: "POST",
      body: JSON.stringify({ model: "spark-image", prompt: "a cat", response_format: "url" }),
    })
    expect(res.status).toBe(200)
    const answer = await res.json()
    expect(answer.data[0].url).toBe("https://img.example.com/gen-1.png")
    expect(fake.state.imageCalls).toHaveLength(1)
    expect(fake.state.imageCalls[0].body.prompt).toBe("a cat")
    // the call cost points: it must carry the account's session, and the
    // fake gateway refuses a request without it
    expect(fake.state.imageCalls[0].session).toBe("sess-1")
  })
})

describe("checkin", () => {
  test("reads the 2.0 status before claiming the daily grant and sweeps the newbie tasks", async () => {
    const result = await plugin.auth.checkin(getAuth)
    expect(result.outcome).toBe("claimed")
    expect(result.credit).toBe(5000 + _internal.ONBOARDING_TOTAL)
    expect(result.message).toContain("5000")
    expect(result.message).toContain("新手任务")
    expect(fake.state.summaryReads).toBe(2)
    expect(fake.state.checkinCalls).toHaveLength(1)
    expect(fake.state.checkinCalls[0].body).toEqual({ businessDate: fake.state.today() })
    expect(fake.state.checkinCalls[0].headers["x-loomy-client"]).toBe("loomy-desktop/2.0.0")
    // first-login no longer counts as activating today's daily wallet
    expect(fake.state.firstLoginCalls).toBe(0)
    expect(fake.state.onboardingCompletes).toBe(_internal.ONBOARDING_TASKS.length)
    expect(saved.onboardingSettled).toBe(true)
  })

  test("an already-claimed day is done and never posts another check-in", async () => {
    fake.state.checkinStatus = "claimed"
    saved = { type: "oauth", access: fake.state.session, expires: 0, onboardingSettled: true }
    const result = await plugin.auth.checkin(getAuth)
    expect(result.outcome).toBe("done")
    expect(result.credit).toBeUndefined()
    expect(result.message).toContain("今日已领取")
    expect(fake.state.summaryReads).toBe(1)
    expect(fake.state.checkinCalls).toHaveLength(0)
    expect(fake.state.firstLoginCalls).toBe(0)
  })

  test("inactive and unknown states do not blind-fire the grant", async () => {
    for (const [status, outcome] of [["inactive", "inactive"], ["pending", "ineligible"]]) {
      fake.state.checkinStatus = status
      const result = await plugin.auth.checkin(getAuth)
      expect(result.outcome).toBe(outcome)
    }
    expect(fake.state.checkinCalls).toHaveLength(0)
  })

  test("a changed business date is read again and submitted at most once more", async () => {
    fake.state.dateChangeOnce = true
    saved = { type: "oauth", access: fake.state.session, expires: 0, onboardingSettled: true }
    const result = await plugin.auth.checkin(getAuth)
    expect(result.outcome).toBe("claimed")
    expect(result.credit).toBe(5000)
    expect(fake.state.checkinCalls).toHaveLength(2)
    expect(fake.state.summaryReads).toBe(3)  })

  test("verification and rejection are explicit, not a claimed success", async () => {
    for (const [code, outcome] of [["FREE_REWARD_VERIFICATION_REQUIRED", "captcha"], ["FREE_REWARD_REJECTED", "ineligible"]]) {
      fake.state.checkinError = code
      const result = await plugin.auth.checkin(getAuth)
      expect(result.outcome).toBe(outcome)
      expect(result.message).toContain(code === "FREE_REWARD_VERIFICATION_REQUIRED" ? "验证" : "领取")
      expect(fake.state.firstLoginCalls).toBe(0)
      fake.state.checkinError = null
    }
    expect(fake.state.checkinCalls).toHaveLength(2)
  })

  test("a workspace sign-in expiry code asks for a new sign-in", async () => {
    fake.state.checkinError = "TOKEN_EXPIRED"
    await expect(plugin.auth.checkin(getAuth)).rejects.toThrow(/失效/)
    expect(fake.state.firstLoginCalls).toBe(0)
  })

  test("an unsuccessful workspace envelope is failed, not claimed", async () => {
    fake.state.checkinError = "UPSTREAM_BUSY"
    const result = await plugin.auth.checkin(getAuth)
    expect(result.outcome).toBe("failed")
    expect(result.message).toContain("UPSTREAM_BUSY")
    expect(saved.onboardingSettled).toBeUndefined()
  })

  test("a settled account skips the newbie-task scan entirely", async () => {
    fake.state.checkinStatus = "claimed"
    saved = { type: "oauth", access: fake.state.session, expires: 0, onboardingSettled: true }
    const result = await plugin.auth.checkin(getAuth)
    expect(result.outcome).toBe("done")
    expect(result.credit).toBeUndefined()
    expect(fake.state.onboardingQueries).toBe(0)
    expect(fake.state.onboardingCompletes).toBe(0)
    expect(fake.state.firstLoginCalls).toBe(0)
  })

  test("a partly-done table claims only the missing keys", async () => {
    fake.state.onboardingDone = { first_message: true, pick_skill: true }
    const result = await plugin.auth.checkin(getAuth)
    expect(result.outcome).toBe("claimed")
    expect(fake.state.onboardingCompletes).toBe(_internal.ONBOARDING_TASKS.length - 2)
    expect(result.credit).toBe(5000 + _internal.ONBOARDING_TOTAL - 1500)
    expect(saved.onboardingSettled).toBe(true)
  })

  test("a scan failure does not fail the daily grant and leaves the account unsettled", async () => {
    const realFetch = globalThis.fetch
    globalThis.fetch = (input, init) => {
      const url = typeof input === "string" ? input : String(input?.url ?? input)
      if (String(url).includes("/api/v1/onboarding/tasks")) return new Response(JSON.stringify({ code: "100009", desc: "boom" }), { status: 200 })
      return realFetch(input, init)
    }
    try {
      const result = await plugin.auth.checkin(getAuth)
      expect(result.outcome).toBe("claimed")
      expect(result.message).toContain("扫描失败")
    } finally {
      globalThis.fetch = realFetch
    }
    expect(saved.onboardingSettled).toBeUndefined()
  })

  test("a refused session says the sign-in expired", async () => {
    saved = { type: "oauth", access: "gone", expires: 0 }
    await expect(plugin.auth.checkin(getAuth)).rejects.toThrow(/失效/)
  })
})

describe("models", () => {
  test("stale video ids this provider knows are removed; host-defined models are left alone", async () => {
    const p = {
      models: {
        "seedance-2-0": { name: "Old Seedance" },
        "future-video-model": { name: "Listed Video" },
        "other-video": { modalities: { input: ["text"], output: ["video"] } },
        "old-chat": { name: "Old chat" },
      },
    }
    const list = await plugin.provider.models(p, { auth: saved })
    // seedance-shaped and directory-identified video ids go
    expect(list["seedance-2-0"]).toBeUndefined()
    expect(list["future-video-model"]).toBeUndefined()
    // an id the directory never listed is the host's own model, whatever its
    // shape: the provider must not delete it
    expect(list["other-video"]).toEqual({ modalities: { input: ["text"], output: ["video"] } })
    expect(list["old-chat"]).toEqual({ name: "Old chat" })
    expect(list["video-reader"]).toBeTruthy()
  })

  test("the catalog, with rates split out of the names", async () => {
    const p = { models: {} }
    const list = await plugin.provider.models(p, { auth: saved })
    expect(Object.keys(list)).toEqual(["spark-x", "deepseek-v4-flash", "glm-5.3-flash", "plain", "spark-image", "video-reader", "bounded"])
    expect(list["spark-x"].rate).toBe("x0.1")
    expect(list["spark-x"].name).toBe("Spark X2.5")
    expect(list["spark-x"].reasoning).toBe(true)
    expect(list["spark-x"].tool_call).toBe(true)
    expect(list["deepseek-v4-flash"].rate).toBe("x3.0")
    expect(list["glm-5.3-flash"].modalities).toEqual({ input: ["text", "image"], output: ["text"] })
    expect(list["plain"].rate).toBeUndefined()
    expect(list["plain"].name).toBe("No Suffix At All")
    expect(list["spark-image"].modalities).toEqual({ input: ["text", "image"], output: ["text"] })
    expect(list["video-reader"].modalities.output).toEqual(["text"])
    expect(list.bounded.limit).toEqual({ context: 1000000, output: 131072 })
  })

  test("directory-identified video models are refused on direct chat and image calls", async () => {
    await plugin.provider.models({ models: {} }, { auth: saved })
    const loader = await plugin.auth.loader(getAuth)
    for (const path of ["chat/completions", "images/generations"]) {
      const res = await loader.fetch(`${fake.gatewayUrl}/api/v1/${path}`, {
        method: "POST",
        body: JSON.stringify({ model: "future-video-model", stream: false, prompt: "cat", messages: [] }),
      })
      expect(res.status).toBe(400)
      expect((await res.json()).error.code).toBe("video_generation_unsupported")
    }
    expect(fake.state.chatCalls).toHaveLength(0)
    expect(fake.state.imageCalls).toHaveLength(0)
  })
})

describe("usage", () => {
  test("the two wallets as windows", async () => {
    const usage = await plugin.auth.usage(getAuth)
    // a clean read says nothing about the sign-in, so magpie can clear a lapse
    expect(usage.signIn).toBeUndefined()
    const daily = usage.windows.find((w) => w.name === "每日赠送积分")
    // the vendor's own numbers: spent = dailyLimitPoints - dailyRemainingPoints
    expect(daily.limit).toBe(5000)
    expect(daily.used).toBe(0)
    expect(daily.amount).toBe(5000)
    expect(daily.resetsAt).toBeGreaterThan(Date.now())
    const permanent = usage.windows.find((w) => w.name === "永久积分")
    expect(permanent.display).toBe("5000 credits")
  })

  test("a daily wallet without the limit pair is an amount without a limit", async () => {
    const realFetch = globalThis.fetch
    globalThis.fetch = (input, init) => {
      const url = typeof input === "string" ? input : String(input?.url ?? input)
      if (String(url).includes("/api/v2/points/records"))
        return new Response(JSON.stringify({ code: "000000", desc: "ok", data: { balance: 5000, dailyBalance: 3000, list: [], total: 0 } }), { status: 200 })
      return realFetch(input, init)
    }
    try {
      const usage = await plugin.auth.usage(getAuth)
      const daily = usage.windows.find((w) => w.name === "每日赠送积分")
      expect(daily.limit).toBeUndefined()
      expect(daily.display).toBe("3000 credits")
    } finally {
      globalThis.fetch = realFetch
    }
  })
})

describe("signature", () => {
  test("the 9-part HMAC string matches the client's shape", () => {
    const headers = _internal.signHeaders("POST", "/login/phone/sendMsgCode", '{"a":1}')
    expect(headers.Authorization).toMatch(/^account 2thryby66wxi53sk:[A-Za-z0-9+/=]+$/)
    expect(headers.Date).toMatch(/GMT$/)
    expect(headers.Nonce).toMatch(/^[0-9a-f-]{36}$/)
    expect(headers["Content-MD5"]).toBe(_internal.contentMD5('{"a":1}'))
    // no body: no MD5 header, and the empty part sits in the string
    const empty = _internal.signHeaders("GET", "/x", "")
    expect(empty["Content-MD5"]).toBeUndefined()
  })

  test("paths are escaped and trailing slashes dropped", () => {
    expect(_internal.escapedPath("/login/phone/sendMsgCode")).toBe("/login/phone/sendMsgCode")
    expect(_internal.escapedPath("a/b/")).toBe("/a/b")
    expect(_internal.escapedPath("/带中文/段")).toBe(`/${encodeURIComponent("带中文")}/${encodeURIComponent("段")}`)
  })
})

describe("helpers", () => {
  test("phone normalization", () => {
    expect(_internal.normalizePhone("13800138000")).toBe("13800138000")
    expect(_internal.normalizePhone("+86 138-0013-8000")).toBe("13800138000")
    expect(_internal.normalizePhone("8613800138000")).toBe("13800138000")
    expect(_internal.normalizePhone("12345")).toBeNull()
    expect(_internal.normalizePhone("12800138000")).toBeNull() // second digit not 3-9
  })

  test("rate suffix split", () => {
    expect(_internal.splitRateSuffix("DeepSeek V4 Flash 0731 (x3.0)")).toEqual({ name: "DeepSeek V4 Flash 0731", rate: "x3.0" })
    expect(_internal.splitRateSuffix("GLM 5.3 Flash(x0.8)")).toEqual({ name: "GLM 5.3 Flash", rate: "x0.8" })
    expect(_internal.splitRateSuffix("Spark X2.5 （x0.1）")).toEqual({ name: "Spark X2.5", rate: "x0.1" })
    expect(_internal.splitRateSuffix("限时免费")).toEqual({ name: "限时免费", rate: undefined })
    expect(_internal.splitRateSuffix("Model (free)")).toEqual({ name: "Model (free)", rate: undefined })
  })
})
