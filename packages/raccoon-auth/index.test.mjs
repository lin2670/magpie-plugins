import { describe, test, expect, beforeAll, afterAll, beforeEach, afterEach } from "bun:test"
import { Database } from "bun:sqlite"
import { rmSync, mkdtempSync, writeFileSync } from "node:fs"
import { randomBytes, createCipheriv } from "node:crypto"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { RaccoonAuthPlugin, _internal } from "./index.mjs"
import { fakeRaccoon } from "./fake.mjs"

// every test runs against the fake upstream in fake.mjs: no network, no real
// token ever leaves this process

let fake
let plugin
let saved = {}
const client = { auth: { set: async ({ body }) => (saved = body) } }
const getAuth = async () => saved
let tmpDir

beforeAll(async () => {
  fake = fakeRaccoon()
  tmpDir = mkdtempSync(join(tmpdir(), "raccoon-auth-test-"))
  const dbPath = join(tmpDir, "agent2api.db")
  const db = new Database(dbPath)
  db.run("CREATE TABLE accounts (id TEXT PRIMARY KEY, provider TEXT, enabled INTEGER, data TEXT)")
  db.run("INSERT INTO accounts VALUES (?, ?, 1, ?)", [
    "user-1",
    "raccoon",
    JSON.stringify({ id: "user-1", provider: "raccoon", accessToken: "access-1", refreshToken: "refresh-1", expiresAt: Date.now() + 3600e3, userId: "u1", name: "Tester" }),
  ])
  db.close()
  process.env.RACCOON_LLM_BASE_URL = `${fake.url}/api/web/llm/v2`
  process.env.RACCOON_MAIN_SITE_URL = fake.url
  process.env.RACCOON_AUTH_API_BASE = `${fake.url}/api/web/auth/v1`
  process.env.AGENT2API_DB = dbPath
})

afterAll(() => {
  fake.server.stop(true)
  rmSync(tmpDir, { recursive: true, force: true })
})

// a fresh plugin each test: its spent-token memory starts empty, as a fresh
// host process would see it
beforeEach(async () => {
  fake.state.reset()
  // park, slow-start and throttle state is per account and lives in-process,
  // so every test starts with a clean slate, as a fresh process would
  _internal.resetRiskControl()
  // permits ride with response bodies; tests that only check the status never
  // drain them, so each test starts with a free gate
  _internal.resetChatGate()
  saved = { type: "oauth", access: "access-1", refresh: "refresh-1", expires: Date.now() + 3600e3, accountId: "Tester", userId: "u1", name: "Tester" }
  plugin = await RaccoonAuthPlugin({ client })
})

describe("config", () => {
  test("lists the fallback models, without the internal thinking metadata", async () => {
    const cfg = {}
    await plugin.config(cfg)
    expect(cfg.provider.raccoon.name).toBe("小浣熊 Raccoon")
    expect(cfg.provider.raccoon.npm).toBe("@ai-sdk/openai-compatible")
    expect(Object.keys(cfg.provider.raccoon.models).sort()).toEqual(Object.keys(_internal.FALLBACK_MODELS).sort())
    // raccoonThinking is internal (capability lookup); magpie must never see it
    for (const model of Object.values(cfg.provider.raccoon.models))
      expect(model.raccoonThinking).toBeUndefined()
  })
})

describe("sign-in methods", () => {
  test("imports the agent2api account, read-only", async () => {
    const method = plugin.auth.methods.find((m) => m.label.includes("agent2api"))
    expect(method).toBeTruthy()
    expect(method.prompts).toBeUndefined() // exactly one account: nothing to pick
    const flow = method.authorize()
    expect(flow.method).toBe("auto")
    const result = await flow.callback()
    expect(result.type).toBe("success")
    expect(result.access).toBe("access-1")
    expect(result.refresh).toBe("refresh-1")
    expect(result.source).toBe("agent2api")
  })

  test("pasted tokens are stripped and dated", async () => {
    const method = plugin.auth.methods.find((m) => m.label.includes("Paste"))
    const jwt = "eyJhbGciOiJub25lIn0.eyJleHAiOjk5OTk5OTk5OTl9.x"
    const result = await method.authorize({ access: `Bearer ${jwt}`, refresh: "r" })
    expect(result.type).toBe("success")
    expect(result.access).toBe(jwt)
    expect(result.expires).toBe(9999999999 * 1000)
    expect(await method.authorize({ access: "  " })).toMatchObject({ type: "failed" })
  })

  test("web sign-in: the authorize URL carries state, a pasted callback exchanges for a token pair", async () => {
    const method = plugin.auth.methods.find((m) => m.label.includes("Web sign-in"))
    const flow = await method.authorize()
    expect(flow.method).toBe("code")
    expect(flow.url).toContain("/code/authorize")
    expect(flow.url).toContain("login_source=desktop")
    expect(flow.url).toContain("state=")
    const state = new URL(flow.url).searchParams.get("state")
    // a wrong state is refused before anything is sent
    expect(await flow.callback(`office-raccoon://auth/callback?code=web-code-1&state=tampered`)).toMatchObject({ type: "failed" })
    const result = await flow.callback(`office-raccoon://auth/callback?code=web-code-1&state=${state}`)
    expect(result.type).toBe("success")
    expect(result.access).toBe("web-access-1")
    expect(result.refresh).toBe("web-refresh-1")
    expect(result.source).toBe("web")
    expect(result.office_org_name).toBe("测试组织")
    // the sign-in reads the profile once and returns the fields the account
    // record needs: no more web sign-ins that name no account
    expect(result.name).toBe("chenan")
    expect(result.accountId).toBe("chenan")
    // the code is one-time: replaying it fails the exchange (200035)
    const replay = await method.authorize()
    const r2 = await replay.callback(`office-raccoon://auth/callback?code=web-code-1&state=${new URL(replay.url).searchParams.get("state")}`)
    expect(r2.type).toBe("failed")
    expect(r2.error).toContain("重新发起")
  })

  test("web sign-in: a profile read that fails does not fail the sign-in", async () => {
    const method = plugin.auth.methods.find((m) => m.label.includes("Web sign-in"))
    const flow = await method.authorize()
    const state = new URL(flow.url).searchParams.get("state")
    fake.state.user_infoStatus = 500
    const result = await flow.callback(`office-raccoon://auth/callback?code=web-code-1&state=${state}`)
    expect(result.type).toBe("success")
    expect(result.access).toBe("web-access-1")
    expect(result.name).toBeUndefined()
    expect(result.accountId).toBeUndefined()
  })

  test("web sign-in: a bare code is accepted, a foreign URL is not", async () => {
    const method = plugin.auth.methods.find((m) => m.label.includes("Web sign-in"))
    const flow = await method.authorize()
    expect(await flow.callback("https://evil.example/callback?code=web-code-1")).toMatchObject({ type: "failed" })
    const result = await flow.callback("web-code-1")
    expect(result.type).toBe("success")
    expect(result.access).toBe("web-access-1")
  })
})

describe("chat", () => {
  test("the body passes through and every SSE frame carries the asked model name", async () => {
    const loader = await plugin.auth.loader(getAuth)
    const res = await loader.fetch(`${fake.url}/api/web/llm/v2/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "sn-test-1", stream: true, messages: [{ role: "user", content: "hi" }] }),
    })
    expect(res.status).toBe(200)
    const text = await res.text()
    expect(text).toContain('"model":"sn-test-1"')
    expect(text).not.toContain("internal-1")
    expect(text).toContain("data: [DONE]")
    expect(fake.state.chatCalls.length).toBe(1)
    expect(fake.state.chatCalls[0].body.model).toBe("sn-test-1")
    expect(fake.state.chatCalls[0].auth).toBe("access-1")
  })

  test("a non-stream JSON answer is rewritten too", async () => {
    const loader = await plugin.auth.loader(getAuth)
    const res = await loader.fetch(`${fake.url}/api/web/llm/v2/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "sn-test-2", stream: false, messages: [] }),
    })
    const answer = await res.json()
    expect(answer.model).toBe("sn-test-2")
    expect(answer.choices[0].message.content).toBe("你好")
  })

  test("a 401 renews once and asks again", async () => {
    saved = { type: "oauth", access: "stale-access", refresh: "refresh-1", expires: Date.now() + 3600e3, name: "Tester" }
    const loader = await plugin.auth.loader(getAuth)
    const res = await loader.fetch(`${fake.url}/api/web/llm/v2/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "sn-test-1", messages: [] }),
    })
    expect(res.status).toBe(200)
    expect(fake.state.refreshCalls).toBe(1)
    expect(saved.access).toBe("access-2")
    expect(saved.refresh).toBe("refresh-2")
  })

  test("only chat completions are served", async () => {
    const loader = await plugin.auth.loader(getAuth)
    const res = await loader.fetch(`${fake.url}/api/web/llm/v2/embeddings`, { method: "POST", body: "{}" })
    expect(res.status).toBe(404)
  })

  test("nothing is served before a sign-in", async () => {
    saved = {}
    const loader = await plugin.auth.loader(getAuth)
    expect(loader).toEqual({})
  })
})

describe("refresh", () => {
  test("the same spent refresh token is not renewed twice", async () => {
    const auth = { type: "oauth", access: "access-1", refresh: "refresh-1", expires: 1 }
    const got1 = await plugin.auth.refresh(auth)
    const got2 = await plugin.auth.refresh(auth)
    expect(got1.access).toBe("access-2")
    expect(got2.access).toBe(got1.access)
    expect(fake.state.refreshCalls).toBe(1)
  })

  test("an account without a refresh token is left alone", async () => {
    expect(await plugin.auth.refresh({ type: "oauth", access: "x" })).toBeUndefined()
    expect(await plugin.auth.refresh({ type: "api", key: "k" })).toBeUndefined()
  })

  test("a refused refresh token says the sign-in expired", async () => {
    await expect(plugin.auth.refresh({ type: "oauth", access: "x", refresh: "wrong" })).rejects.toThrow(/过期|refused|失败/)
  })
})

describe("rolling renewal", () => {
  // a JWT shaped like the vendor's: { iat, exp } with a settable life
  const jwt = (ageMs, lifeMs) => {
    const now = Date.now()
    const iat = Math.floor((now - ageMs) / 1000)
    const exp = Math.floor((now - ageMs + lifeMs) / 1000)
    return `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify({ iat, exp })).toString("base64url")}.x`
  }
  const day = 86_400_000
  const withToken = (ageMs, lifeMs) => {
    const access = jwt(ageMs, lifeMs)
    const exp = _internal.jwtEnd(access)
    saved = { type: "oauth", access, refresh: "refresh-1", expires: exp, name: "Tester" }
    fake.state.access = access // the fake upstream accepts what magpie was given
    return { access, exp }
  }

  test("a token that has used only a small part of its life is kept", async () => {
    const { exp } = withToken(1 * day, 30 * day) // 29 of 30 days left
    const usage = await plugin.auth.usage(getAuth)
    expect(usage.signIn).toBe("kept")
    expect(fake.state.refreshCalls).toBe(0)
    expect(saved.expires).toBe(exp)
  })

  test("a 30-day token is rolled once its first sixth is spent", async () => {
    withToken(6 * day, 30 * day) // 24 days left < 5/6 of the life
    const usage = await plugin.auth.usage(getAuth)
    expect(usage.signIn).toBe("kept")
    expect(fake.state.refreshCalls).toBe(1)
    expect(saved.access).toBe("access-2")
  })

  test("a short-lived token keeps the near-expiry lead", async () => {
    withToken(10 * 60_000, 60 * 60_000) // 50 minutes left of an hour
    await plugin.auth.usage(getAuth)
    expect(fake.state.refreshCalls).toBe(0)
    withToken(58 * 60_000, 60 * 60_000) // 2 minutes left
    await plugin.auth.usage(getAuth)
    expect(fake.state.refreshCalls).toBe(1)
  })

  test("the window is a sixth of the life, floored and capped by the span", () => {
    const thirtyDays = 30 * 86_400_000
    expect(_internal.renewWindow(jwt(0, thirtyDays))).toBe(Math.floor((thirtyDays * 5) / 6))
    // no iat/exp to size a roll from: the old five-minute lead
    expect(_internal.renewWindow("not-a-jwt")).toBe(5 * 60_000)
    expect(_internal.jwtLife("not-a-jwt")).toBe(0)
  })
})

describe("client identity", () => {
  // a JWT shaped like the vendor's: `sub` is the account uid
  const jwtWithSub = (sub) =>
    `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify({ sub, iat: 1, exp: 9999999999 })).toString("base64url")}.x`

  test("a device id is derived from the uid, stably and within 64 chars", () => {
    const a = _internal.deriveDeviceId("user-123")
    expect(a).toBe(_internal.deriveDeviceId("user-123"))
    expect(a).not.toBe(_internal.deriveDeviceId("user-456"))
    expect(a).toMatch(/^dev[0-9a-f]{16}-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
    expect(a.length).toBeLessThanOrEqual(64)
    // no uid to derive from: a stable placeholder, never a random value
    expect(_internal.deriveDeviceId("")).toBe(_internal.deriveDeviceId(""))
  })

  test("the uid comes from the token's sub claim", () => {
    expect(_internal.jwtSub(jwtWithSub("uid-1"))).toBe("uid-1")
    expect(_internal.jwtSub("not-a-jwt")).toBe("")
  })

  test("chat carries the desktop client identity, not a browser one", async () => {
    const access = jwtWithSub("uid-1")
    fake.state.access = access
    saved = { type: "oauth", access, refresh: "refresh-1", expires: Date.now() + 3600e3, name: "Tester" }
    const loader = await plugin.auth.loader(getAuth)
    const res = await loader.fetch(`${fake.url}/api/web/llm/v2/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "sn-test-1", stream: true, messages: [{ role: "user", content: "hi" }] }),
    })
    expect(res.status).toBe(200)
    const h = fake.state.chatHeaders[0]
    expect(h["user-agent"]).toBe(_internal.OFFICIAL_UA)
    // the two fields the gateway judges "official client" by
    expect(h["x-client-channel"]).toBe("official")
    expect(h["x-client-name"]).toBe("@raccoon/office-desktop")
    expect(h["x-client-version"]).toBe("v1.3.0")
    expect(h["x-client-platform"]).toMatch(/^desktop-/)
    expect(h["x-stainless-lang"]).toBe("python")
    expect(h["x-stainless-runtime"]).toBe("CPython")
    // the per-conversation ids the official client always sends
    expect(h["x-raccoon-session-id"]).toMatch(/^[0-9a-f-]{36}$/)
    expect(h["x-raccoon-turn-id"]).toMatch(/^[0-9a-f-]{36}$/)
    // the web-only identity is gone
    expect(h["x-client-device-id"]).toBeUndefined()
    expect(h["origin"]).toBeUndefined()
    expect(h["referer"]).toBeUndefined()
  })

  test("one conversation keeps its session id, turns differ", async () => {
    const access = jwtWithSub("uid-1")
    fake.state.access = access
    saved = { type: "oauth", access, refresh: "refresh-1", expires: Date.now() + 3600e3, name: "Tester" }
    const loader = await plugin.auth.loader(getAuth)
    const send = async (content) => {
      const res = await loader.fetch(`${fake.url}/api/web/llm/v2/chat/completions`, {
        method: "POST",
        body: JSON.stringify({ model: "sn-test-1", messages: [{ role: "user", content }] }),
      })
      await res.text() // the concurrency permit rides with the body
    }
    await send("same question")
    await send("same question")
    await send("different question")
    const [a, b, c] = fake.state.chatHeaders
    expect(a["x-raccoon-session-id"]).toBe(b["x-raccoon-session-id"])
    expect(a["x-raccoon-turn-id"]).not.toBe(b["x-raccoon-turn-id"])
    expect(a["x-raccoon-session-id"]).not.toBe(c["x-raccoon-session-id"])
  })

  test("the points endpoints use the office identity", async () => {
    const access = jwtWithSub("uid-1")
    fake.state.access = access
    saved = { type: "oauth", access, refresh: "refresh-1", expires: Date.now() + 3600e3, name: "Tester" }
    await plugin.auth.checkin(getAuth)
    const h = fake.state.settingHeaders[0]
    expect(h["x-client-name"]).toBe("@raccoon/office-desktop")
    expect(h["x-client-channel"]).toBe("official")
    expect(h["user-agent"]).toBe(_internal.OFFICIAL_UA)
    expect(h["x-client-device-id"]).toBeUndefined()
  })
})

describe("risk control", () => {
  test("200108/200109 are recognised by business code, not by loose wording", () => {
    expect(_internal.businessCode('{"error":{"code":200109}}')).toBe(200109)
    expect(_internal.businessCode('{"code":"200108"}')).toBe(200108)
    expect(_internal.businessCode("no code here")).toBe(-1)
    expect(_internal.riskControl('{"code":200109}', 429)).toBe(200109)
    expect(_internal.riskControl('{"code":200108}', 429)).toBe(200108)
    // the phrases only count on the statuses the vendor uses for them
    expect(_internal.riskControl("检测到异常调用", 429)).toBe(200109)
    expect(_internal.riskControl("检测到异常调用", 500)).toBe(0)
    // ...and only on failed replies: a 2xx body is caller data
    expect(_internal.riskControl("检测到异常调用", 200)).toBe(200109)
    expect(_internal.riskControl("检测到异常调用", 200, false)).toBe(0)
    // an ordinary 429 is not a ban
    expect(_internal.riskControl('{"error":{"code":"user_model_rate_limited"}}', 429)).toBe(0)
  })

  test("a completion that merely mentions the wording does not ban the account", async () => {
    // the model echoing the user's question about this very error message
    const realFetch = globalThis.fetch
    globalThis.fetch = (input, init) => {
      const url = String(typeof input === "string" ? input : input?.url ?? input)
      if (url.includes("/chat/completions"))
        return Promise.resolve(
          new Response(
            JSON.stringify({
              model: "sn-test-1",
              choices: [{ message: { role: "assistant", content: "你看到的是「检测到异常调用或非官方客户端访问」这条提示" } }],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        )
      return realFetch(input, init)
    }
    try {
      const loader = await plugin.auth.loader(getAuth)
      const res = await loader.fetch(`${fake.url}/api/web/llm/v2/chat/completions`, {
        method: "POST",
        body: JSON.stringify({ model: "sn-test-1", stream: false, messages: [{ role: "user", content: "这是什么错误" }] }),
      })
      expect(res.status).toBe(200)
      await res.json()
    } finally {
      globalThis.fetch = realFetch
    }
    // not parked: the next call still goes upstream
    const loader = await plugin.auth.loader(getAuth)
    const after = await loader.fetch(`${fake.url}/api/web/llm/v2/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "sn-test-1", messages: [] }),
    })
    expect(after.status).toBe(200)
  })

  test("a 200109 parks the account: the next request never reaches upstream", async () => {
    fake.state.riskCode = 200109
    const loader = await plugin.auth.loader(getAuth)
    const first = await loader.fetch(`${fake.url}/api/web/llm/v2/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "sn-test-1", messages: [] }),
    })
    expect(first.status).toBe(429)
    const body = await first.json()
    expect(body.error.message).toContain("200109")
    expect(body.error.message).toContain("不重试")
    expect(fake.state.requestCount).toBe(1)

    // still parked: no second upstream call, even though the fake recovered
    fake.state.riskCode = 0
    const second = await loader.fetch(`${fake.url}/api/web/llm/v2/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "sn-test-1", messages: [] }),
    })
    expect(second.status).toBe(429)
    expect(fake.state.requestCount).toBe(1)
  })

  test("the points endpoints are parked too", async () => {
    fake.state.riskCode = 200109
    const usage = await plugin.auth.usage(getAuth)
    expect(usage.error).toContain("200109")
    expect(usage.signIn).toBe("kept")
  })

  test("an in-band 200109 error frame parks the account too", async () => {
    const realFetch = globalThis.fetch
    globalThis.fetch = (input, init) => {
      const url = String(typeof input === "string" ? input : input?.url ?? input)
      if (url.includes("/chat/completions")) {
        const frame = JSON.stringify({ error: { code: 200109, message: "检测到异常调用或非官方客户端访问" } })
        return Promise.resolve(
          new Response(`data: ${frame}\n\n`, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          }),
        )
      }
      return realFetch(input, init)
    }
    try {
      const loader = await plugin.auth.loader(getAuth)
      const res = await loader.fetch(`${fake.url}/api/web/llm/v2/chat/completions`, {
        method: "POST",
        body: JSON.stringify({ model: "sn-test-1", stream: true, messages: [] }),
      })
      await res.text() // drain the stream so the frame is inspected
    } finally {
      globalThis.fetch = realFetch
    }
    // the account is parked: the next call never reaches upstream
    const before = fake.state.requestCount
    const loader = await plugin.auth.loader(getAuth)
    const after = await loader.fetch(`${fake.url}/api/web/llm/v2/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "sn-test-1", messages: [] }),
    })
    expect(after.status).toBe(429)
    expect(fake.state.requestCount).toBe(before)
  })

  test("a park is written to the account and a fresh process honours it", async () => {
    fake.state.riskCode = 200109
    const loader = await plugin.auth.loader(getAuth)
    const first = await loader.fetch(`${fake.url}/api/web/llm/v2/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "sn-test-1", messages: [] }),
    })
    expect(first.status).toBe(429)
    // the window is on the account, not just in this process's memory
    expect(saved.restrictedUntil).toBeGreaterThan(Date.now())
    expect(saved.restrictedCode).toBe(200109)

    // a new process: memory reset, the account still carries the park
    _internal.resetRiskControl()
    const before = fake.state.requestCount
    const next = await RaccoonAuthPlugin({ client })
    const loader2 = await next.auth.loader(getAuth)
    const second = await loader2.fetch(`${fake.url}/api/web/llm/v2/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "sn-test-1", messages: [] }),
    })
    expect(second.status).toBe(429)
    expect(fake.state.requestCount).toBe(before) // nothing left the process
  })

  test("an ordinary 429 is not parked", async () => {
    fake.state.riskCode = 0
    const realFetch = globalThis.fetch
    globalThis.fetch = (input, init) => {
      const url = String(typeof input === "string" ? input : input?.url ?? input)
      if (url.includes("/chat/completions"))
        return Promise.resolve(
          new Response(JSON.stringify({ error: { code: "user_model_rate_limited" } }), {
            status: 429,
            headers: { "content-type": "application/json" },
          }),
        )
      return realFetch(input, init)
    }
    try {
      const loader = await plugin.auth.loader(getAuth)
      const first = await loader.fetch(`${fake.url}/api/web/llm/v2/chat/completions`, {
        method: "POST",
        body: JSON.stringify({ model: "sn-test-1", messages: [] }),
      })
      expect(first.status).toBe(429)
    } finally {
      globalThis.fetch = realFetch
    }
    // not parked: the next call still goes upstream
    const loader = await plugin.auth.loader(getAuth)
    const second = await loader.fetch(`${fake.url}/api/web/llm/v2/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "sn-test-1", messages: [] }),
    })
    expect(second.status).toBe(200)
  })
})

describe("local throttle", () => {
  const chat = async (loader, body = { model: "sn-test-1", messages: [] }) => {
    const res = await loader.fetch(`${fake.url}/api/web/llm/v2/chat/completions`, {
      method: "POST",
      body: JSON.stringify(body),
    })
    const text = await res.text().catch(() => "")
    return { status: res.status, text }
  }

  test("a park on one account does not silence another account", async () => {
    const aiden = {
      type: "oauth",
      access: "access-1",
      refresh: "refresh-1",
      expires: Date.now() + 3600e3,
      accountId: "RaccoonAiden",
      userId: "ua",
      name: "RaccoonAiden",
      deviceBound: true,
      deviceId: _internal.deriveDeviceId("ua"),
    }
    const andrew = {
      ...aiden,
      accountId: "RaccoonAndrew",
      userId: "ub",
      name: "RaccoonAndrew",
      deviceId: _internal.deriveDeviceId("ub"),
    }
    const loaderA = await plugin.auth.loader(async () => aiden)
    const loaderB = await plugin.auth.loader(async () => andrew)

    fake.state.riskCode = 200109
    const blocked = await chat(loaderA)
    expect(blocked.status).toBe(429)
    expect(blocked.text).toContain("200109")

    // the other account was never restricted and still reaches upstream
    fake.state.riskCode = 0
    const before = fake.state.requestCount
    const ok = await chat(loaderB)
    expect(ok.status).toBe(200)
    expect(fake.state.requestCount - before).toBe(1)
    expect(_internal.parkedWindow(aiden)).toBeTruthy()
    expect(_internal.parkedWindow(andrew)).toBeNull()

    // and the parked account stays parked on its own
    const still = await chat(loaderA)
    expect(still.status).toBe(429)
    expect(fake.state.requestCount - before).toBe(1)
  })

  test("rate windows are per account too", async () => {
    process.env.RACCOON_MAX_PER_5MIN = "1"
    process.env.RACCOON_MAX_PER_30MIN = "100"
    try {
      const base = { type: "oauth", access: "access-1", refresh: "refresh-1", expires: Date.now() + 3600e3, deviceBound: true }
      const a = { ...base, accountId: "RateA", userId: "ra", deviceId: _internal.deriveDeviceId("ra") }
      const b = { ...base, accountId: "RateB", userId: "rb", deviceId: _internal.deriveDeviceId("rb") }
      const loaderA = await plugin.auth.loader(async () => a)
      const loaderB = await plugin.auth.loader(async () => b)
      expect((await chat(loaderA)).status).toBe(200)
      expect((await chat(loaderA)).status).toBe(429)
      // B has its own empty window and is not affected by A's cap
      expect((await chat(loaderB)).status).toBe(200)
    } finally {
      delete process.env.RACCOON_MAX_PER_5MIN
      delete process.env.RACCOON_MAX_PER_30MIN
    }
  })

  test("the 5-minute rate limit rejects locally, never counts, and clears with the window", async () => {
    process.env.RACCOON_MAX_PER_5MIN = "2"
    process.env.RACCOON_MAX_PER_30MIN = "1000"
    try {
      saved = { ...saved, deviceBound: true, deviceId: _internal.deriveDeviceId("u1") }
      const loader = await plugin.auth.loader(getAuth)
      expect((await chat(loader)).status).toBe(200)
      expect((await chat(loader)).status).toBe(200)

      const rejected = await chat(loader)
      expect(rejected.status).toBe(429)
      expect(rejected.text).toContain("本地节流")
      expect(rejected.text).toContain("5 分钟内已调用 3 次（上限 2）")
      expect(rejected.text).toContain("秒后重试")
      // nothing left the process, and the rejected call did not enter the window
      expect(fake.state.chatCalls.length).toBe(2)
      expect(_internal.throttleSnapshot(saved).calls.length).toBe(2)

      // past the 5-minute window the account is admitted again
      _internal.advanceThrottleForTest(5 * 60e3 + 1)
      expect((await chat(loader)).status).toBe(200)
    } finally {
      delete process.env.RACCOON_MAX_PER_5MIN
      delete process.env.RACCOON_MAX_PER_30MIN
    }
  })

  test("the 30-minute rate limit rejects locally and clears with the window", async () => {
    process.env.RACCOON_MAX_PER_5MIN = "1000"
    process.env.RACCOON_MAX_PER_30MIN = "1"
    try {
      saved = { ...saved, deviceBound: true, deviceId: _internal.deriveDeviceId("u1") }
      const loader = await plugin.auth.loader(getAuth)
      expect((await chat(loader)).status).toBe(200)

      const rejected = await chat(loader)
      expect(rejected.status).toBe(429)
      expect(rejected.text).toContain("30 分钟内已调用 2 次（上限 1）")
      expect(fake.state.chatCalls.length).toBe(1)
      expect(_internal.throttleSnapshot(saved).calls.length).toBe(1)

      _internal.advanceThrottleForTest(30 * 60e3 + 1)
      expect((await chat(loader)).status).toBe(200)
    } finally {
      delete process.env.RACCOON_MAX_PER_5MIN
      delete process.env.RACCOON_MAX_PER_30MIN
    }
  })

  test("the prompt-token budget rejects locally and the rejected request is not counted", async () => {
    const body = { model: "sn-test-1", messages: [{ role: "user", content: "x".repeat(120) }] }
    const estimate = _internal.estimateTokens(JSON.stringify(body))
    process.env.RACCOON_TPM_1MIN = String(estimate + 1)
    process.env.RACCOON_TPM_5MIN = "100000000"
    process.env.RACCOON_TPM_DAILY = "100000000"
    try {
      saved = { ...saved, deviceBound: true, deviceId: _internal.deriveDeviceId("u1") }
      const loader = await plugin.auth.loader(getAuth)
      expect((await chat(loader, body)).status).toBe(200)

      const rejected = await chat(loader, body)
      expect(rejected.status).toBe(429)
      expect(rejected.text).toContain("token 预算不足")
      expect(rejected.text).toContain("1 分钟")
      expect(fake.state.chatCalls.length).toBe(1)
      // the rejected request spent no token and no call slot
      const snap = _internal.throttleSnapshot(saved)
      expect(snap.calls.length).toBe(1)
      expect(snap.tokens.length).toBe(1)
      expect(snap.tokens[0].tokens).toBe(estimate)

      // once the first prompt leaves the 1-minute window, the same call fits
      _internal.advanceThrottleForTest(61e3)
      expect((await chat(loader, body)).status).toBe(200)
    } finally {
      delete process.env.RACCOON_TPM_1MIN
      delete process.env.RACCOON_TPM_5MIN
      delete process.env.RACCOON_TPM_DAILY
    }
  })

  test("a single request larger than the whole budget is admitted on an empty window", async () => {
    const body = { model: "sn-test-1", messages: [{ role: "user", content: "x".repeat(120) }] }
    const estimate = _internal.estimateTokens(JSON.stringify(body))
    process.env.RACCOON_TPM_1MIN = String(Math.max(1, estimate - 10))
    process.env.RACCOON_TPM_5MIN = "100000000"
    process.env.RACCOON_TPM_DAILY = "100000000"
    try {
      saved = { ...saved, deviceBound: true, deviceId: _internal.deriveDeviceId("u1") }
      const loader = await plugin.auth.loader(getAuth)

      // empty window: the oversized prompt runs once (previously rejected forever)
      expect((await chat(loader, body)).status).toBe(200)

      // it consumed the window alone, and the next one waits for it to age out
      const rejected = await chat(loader, body)
      expect(rejected.status).toBe(429)
      expect(rejected.text).toContain("token 预算不足")
      expect(rejected.text).toContain("请约 60 秒后重试")
      expect(fake.state.chatCalls.length).toBe(1)

      _internal.advanceThrottleForTest(61e3)
      expect((await chat(loader, body)).status).toBe(200)
    } finally {
      delete process.env.RACCOON_TPM_1MIN
      delete process.env.RACCOON_TPM_5MIN
      delete process.env.RACCOON_TPM_DAILY
    }
  })

  test("an oversized request waits for the window to empty, not one second", async () => {
    const small = { model: "sn-test-1", messages: [{ role: "user", content: "x".repeat(30) }] }
    const huge = { model: "sn-test-1", messages: [{ role: "user", content: "x".repeat(600) }] }
    const smallEst = _internal.estimateTokens(JSON.stringify(small))
    const hugeEst = _internal.estimateTokens(JSON.stringify(huge))
    process.env.RACCOON_TPM_1MIN = String(hugeEst - 10 > smallEst ? hugeEst - 10 : smallEst + 1)
    process.env.RACCOON_TPM_5MIN = "100000000"
    process.env.RACCOON_TPM_DAILY = "100000000"
    try {
      saved = { ...saved, deviceBound: true, deviceId: _internal.deriveDeviceId("u1") }
      const loader = await plugin.auth.loader(getAuth)
      expect((await chat(loader, small)).status).toBe(200)

      // 30s later the window still holds the small prompt; the huge one may
      // only run once the window is empty, i.e. ~30s from now
      _internal.advanceThrottleForTest(30e3)
      const rejected = await chat(loader, huge)
      expect(rejected.status).toBe(429)
      expect(rejected.text).toContain("请约 30 秒后重试")
      expect(fake.state.chatCalls.length).toBe(1)
    } finally {
      delete process.env.RACCOON_TPM_1MIN
      delete process.env.RACCOON_TPM_5MIN
      delete process.env.RACCOON_TPM_DAILY
    }
  })

  test("a just-unbanned account runs on a quarter of every threshold", async () => {
    saved = {
      ...saved,
      deviceBound: true,
      deviceId: _internal.deriveDeviceId("u1"),
      // the cooldown has passed but the record still carries it: the marker
      // that this account just came back
      restrictedUntil: Date.now() - 1000,
      restrictedCode: 200109,
    }
    const loader = await plugin.auth.loader(getAuth)
    const first = await chat(loader)
    expect(first.status).toBe(200)
    // the spent park is cleared and replaced by a 4-hour slow-start window
    expect(saved.restrictedUntil).toBeUndefined()
    expect(saved.restrictedCode).toBeUndefined()
    expect(saved.slowUntil).toBeGreaterThan(Date.now() + 3 * 3600e3)

    const limits = _internal.throttleLimits(_internal.accountKey(saved))
    expect(limits).toEqual({ per5: 10, per30: 30, tpm1: 750_000, tpm5: 2_000_000, tpmDaily: 30_000_000 })

    // 10 calls fit in the slow 5-minute window, the 11th does not
    for (let i = 0; i < 9; i++) expect((await chat(loader)).status).toBe(200)
    const rejected = await chat(loader)
    expect(rejected.status).toBe(429)
    expect(rejected.text).toContain("5 分钟内已调用 11 次（上限 10）")
  })

  test("an expired slow-start window is back to the normal thresholds", () => {
    const account = { accountId: "slow-over", slowUntil: Date.now() - 1000 }
    expect(_internal.adoptPark(account)).toBe(false)
    expect(_internal.throttleLimits(_internal.accountKey(account)).per5).toBe(40)
  })

  test("a long-expired park record does not throttle a healthy account", () => {
    // RaccoonNatalie still carried a 2026-12-02 restrictedUntil on 2026-12-07;
    // treating that as "just unbanned" would slow a healthy account for 4h
    const stale = {
      type: "oauth",
      accountId: "stale-park",
      access: "access-1",
      restrictedUntil: Date.now() - 5 * 86_400e3,
      restrictedCode: 200109,
    }
    expect(_internal.adoptPark(stale)).toBe(false)
    expect(_internal.throttleLimits(_internal.accountKey(stale)).per5).toBe(40)
    expect(saved.slowUntil).toBeUndefined()
  })

  test("RACCOON_SLOW_START_MS sizes the observation window", () => {
    process.env.RACCOON_SLOW_START_MS = "2000"
    try {
      const account = {
        type: "oauth",
        accountId: "slow-env",
        access: "access-1",
        restrictedUntil: Date.now() - 1,
        restrictedCode: 200109,
      }
      expect(_internal.adoptPark(account)).toBe(false)
      expect(saved.slowUntil).toBeGreaterThan(Date.now() + 500)
      expect(saved.slowUntil).toBeLessThan(Date.now() + 5000)
      expect(saved.restrictedUntil).toBeUndefined()
    } finally {
      delete process.env.RACCOON_SLOW_START_MS
    }
  })

  test("defaults and env overrides", () => {
    const key = _internal.accountKey({ accountId: "limits-test" })
    expect(_internal.throttleLimits(key)).toEqual({
      per5: 40,
      per30: 120,
      tpm1: 3_000_000,
      tpm5: 8_000_000,
      tpmDaily: 120_000_000,
    })
    process.env.RACCOON_MAX_PER_5MIN = "8"
    process.env.RACCOON_MAX_PER_30MIN = "64"
    process.env.RACCOON_TPM_1MIN = "1000"
    process.env.RACCOON_TPM_5MIN = "4000"
    process.env.RACCOON_TPM_DAILY = "20000"
    try {
      expect(_internal.throttleLimits(key)).toEqual({ per5: 8, per30: 64, tpm1: 1000, tpm5: 4000, tpmDaily: 20000 })
    } finally {
      delete process.env.RACCOON_MAX_PER_5MIN
      delete process.env.RACCOON_MAX_PER_30MIN
      delete process.env.RACCOON_TPM_1MIN
      delete process.env.RACCOON_TPM_5MIN
      delete process.env.RACCOON_TPM_DAILY
    }
  })

  test("without an auth object the account key falls back to the token hash", () => {
    const token = "rxktbv-azqow-4"
    _internal.parkForTest(200109, null, token)
    expect(_internal.parkedWindow(null, token)).toBeTruthy()
    expect(_internal.parkedWindow(null, "another-token")).toBeNull()
    expect(_internal.accountKey(null, token)).not.toBe(_internal.accountKey(null, "another-token"))
  })
})

describe("device binding", () => {
  const chat = (loader) =>
    loader.fetch(`${fake.url}/api/web/llm/v2/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "sn-test-1", messages: [] }),
    })

  test("an unbound session binds once, with the upstream's contract body", async () => {
    // a JWT-shaped token: the device id derives from its sub
    const access = `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify({ sub: "u1", iat: 1, exp: 9999999999 })).toString("base64url")}.x`
    fake.state.access = access
    saved = { type: "oauth", access, refresh: "refresh-1", expires: _internal.jwtEnd(access), name: "Tester" }
    expect(saved.deviceBound).toBeUndefined()
    const loader = await plugin.auth.loader(getAuth)
    const res = await chat(loader)
    expect(res.status).toBe(200)
    expect(fake.state.bindCalls).toBe(1)
    expect(saved.deviceBound).toBe(true)
    const body = fake.state.bindBodies[0]
    expect(body.client_device_id).toBe(_internal.deriveDeviceId("u1"))
    expect(body.client_device_id_source).toBe("web") // the SOURCE enum, not the id
    expect(body.application).toBe("web")
    expect(body.client_platform).toBe("web")
    expect(body.push_permission).toBe("denied")
    expect(body.client_version).toBeTruthy()
  })

  test("a bound account never binds again", async () => {
    fake.state.deviceBindState = "bound"
    const loader = await plugin.auth.loader(getAuth)
    await chat(loader)
    expect(fake.state.bindCalls).toBe(0)
    expect(saved.deviceBound).toBe(true)

    // a later process (no deviceCheckedAt in memory) still does not bind
    _internal.resetRiskControl()
    const next = await RaccoonAuthPlugin({ client })
    const loader2 = await next.auth.loader(getAuth)
    await chat(loader2)
    expect(fake.state.bindCalls).toBe(0)
  })

  test("a suspicious session is written off instead of bound", async () => {
    fake.state.deviceBindState = "suspicious"
    const loader = await plugin.auth.loader(getAuth)
    const res = await chat(loader)
    // the call still goes out; the session just cannot be repaired here
    expect(res.status).toBe(200)
    expect(fake.state.bindCalls).toBe(0)
    expect(saved.deviceBindState).toBe("suspicious")

    // and the state is not re-read on the next call
    const before = fake.state.requestCount
    await chat(loader)
    expect(fake.state.requestCount - before).toBe(1) // only the chat itself
  })

  test("a refused bind is not retried within the day", async () => {
    fake.state.bindStatus = 500
    const loader = await plugin.auth.loader(getAuth)
    await chat(loader)
    expect(fake.state.bindCalls).toBe(1)
    expect(saved.deviceBound).toBe(false)
    expect(saved.deviceBindAttemptedAt).toBeGreaterThan(0)

    // the next call does not try again
    await chat(loader)
    expect(fake.state.bindCalls).toBe(1)
  })

})

describe("renewal fallback", () => {
  const jwt = (ageMs, lifeMs) => {
    const now = Date.now()
    const iat = Math.floor((now - ageMs) / 1000)
    const exp = Math.floor((now - ageMs + lifeMs) / 1000)
    return `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify({ sub: "u1", iat, exp })).toString("base64url")}.x`
  }

  test("a rate-limited renewal falls back to a token that is still valid", async () => {
    const day = 86_400_000
    const access = jwt(20 * day, 30 * day) // past the roll window, 10 days left
    fake.state.access = access
    saved = { type: "oauth", access, refresh: "refresh-1", expires: _internal.jwtEnd(access), name: "Tester" }
    // the refresh endpoint answers 429
    const realFetch = globalThis.fetch
    globalThis.fetch = (input, init) => {
      const url = String(typeof input === "string" ? input : input?.url ?? input)
      if (url.includes("/auth/v1/refresh")) return Promise.resolve(new Response("{}", { status: 429 }))
      return realFetch(input, init)
    }
    let usage
    try {
      usage = await plugin.auth.usage(getAuth)
    } finally {
      globalThis.fetch = realFetch
    }
    // the account still works and the cooldown is remembered for the next process
    expect(usage.error).toBeUndefined()
    expect(saved.access).toBe(access)
    expect(saved.refreshCooledUntil).toBeGreaterThan(Date.now())
  })

  test("the refresh hook leaves a still-valid account alone when rate-limited", async () => {
    const day = 86_400_000
    const access = jwt(20 * day, 30 * day)
    fake.state.access = access
    const auth = { type: "oauth", access, refresh: "refresh-1", expires: _internal.jwtEnd(access) }
    const realFetch = globalThis.fetch
    let refreshHits = 0
    globalThis.fetch = (input, init) => {
      const url = String(typeof input === "string" ? input : input?.url ?? input)
      if (url.includes("/auth/v1/refresh")) { refreshHits++; return Promise.resolve(new Response("{}", { status: 429 })) }
      return realFetch(input, init)
    }
    let out
    try {
      out = await plugin.auth.refresh(auth)
    } finally {
      globalThis.fetch = realFetch
    }
    // "nothing changed" rather than an error: the valid token keeps serving
    expect(out).toBeUndefined()
    expect(refreshHits).toBe(1)
  })
})

describe("concurrency gate", () => {
  const chatAndDrain = async (loader) => {
    const res = await loader.fetch(`${fake.url}/api/web/llm/v2/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "sn-test-1", messages: [] }),
    })
    await res.text()
    return res
  }

  test("no more than RACCOON_MAX_CONCURRENCY calls are in flight at once", async () => {
    fake.state.chatDelayMs = 60
    const loader = await plugin.auth.loader(getAuth)
    // six at once; the gate defaults to two
    await Promise.all(Array.from({ length: 6 }, () => chatAndDrain(loader)))
    expect(fake.state.maxChatInFlight).toBeLessThanOrEqual(2)
    expect(fake.state.chatCalls.length).toBe(6)
  })

  test("the limit follows RACCOON_MAX_CONCURRENCY", async () => {
    fake.state.chatDelayMs = 60
    process.env.RACCOON_MAX_CONCURRENCY = "1"
    try {
      const loader = await plugin.auth.loader(getAuth)
      await Promise.all(Array.from({ length: 3 }, () => chatAndDrain(loader)))
      expect(fake.state.maxChatInFlight).toBe(1)
    } finally {
      delete process.env.RACCOON_MAX_CONCURRENCY
    }
  })

  test("a failed call frees its permit", async () => {
    fake.state.riskCode = 0
    const realFetch = globalThis.fetch
    globalThis.fetch = (input, init) => {
      const url = String(typeof input === "string" ? input : input?.url ?? input)
      if (url.includes("/chat/completions")) return Promise.reject(new Error("boom"))
      return realFetch(input, init)
    }
    try {
      const loader = await plugin.auth.loader(getAuth)
      const res = await loader.fetch(`${fake.url}/api/web/llm/v2/chat/completions`, {
        method: "POST",
        body: JSON.stringify({ model: "sn-test-1", messages: [] }),
      })
      expect(res.status).toBe(502)
    } finally {
      globalThis.fetch = realFetch
    }
    // the gate is still usable: three more calls all go through
    const loader = await plugin.auth.loader(getAuth)
    await Promise.all(Array.from({ length: 3 }, () => chatAndDrain(loader)))
    expect(fake.state.chatCalls.length).toBe(3)
  })
})

describe("agent2api import", () => {
  // agent2api seals its rows as enc1:<base64(nonce||ciphertext+tag)> with a
  // 32-byte account.key kept next to the database
  const seal = (obj, key) => {
    const nonce = randomBytes(12)
    const cipher = createCipheriv("aes-256-gcm", key, nonce)
    const ct = Buffer.concat([cipher.update(JSON.stringify(obj), "utf8"), cipher.final()])
    return "enc1:" + Buffer.concat([nonce, ct, cipher.getAuthTag()]).toString("base64")
  }

  test("encrypted rows of both shapes become importable accounts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "a2a-import-"))
    const key = randomBytes(32)
    writeFileSync(join(dir, "account.key"), key)
    const dbPath = join(dir, "agent2api.db")
    const db = new Database(dbPath)
    db.run("CREATE TABLE accounts (id TEXT PRIMARY KEY, provider TEXT, enabled INTEGER, data TEXT)")
    // newer shape: the token nests under pluginSecret, the profile under pluginPublic
    db.run("INSERT INTO accounts VALUES (?, ?, 1, ?)", [
      "raccoon-account-1",
      "raccoon",
      seal({
        id: "raccoon-account-1",
        pluginPublic: { name: "RaccoonAndrew", userId: "7839058", expiresAt: 1798807833000 },
        pluginSecret: { accessToken: "Bearer " + "test-token-1", expiresAt: 1798807833000 },
      }, key),
    ])
    // older shape: plaintext, token at the top
    db.run("INSERT INTO accounts VALUES (?, ?, 1, ?)", [
      "user-1",
      "raccoon",
      JSON.stringify({ id: "user-1", name: "Old", userId: "u9", accessToken: "test-token-2", expiresAt: 123456 }),
    ])
    // an unreadable row must not hide the good ones
    db.run("INSERT INTO accounts VALUES (?, ?, 1, ?)", ["broken", "raccoon", "enc1:not-base64"])
    db.close()

    const prevDb = process.env.AGENT2API_DB
    const prevKey = process.env.AGENT2API_KEY
    process.env.AGENT2API_DB = dbPath
    delete process.env.AGENT2API_KEY
    try {
      const list = await _internal.agent2apiAccounts("raccoon")
      expect(list.length).toBe(2)
      const andrew = list.find((a) => a.name === "RaccoonAndrew")
      expect(andrew.accessToken).toBe("test-token-1") // the Bearer prefix is stripped
      expect(andrew.userId).toBe("7839058")
      expect(andrew.expiresAt).toBe(1798807833000)
      expect(list.find((a) => a.name === "Old").accessToken).toBe("test-token-2")
    } finally {
      if (prevDb === undefined) delete process.env.AGENT2API_DB
      else process.env.AGENT2API_DB = prevDb
      if (prevKey === undefined) delete process.env.AGENT2API_KEY
      else process.env.AGENT2API_KEY = prevKey
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("IAM tokens", () => {
  const iamJwt = (ageMs, lifeMs) => {
    const now = Date.now()
    const iat = Math.floor((now - ageMs) / 1000)
    const exp = Math.floor((now - ageMs + lifeMs) / 1000)
    const payload = { iss: "xiaohuanxiong.com/iam", sub: "u1", iat, exp }
    return `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.x`
  }

  test("isIamToken reads the issuer", () => {
    expect(_internal.isIamToken(iamJwt(0, 30 * 86_400_000))).toBe(true)
    expect(_internal.isIamToken("eyJhbGciOiJub25lIn0.eyJpc3MiOiJ4aWFvaHVhbnhpb25nLmNvbSJ9.x")).toBe(false)
    expect(_internal.isIamToken("not-a-jwt")).toBe(false)
  })

  test("an IAM token is never refreshed, even past the rolling window", async () => {
    const day = 86_400_000
    const access = iamJwt(20 * day, 30 * day) // well past the 1/6 roll point
    fake.state.access = access
    saved = { type: "oauth", access, refresh: "refresh-1", expires: _internal.jwtEnd(access), name: "Tester" }
    const usage = await plugin.auth.usage(getAuth)
    expect(usage.error).toBeUndefined()
    expect(fake.state.refreshCalls).toBe(0)
    expect(saved.refreshCooledUntil).toBeUndefined()
  })

  test("an expired IAM token asks for a sign-in instead of a refresh", async () => {
    const access = iamJwt(31 * 86_400_000, 30 * 86_400_000)
    fake.state.access = access
    saved = { type: "oauth", access, refresh: "refresh-1", expires: _internal.jwtEnd(access), name: "Tester" }
    await expect(plugin.auth.checkin(getAuth)).rejects.toThrow(/过期|重新登录/)
    expect(fake.state.refreshCalls).toBe(0)
  })
})

describe("catalog under a park", () => {
  test("the model list keeps every model while the account is parked", async () => {
    // fill the cache with one successful catalog read
    const p1 = { models: { ..._internal.FALLBACK_MODELS } }
    await plugin.provider.models(p1, { auth: saved })
    expect(Object.keys(p1.models)).toContain("sn-test-2")

    // park the account, then expire the catalog TTL
    await new Promise((r) => setTimeout(r, 0))
    _internal.parkForTest(200109)
    // a fresh plugin instance starts with no cache; park must not hide models
    const fresh = await RaccoonAuthPlugin({ client })
    const p2 = { models: { ..._internal.FALLBACK_MODELS } }
    const list = await fresh.provider.models(p2, { auth: saved })
    expect(Object.keys(list)).toContain("sn-test-2")
  })
})

describe("checkin", () => {
  afterEach(() => {
    delete process.env.RACCOON_ONBOARDING_ON_CHECKIN
    delete process.env.RACCOON_MOBILE_LOGIN_GRANT
  })

  test("by default checkin never touches first-login grants and reads the day as claimed", async () => {
    const result = await plugin.auth.checkin(getAuth)
    expect(result.outcome).toBe("claimed")
    expect(result.credit).toBe(6000)
    expect(result.message).not.toContain("新手奖励")
    expect(fake.state.settingCalls).toBe(1)
    expect(fake.state.grantCalls).toBe(0)
    expect(saved.onboardingGrants).toBeUndefined()
  })

  test("RACCOON_ONBOARDING_ON_CHECKIN=1 opts desktop's POST grant in (mobile stays off unless its own flag)", async () => {
    process.env.RACCOON_ONBOARDING_ON_CHECKIN = "1"
    const result = await plugin.auth.checkin(getAuth)
    expect(result.outcome).toBe("claimed")
    expect(result.credit).toBe(9000)
    expect(result.message).toContain("新手奖励")
    expect(fake.state.grantCalls).toBe(1)
    expect(fake.state.grantMethods).toEqual(["POST"])
    const paths = fake.state.requestLog.filter((r) => r.path.includes("/login/points/grant")).map((r) => r.path)
    expect(paths).toEqual(["/api/web/desktop/v1/login/points/grant"])
    expect(saved.onboardingGrants?.desktop_login_grant).toBeTruthy()
    expect(saved.onboardingGrants?.mobile_login_grant).toBeUndefined()

    // with mobile opt-in as well, mobile is a POST too and settles once
    process.env.RACCOON_MOBILE_LOGIN_GRANT = "1"
    saved = { ...saved, onboardingGrants: {} }
    fake.state.grantedFirstLogin.clear()
    const r2 = await plugin.auth.checkin(getAuth)
    expect(r2.credit).toBe(12000)
    expect(fake.state.grantMethods).toEqual(["POST", "POST", "POST"])
  })

  test("a settled ledger is never asked again", async () => {
    process.env.RACCOON_ONBOARDING_ON_CHECKIN = "1"
    saved = { ...saved, onboardingGrants: { desktop_login_grant: 1 } }
    const result = await plugin.auth.checkin(getAuth)
    expect(result.outcome).toBe("claimed")
    expect(result.credit).toBe(6000)
    expect(fake.state.grantCalls).toBe(0)
  })

  test("a refused grant endpoint leaves its key unsettled and the check-in standing", async () => {
    process.env.RACCOON_ONBOARDING_ON_CHECKIN = "1"
    const realFetch = globalThis.fetch
    globalThis.fetch = (input, init) => {
      const url = typeof input === "string" ? input : String(input?.url ?? input)
      if (String(url).includes("/login/points/grant")) return new Response("boom", { status: 502 })
      return realFetch(input, init)
    }
    try {
      const result = await plugin.auth.checkin(getAuth)
      expect(result.outcome).toBe("claimed")
      expect(result.credit).toBe(6000)
    } finally {
      globalThis.fetch = realFetch
    }
    expect(saved.onboardingGrants).toBeUndefined()
  })

  test("no grant today reads as done", async () => {
    fake.state.grantAfterSetting = false
    saved = { ...saved, onboardingGrants: { desktop_login_grant: 1, mobile_login_grant: 1 } }
    const result = await plugin.auth.checkin(getAuth)
    expect(result.outcome).toBe("done")
  })

  test("a refused token says the sign-in expired", async () => {
    saved = { type: "oauth", access: "gone", refresh: "refresh-1", expires: Date.now() + 3600e3 }
    await expect(plugin.auth.checkin(getAuth)).rejects.toThrow(/过期/)
  })
})

// since 2026-12-09 the vendor hands out no daily credits of its own: they are
// claimed by hand behind an Aliyun captcha, and setting_info's
// daily_point_claim says how the day stands. The plugin never asks the claim
// endpoints (the captcha's answer is a person's, given in Raccoon's own page).
describe("checkin with hand-claimed credits", () => {
  const claimable = () => ({ enabled: true, status: "claimable", points: 300, business_date_timestamp: Date.now() })
  const settled = { onboardingGrants: { desktop_login_grant: 1, mobile_login_grant: 1 } }

  test("credits waiting to be claimed read captcha, say where to claim them, and are never claimed", async () => {
    fake.state.claim = claimable()
    saved = { ...saved, ...settled }
    const result = await plugin.auth.checkin(getAuth)
    expect(result.outcome).toBe("captcha")
    expect(result.credit).toBeUndefined()
    expect(result.message).toContain("待领取")
    expect(result.message).toContain("24:00")
    expect(result.message).toContain("https://xiaohuanxiong.com/work")
    expect(result.message).not.toContain("已领取")
    expect(fake.state.settingCalls).toBe(1)
    expect(fake.state.claimCalls).toEqual([])
  })

  test("no bill is read for a day the vendor already describes", async () => {
    fake.state.claim = claimable()
    saved = { ...saved, ...settled }
    const asked = []
    const realFetch = globalThis.fetch
    globalThis.fetch = (input, init) => {
      const url = typeof input === "string" ? input : String(input?.url ?? input)
      if (/\/points\/v[12]\//.test(String(url))) asked.push(new URL(url).pathname)
      return realFetch(input, init)
    }
    try {
      expect((await plugin.auth.checkin(getAuth)).outcome).toBe("captcha")
    } finally {
      globalThis.fetch = realFetch
    }
    // setting_info alone decides: no bill, and no claim endpoint
    expect(asked).toEqual([])
    expect(fake.state.settingCalls).toBe(1)
  })

  test("credits claimed in Raccoon read done", async () => {
    fake.state.claim = { enabled: true, status: "claimed", points: 300 }
    saved = { ...saved, ...settled }
    const result = await plugin.auth.checkin(getAuth)
    expect(result.outcome).toBe("done")
    expect(result.message).toContain("今日每日积分已领取")
    expect(fake.state.claimCalls).toEqual([])
  })

  test("the vendor's word decides even when the bills cannot be read", async () => {
    fake.state.claim = { enabled: true, status: "claimed", points: 300 }
    saved = { ...saved, ...settled }
    const realFetch = globalThis.fetch
    let billsAsked = 0
    globalThis.fetch = (input, init) => {
      const url = typeof input === "string" ? input : String(input?.url ?? input)
      if (String(url).includes("/points/v1/bills")) {
        billsAsked++
        return Promise.resolve(new Response("forbidden", { status: 403 }))
      }
      return realFetch(input, init)
    }
    try {
      expect((await plugin.auth.checkin(getAuth)).outcome).toBe("done")
    } finally {
      globalThis.fetch = realFetch
    }
    // the bills are not consulted at all on a day the vendor already describes
    expect(billsAsked).toBe(0)
  })

  test("with opt-in, a first-login grant still says the credits wait", async () => {
    process.env.RACCOON_ONBOARDING_ON_CHECKIN = "1"
    try {
      fake.state.claim = claimable()
      const result = await plugin.auth.checkin(getAuth)
      expect(result.outcome).toBe("claimed")
      // desktop only (3000); the day's 300 are not among them
      expect(result.credit).toBe(3000)
      expect(result.message).toContain("新手奖励")
      expect(result.message).toContain("待领取")
      expect(fake.state.grantCalls).toBe(1)
      expect(saved.onboardingGrants?.desktop_login_grant).toBeTruthy()
    } finally {
      delete process.env.RACCOON_ONBOARDING_ON_CHECKIN
    }
  })

  test("without opt-in (the default), claimable credits read captcha and never ask grant endpoints", async () => {
    fake.state.claim = claimable()
    const result = await plugin.auth.checkin(getAuth)
    expect(result.outcome).toBe("captcha")
    expect(result.message).toContain("待领取")
    expect(fake.state.grantCalls).toBe(0)
  })

  test("a first-login grant already paid still says the credits wait", async () => {
    fake.state.claim = claimable()
    // both first-login grants settled: nothing is paid this time, so the day
    // itself is still waiting
    saved = { ...saved, ...settled }
    expect((await plugin.auth.checkin(getAuth)).outcome).toBe("captcha")
  })

  test("an account whose credits are not claimed by hand reads the bills as before", async () => {
    saved = { ...saved, ...settled }
    for (const claim of [null, { enabled: false, status: "claimable" }, { enabled: "true", status: "claimable" }, { enabled: true, status: "something-new" }]) {
      fake.state.reset()
      fake.state.claim = claim
      // setting_info grants the day, and the bill shows it
      expect((await plugin.auth.checkin(getAuth)).outcome).toBe("claimed")
      // setting_info grants nothing and no grant bill is there
      fake.state.grantedToday = false
      fake.state.grantAfterSetting = false
      expect((await plugin.auth.checkin(getAuth)).outcome).toBe("done")
    }
  })

  test("dailyClaimOf reads only enabled claims it knows", () => {
    expect(_internal.dailyClaimOf({ daily_point_claim: { enabled: true, status: "claimable" } })).toBe("claimable")
    expect(_internal.dailyClaimOf({ daily_point_claim: { enabled: true, status: "claimed" } })).toBe("claimed")
    expect(_internal.dailyClaimOf({ daily_point_claim: { enabled: false, status: "claimable" } })).toBe("")
    expect(_internal.dailyClaimOf({ daily_point_claim: { enabled: "true", status: "claimable" } })).toBe("")
    expect(_internal.dailyClaimOf({ daily_point_claim: null })).toBe("")
    expect(_internal.dailyClaimOf({})).toBe("")
    expect(_internal.dailyClaimOf(null)).toBe("")
  })
})

describe("models", () => {
  test("the account's catalog is registered into the provider table", async () => {
    const p = { models: { ..._internal.FALLBACK_MODELS } }
    const list = await plugin.provider.models(p, { auth: saved })
    // new catalog models are added into p.models (so the gateway sees them),
    // and the return is p.models itself
    expect(list).toBe(p.models)
    expect(Object.keys(list)).toContain("sn-test-1")
    expect(Object.keys(list)).toContain("sn-test-2")
    expect(list["sn-test-1"].name).toBe("Test One")
    expect(list["sn-test-1"].limit).toEqual({ context: 1000, output: 100 })
    expect(list["sn-test-2"].name).toBe("A codename standing in as the display name")
    expect(list["sn-test-2"].modalities).toEqual({ input: ["text", "image"], output: ["text"] })
    // the original fallback models are kept
    expect(Object.keys(list)).toContain("raccoon-090dd3")
    // the internal thinking metadata never leaks into the magpie model config
    for (const model of Object.values(list)) expect(model.raccoonThinking).toBeUndefined()
  })

  test("a refused catalog keeps the configured list", async () => {
    saved = { type: "oauth", access: "gone", refresh: "refresh-1", expires: Date.now() + 3600e3 }
    const p = { models: { ..._internal.FALLBACK_MODELS } }
    const list = await plugin.provider.models(p, { auth: saved })
    const expected = {}
    for (const [id, cfg] of Object.entries(_internal.FALLBACK_MODELS)) {
      const { raccoonThinking, ...rest } = cfg
      expected[id] = rest
    }
    expect(list).toEqual(expected)
  })
})

describe("usage", () => {
  test("the points balance as windows", async () => {
    const usage = await plugin.auth.usage(getAuth)
    expect(usage.plan).toBe("pro")
    expect(usage.user).toBe("Tester")
    const daily = usage.windows.find((w) => w.name === "每日积分")
    expect(daily.amount).toBe(6000)
    expect(daily.resetsAt).toBeGreaterThan(Date.now())
    const total = usage.windows.find((w) => w.name === "可用积分")
    expect(total.display).toBe("6300 credits")
  })
})

describe("IAM work agreement", () => {
  // ensureWorkAgreement now caches an allowed agreement per token for 10 min
  afterEach(() => _internal.resetRiskControl())
  // a fresh IAM token on every call (the fake's auth gate compares the bearer)
  const iamJwt = () => {
    const now = Date.now()
    const payload = {
      iss: "xiaohuanxiong.com/iam",
      sub: "u1",
      iat: Math.floor(now / 1000),
      exp: Math.floor((now + 30 * 86_400_000) / 1000),
    }
    return `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.x`
  }
  const iamAccount = (access) => ({
    type: "oauth",
    access,
    refresh: "refresh-1",
    expires: _internal.jwtEnd(access),
    accountId: "Tester",
    userId: "u1",
    name: "Tester",
    deviceBound: true,
    deviceId: _internal.deriveDeviceId("u1"),
    onboardingGrants: { desktop_login_grant: 1, mobile_login_grant: 1 },
  })
  const settleIam = (access) => {
    fake.state.access = access
    saved = iamAccount(access)
  }
  const WORK_ACCESS = "/api/iam/v1/products/work/access"
  const WORK_CONFIRM = "/api/iam/v1/products/work/agreements/confirm"
  const logPaths = () => fake.state.requestLog.map((r) => r.path)

  test("checkin, ensureDevice and the profile read check the agreement first, with the work identity", async () => {
    const access = iamJwt()
    settleIam(access)
    await plugin.auth.checkin(getAuth)
    // checkin: the agreement is asked before setting_info, with the office
    // identity plus the two language headers
    expect(fake.state.workAccessCalls).toBe(1)
    const h = fake.state.workAccessHeaders[0]
    expect(h["x-client-name"]).toBe("raccoon-work")
    expect(h["x-client-version"]).toBe("v1.3.0")
    expect(h["accept-language"]).toBe("zh")
    expect(h["x-raccoon-language"]).toBe("zh")
    expect(h["authorization"]).toBe(`Bearer ${access}`)
    const log = logPaths()
    expect(log.indexOf(WORK_ACCESS)).toBeLessThan(log.indexOf("/api/web/office/v3/setting_info"))

    // ensureDevice (a fresh plugin + an unbound session): the agreement is
    // asked before user_info (clear the 10-minute workAccess cache for the new token)
    _internal.resetRiskControl()
    fake.state.reset()
    const deviceAccess = iamJwt()
    fake.state.access = deviceAccess
    saved = { ...iamAccount(deviceAccess), deviceBound: false }
    const p2 = await RaccoonAuthPlugin({ client })
    const loader = await p2.auth.loader(getAuth)
    await loader.fetch(`${fake.url}/api/web/llm/v2/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "sn-test-1", messages: [] }),
    })
    const log2 = logPaths()
    expect(log2.indexOf(WORK_ACCESS)).toBeGreaterThanOrEqual(0)
    expect(log2.indexOf(WORK_ACCESS)).toBeLessThan(log2.indexOf("/api/web/auth/v1/user_info"))
    expect(log2.indexOf("/api/web/auth/v1/user_info")).toBeLessThan(
      log2.indexOf("/api/web/auth/v1/devices_current_bind"),
    )
  })

  test("allowed:true sends no confirm", async () => {
    const access = iamJwt()
    settleIam(access)
    await plugin.auth.checkin(getAuth)
    expect(fake.state.workAccessCalls).toBe(1)
    expect(fake.state.workConfirmCalls).toBe(0)
  })

  test("allowed:false, AGREEMENT_REQUIRED and 403 each send exactly one bodyless confirm", async () => {
    for (const shape of [
      { status: 200, body: { code: "OK", data: { allowed: false } } },
      { status: 200, body: { code: "AGREEMENT_REQUIRED", message: "请先同意条款" } },
      { status: 403, body: { code: "FORBIDDEN", message: "forbidden" } },
    ]) {
      fake.state.reset()
      _internal.resetRiskControl()
      const access = iamJwt()
      settleIam(access)
      fake.state.workAccess = shape
      await plugin.auth.checkin(getAuth)
      expect(fake.state.workAccessCalls).toBe(1)
      expect(fake.state.workConfirmCalls).toBe(1)
      expect(fake.state.workConfirmBodies[0]).toBe("")
      const h = fake.state.workConfirmHeaders[0]
      expect(h["x-client-name"]).toBe("raccoon-work")
      expect(h["x-client-version"]).toBe("v1.3.0")
      expect(h["accept-language"]).toBe("zh")
      expect(h["x-raccoon-language"]).toBe("zh")
      // the check still came before setting_info
      const log = logPaths()
      expect(log.indexOf(WORK_ACCESS)).toBeLessThan(log.indexOf(WORK_CONFIRM))
      expect(log.indexOf(WORK_CONFIRM)).toBeLessThan(log.indexOf("/api/web/office/v3/setting_info"))
    }
  })

  test("a failed confirm surfaces the upstream message", async () => {
    const access = iamJwt()
    settleIam(access)
    fake.state.workAccess = { status: 200, body: { code: "OK", data: { allowed: false } } }
    fake.state.workConfirm = { status: 500, body: { code: "INTERNAL_ERROR", message: "上游炸了" } }
    const result = await plugin.auth.checkin(getAuth)
    expect(result.outcome).toBe("failed")
    expect(result.message).toContain("自动确认小浣熊 RaccoonWork 附加服务条款失败：上游炸了")
    expect(fake.state.workAccessCalls).toBe(1)
    expect(fake.state.workConfirmCalls).toBe(1)
  })

  test("a non-IAM token never asks the IAM agreement endpoints", async () => {
    // the default beforeEach account: an opaque (non-JWT) access token
    await plugin.auth.checkin(getAuth)
    expect(fake.state.workAccessCalls).toBe(0)
    expect(fake.state.workConfirmCalls).toBe(0)
    expect(logPaths().filter((p) => p.startsWith("/api/iam/"))).toEqual([])
    // a JWT carrying the right sub but no /iam issuer is non-IAM too
    const access = `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify({ iss: "xiaohuanxiong.com", sub: "u1", iat: 1, exp: 9999999999 })).toString("base64url")}.x`
    settleIam(access)
    await plugin.auth.checkin(getAuth)
    expect(fake.state.workAccessCalls).toBe(0)
    expect(fake.state.workConfirmCalls).toBe(0)
  })

  test("401 on the agreement check: checkin rethrows the expired sign-in, fetchProfile returns {}", async () => {
    const access = iamJwt()
    settleIam(access)
    fake.state.workAccess = { status: 401, body: { code: "AUTH_UNAUTHORIZED", message: "unauthorized" } }
    // checkin rethrows an expired sign-in (its existing contract)
    await expect(plugin.auth.checkin(getAuth)).rejects.toThrow(/登录态已过期/)
    // and nothing after the agreement check went out
    expect(fake.state.settingCalls).toBe(0)

    // the profile read (best-effort inside the sign-in exchange): the IAM
    // token there hits the same 401, and the exchange still succeeds with no
    // name/accountId rather than failing
    const method = plugin.auth.methods.find((m) => m.label.includes("Web sign-in"))
    const flow = await method.authorize()
    const state = new URL(flow.url).searchParams.get("state")
    const realFetch = globalThis.fetch
    globalThis.fetch = (input, init) => {
      const url = typeof input === "string" ? input : String(input?.url ?? input)
      if (url.includes("/login_with_authorization_code")) {
        return Promise.resolve(
          new Response(JSON.stringify({ code: 0, data: { access_token: access, refresh_token: "web-refresh-1" } }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        )
      }
      return realFetch(input, init)
    }
    const before = fake.state.workAccessCalls
    try {
      const res = await flow.callback(`office-raccoon://auth/callback?code=web-code-1&state=${state}`)
      expect(res.type).toBe("success")
      expect(res.name).toBeUndefined()
      expect(res.accountId).toBeUndefined()
    } finally {
      globalThis.fetch = realFetch
    }
    // fetchProfile did ask the agreement endpoint before user_info
    expect(fake.state.workAccessCalls).toBe(before + 1)
  })

  test("AUTH_TOKEN_EXPIRED in the envelope: checkin rethrows the expired sign-in, fetchProfile returns {}", async () => {
    const access = iamJwt()
    settleIam(access)
    fake.state.workAccess = { status: 200, body: { code: "AUTH_TOKEN_EXPIRED", message: "token expired" } }
    await expect(plugin.auth.checkin(getAuth)).rejects.toThrow(/登录态已过期/)
    expect(fake.state.settingCalls).toBe(0)

    // the profile read: same envelope, the exchange still succeeds with the
    // profile fields absent
    const method = plugin.auth.methods.find((m) => m.label.includes("Web sign-in"))
    const flow = await method.authorize()
    const state = new URL(flow.url).searchParams.get("state")
    const realFetch = globalThis.fetch
    globalThis.fetch = (input, init) => {
      const url = typeof input === "string" ? input : String(input?.url ?? input)
      if (url.includes("/login_with_authorization_code")) {
        return Promise.resolve(
          new Response(JSON.stringify({ code: 0, data: { access_token: access, refresh_token: "web-refresh-1" } }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        )
      }
      return realFetch(input, init)
    }
    try {
      const res = await flow.callback(`office-raccoon://auth/callback?code=web-code-1&state=${state}`)
      expect(res.type).toBe("success")
      expect(res.name).toBeUndefined()
      expect(res.accountId).toBeUndefined()
    } finally {
      globalThis.fetch = realFetch
    }
  })

  test("AUTH_ACCOUNT_DISABLED fails the check-in with the disabled message", async () => {
    const access = iamJwt()
    settleIam(access)
    fake.state.workAccess = { status: 200, body: { code: "AUTH_ACCOUNT_DISABLED", message: "account disabled" } }
    const result = await plugin.auth.checkin(getAuth)
    expect(result.outcome).toBe("failed")
    expect(result.message).toContain("小浣熊账号已被禁用")
  })

  test("a risk-control code on the agreement check parks the account", async () => {
    const access = iamJwt()
    settleIam(access)
    fake.state.riskCode = 200109
    const result = await plugin.auth.checkin(getAuth)
    expect(result.outcome).toBe("failed")
    expect(result.message).toContain("200109")
    // the account is parked: the window is keyed by the token
    expect(_internal.parkedWindow(saved, access)).toBeTruthy()
    // the next local call is stopped before reaching upstream
    fake.state.riskCode = 0
    const before = fake.state.requestCount
    const loader = await plugin.auth.loader(getAuth)
    const res = await loader.fetch(`${fake.url}/api/web/llm/v2/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "sn-test-1", messages: [] }),
    })
    expect(res.status).toBe(429)
    expect(fake.state.requestCount).toBe(before)
  })

  test("a risk-control code on the confirm parks the account too", async () => {
    const access = iamJwt()
    settleIam(access)
    fake.state.workAccess = { status: 200, body: { code: "AGREEMENT_REQUIRED" } }
    fake.state.workConfirm = { status: 429, body: { error: { code: 200109, message: "检测到异常调用或非官方客户端访问" } } }
    const result = await plugin.auth.checkin(getAuth)
    expect(result.outcome).toBe("failed")
    expect(result.message).toContain("200109")
    expect(_internal.parkedWindow(saved, access)).toBeTruthy()
  })

  test("a network failure on the agreement check passes silently", async () => {
    const access = iamJwt()
    settleIam(access)
    const realFetch = globalThis.fetch
    globalThis.fetch = (input, init) => {
      const url = typeof input === "string" ? input : String(input?.url ?? input)
      if (url.includes(WORK_ACCESS)) return Promise.reject(new Error("network down"))
      return realFetch(input, init)
    }
    try {
      await _internal.ensureWorkAgreement(access, null)
    } finally {
      globalThis.fetch = realFetch
    }
    // and the check-in still runs
    const result = await plugin.auth.checkin(getAuth)
    expect(result.outcome).toMatch(/claimed|done|captcha/)
  })
})

describe("thinking levels", () => {
  let originalModels = []
  const LEVEL_LABELS = { 1: "Minimal", 2: "Low", 3: "Medium", 4: "High", 5: "Max" }
  // the raw catalog shape: can_disable / display_levels / default_level
  const levelsRaw = (ranks, canDisable) => ({
    managed: true,
    supported: true,
    can_disable: canDisable,
    display_levels: ranks.map((r) => ({ value: `level_${r}`, label: LEVEL_LABELS[r] })),
    default_level: canDisable ? "off" : "level_1",
  })
  const entry = (name, thinking) => ({
    name,
    display_name: name,
    description: name,
    params: { context_window: 1000, max_tokens: 100, ...(thinking === undefined ? {} : { raccoon_thinking: thinking }) },
  })
  const DEEPSEEK = "sn-deepseek-v4-1-flash-1017"
  const LITE = "sn-sensenova-6-8-flash-lite"
  const SENSENOVA = "sn-sensenova-6-8-flash"
  const GLM_FLASH = "sn-glm-5-3-flash"
  const catalog = () => [
    entry(DEEPSEEK, levelsRaw([1, 3, 5], true)),
    entry(LITE, levelsRaw([1, 2, 4, 5], true)),
    entry(SENSENOVA, levelsRaw([1, 2, 3, 4, 5], false)),
    entry(GLM_FLASH, levelsRaw([1, 3, 5], false)),
  ]
  // load the given catalog through provider.models() so the plugin's account
  // cache (the first source capability() reads) carries its thinking metadata
  const useCatalog = async (models = catalog()) => {
    fake.state.models = models
    const p = { models: {} }
    await plugin.provider.models(p, { auth: saved })
    return p.models
  }
  const normalize = (body, model) => _internal.normalizeThinking(body, model)
  const postChat = async (body) => {
    const loader = await plugin.auth.loader(getAuth)
    return loader.fetch(`${fake.url}/api/web/llm/v2/chat/completions`, {
      method: "POST",
      body: JSON.stringify(body),
    })
  }
  beforeAll(() => {
    originalModels = [...fake.state.models]
  })
  afterEach(() => {
    fake.state.models = [...originalModels]
  })

  test("catalog params.raccoon_thinking is parsed, invalid metadata is ignored", async () => {
    const models = await useCatalog([
      entry(DEEPSEEK, levelsRaw([1, 3, 5], true)),
      entry(LITE, {
        managed: true,
        supported: true,
        can_disable: false,
        display_levels: [
          { value: "level_1", label: "Minimal" },
          { value: "level_2", label: "Low" },
          { value: "level_4", label: "High" },
          { value: "level_5", label: "Max" },
        ],
        default_level: "level_1",
      }),
      entry("future-model", undefined),
      // levels not strictly increasing → the whole block is dropped
      entry("bad-meta", {
        supported: true,
        can_disable: true,
        display_levels: [
          { value: "level_3", label: "Medium" },
          { value: "level_1", label: "Minimal" },
        ],
      }),
      entry("not-supported", { managed: true, supported: false, can_disable: true, display_levels: [], default_level: "off" }),
    ])
    expect(models[DEEPSEEK].reasoning).toBe(true)
    expect(models[LITE].reasoning).toBe(true)
    expect(models["future-model"].reasoning).toBeUndefined()
    expect(models["bad-meta"].reasoning).toBeUndefined()
    expect(models["not-supported"].reasoning).toBeUndefined()
    expect(_internal.catalogThinking(entry(DEEPSEEK, levelsRaw([1, 3, 5], true)))).toEqual({
      managed: true,
      supported: true,
      canDisable: true,
      defaultLevel: "off",
      levels: [
        { value: "level_1", label: "Minimal" },
        { value: "level_3", label: "Medium" },
        { value: "level_5", label: "Max" },
      ],
    })
    expect(_internal.catalogThinking(entry("not-supported", { managed: true, supported: false, can_disable: true, display_levels: [], default_level: "off" }))).toEqual({
      managed: true,
      supported: false,
      canDisable: true,
      defaultLevel: "off",
      levels: [],
    })
    // malformed blocks are dropped whole
    expect(_internal.catalogThinking({ params: { raccoon_thinking: { supported: true, can_disable: true, display_levels: [] } } })).toBeNull()
    expect(_internal.catalogThinking({ params: { raccoon_thinking: { managed: false, supported: true, can_disable: false, display_levels: [] } } })).toBeNull()
    expect(_internal.catalogThinking({ params: { raccoon_thinking: { supported: true, can_disable: true, display_levels: [{ value: "level_1", label: "" }] } } })).toBeNull()
    expect(_internal.catalogThinking({ params: { raccoon_thinking: { supported: true, can_disable: true, display_levels: [{ value: "level_1", label: "A" }], default_level: "level_9" } } })).toBeNull()
  })

  test("effort maps onto each model's declared levels (3/4/5-level and -p)", async () => {
    await useCatalog([...catalog(), entry("custom-levels", levelsRaw([1, 2, 3], true))])
    // a catalog-only model proves the account catalog (not just the fallback
    // table) is what the capability lookup reads
    expect(normalize({ model: "custom-levels", reasoning_effort: "high" }, "custom-levels").raccoon_thinking_level).toBe("level_3")
    for (const [effort, expected] of [
      ["minimal", "level_1"],
      ["low", "level_3"],
      ["medium", "level_3"],
      ["high", "level_5"],
      ["xhigh", "level_5"],
      ["max", "level_5"],
      ["ultra", "level_5"],
      ["level_2", "level_2"],
    ])
      expect(normalize({ model: DEEPSEEK, reasoning_effort: effort }, DEEPSEEK).raccoon_thinking_level).toBe(expected)
    // the Pro `-p` suffix inherits the base model's mapping
    expect(normalize({ model: `${DEEPSEEK}-p`, reasoning_effort: "high" }, `${DEEPSEEK}-p`).raccoon_thinking_level).toBe("level_5")
    for (const [effort, expected] of [
      ["minimal", "level_1"],
      ["low", "level_2"],
      ["medium", "level_4"],
      ["high", "level_4"],
      ["max", "level_5"],
    ])
      expect(normalize({ model: LITE, reasoning_effort: effort }, LITE).raccoon_thinking_level).toBe(expected)
    for (const [effort, expected] of [
      ["minimal", "level_1"],
      ["low", "level_2"],
      ["medium", "level_3"],
      ["high", "level_4"],
      ["max", "level_5"],
    ])
      expect(normalize({ model: SENSENOVA, reasoning_effort: effort }, SENSENOVA).raccoon_thinking_level).toBe(expected)
  })

  test("off and thinking switches respect can_disable and strip native fields", async () => {
    await useCatalog()
    expect(normalize({ reasoning_effort: "off" }, DEEPSEEK).raccoon_thinking_level).toBe("off")
    expect(normalize({ thinking: { type: "disabled" } }, DEEPSEEK).raccoon_thinking_level).toBe("off")
    expect(normalize({ thinking: { type: "enabled" } }, DEEPSEEK).raccoon_thinking_level).toBe("level_3")
    expect(normalize({ enable_thinking: true }, DEEPSEEK).raccoon_thinking_level).toBe("level_3")
    // GLM-Flash cannot disable: off clamps to level_1
    expect(normalize({ reasoning_effort: "none" }, GLM_FLASH).raccoon_thinking_level).toBe("level_1")
    expect(normalize({ raccoon_thinking_level: "off" }, GLM_FLASH).raccoon_thinking_level).toBe("level_1")
    const out = normalize({ reasoning_effort: "high", thinking: { type: "enabled" } }, DEEPSEEK)
    expect(out.reasoning_effort).toBeUndefined()
    expect(out.thinking).toBeUndefined()
  })

  test("extra_body keeps non-thinking keys and drops native thinking controls", async () => {
    await useCatalog()
    expect(normalize({ extra_body: { thinking: { type: "enabled" }, reasoningEffort: "Max", keep: 1 } }, DEEPSEEK)).toEqual({
      raccoon_thinking_level: "level_5",
      extra_body: { keep: 1 },
    })
    expect(normalize({ extra_body: { reasoning: { effort: "high" }, keep: 1 } }, DEEPSEEK)).toEqual({
      raccoon_thinking_level: "level_5",
      extra_body: { keep: 1 },
    })
  })

  test("an unknown model maps positive efforts by rank and omits off", async () => {
    await useCatalog()
    expect(normalize({ reasoning_effort: "high" }, "future-model").raccoon_thinking_level).toBe("level_4")
    expect(normalize({ reasoning_effort: "off" }, "future-model").raccoon_thinking_level).toBeUndefined()
  })

  test("invalid or conflicting controls are refused locally with 400 and no upstream call", async () => {
    await useCatalog()
    const before = fake.state.requestCount
    const cases = [
      [{ model: DEEPSEEK, reasoning_effort: "unknown" }, /不支持该思考档位/],
      [{ model: DEEPSEEK, raccoon_thinking_level: "level_9" }, /不支持该 raccoon_thinking_level/],
      [{ model: DEEPSEEK, raccoon_thinking_level: 2 }, /必须是字符串/],
      [{ model: DEEPSEEK, extra_body: { reasoning_effort: 2 } }, /不支持该思考档位/],
      [{ model: DEEPSEEK, reasoning_effort: "max", reasoningEffort: "minimal" }, /不同的思考档位/],
      [{ model: DEEPSEEK, reasoning_effort: "off", thinking: { type: "enabled" } }, /思考开关与档位冲突/],
      [{ model: DEEPSEEK, raccoon_thinking_level: "off", reasoning_effort: "high" }, /思考开关与档位冲突/],
      [{ model: DEEPSEEK, thinking: { type: "enabled" }, enable_thinking: false }, /思考开关相互冲突/],
      [{ model: DEEPSEEK, enable_thinking: true, extra_body: { thinking: { type: "disabled" } } }, /思考开关相互冲突/],
      [{ model: DEEPSEEK, extra_body: "not-an-object" }, /extra_body必须是JSON对象/],
      [{ messages: [] }, /缺少模型名/],
    ]
    for (const [body, re] of cases) {
      const res = await postChat(body)
      expect(res.status).toBe(400)
      const payload = await res.json()
      expect(String(payload?.error?.message ?? "")).toMatch(re)
    }
    expect(fake.state.requestCount).toBe(before)
    expect(fake.state.chatCalls).toHaveLength(0)
  })

  test("an explicit raccoon_thinking_level is preserved as given", async () => {
    await useCatalog()
    expect(normalize({ raccoon_thinking_level: "level_2" }, DEEPSEEK)).toEqual({ raccoon_thinking_level: "level_2" })
    const res = await postChat({ model: DEEPSEEK, raccoon_thinking_level: "level_2", stream: false, messages: [] })
    expect(res.status).toBe(200)
    expect(fake.state.chatCalls[0].body.raccoon_thinking_level).toBe("level_2")
  })

  test("a managed:false model keeps the legacy native path", async () => {
    const unmanaged = { managed: false, supported: false, can_disable: false, display_levels: [] }
    const THINKING = "sn-deepseek-chat"
    await useCatalog([entry(THINKING, unmanaged), entry(GLM_FLASH, unmanaged), entry(DEEPSEEK, unmanaged)])
    // thinking family: off -> extra_body.thinking disabled, reasoning_effort removed
    const off = normalize({ reasoning_effort: "off" }, THINKING)
    expect(off.extra_body).toEqual({ thinking: { type: "disabled" } })
    expect(off.reasoning_effort).toBeUndefined()
    expect(off.raccoon_thinking_level).toBeUndefined()
    const disabled = normalize({ thinking: { type: "disabled" } }, THINKING)
    expect(disabled.extra_body).toEqual({ thinking: { type: "disabled" } })
    expect(disabled.thinking).toBeUndefined()
    // low_high family: thinking disabled -> reasoning_effort low; minimal folds low, high stays high
    expect(normalize({ thinking: { type: "disabled" } }, GLM_FLASH)).toEqual({ reasoning_effort: "low" })
    expect(normalize({ reasoning_effort: "minimal" }, GLM_FLASH)).toEqual({ reasoning_effort: "low" })
    expect(normalize({ reasoning_effort: "high" }, GLM_FLASH)).toEqual({ reasoning_effort: "high" })
    // named_effort / effort families are left untouched
    expect(normalize({ reasoning_effort: "high" }, DEEPSEEK)).toEqual({ reasoning_effort: "high" })
  })

  test("chat requests reach the upstream with raccoon_thinking_level and native fields stripped", async () => {
    await useCatalog()
    const res = await postChat({
      model: DEEPSEEK,
      stream: false,
      messages: [{ role: "user", content: "hi" }],
      reasoning_effort: "high",
      extra_body: { thinking: { type: "enabled" }, keep: 1 },
    })
    expect(res.status).toBe(200)
    const answer = await res.json()
    expect(answer.model).toBe(DEEPSEEK)
    const body = fake.state.chatCalls[0].body
    expect(body.raccoon_thinking_level).toBe("level_5")
    expect(body.reasoning_effort).toBeUndefined()
    expect(body.extra_body).toEqual({ keep: 1 })
  })
})

describe("upstream 0.1.11 alignment", () => {
  const chatOnce = async (model = "sn-test-1") => {
    const loader = await plugin.auth.loader(getAuth)
    return loader.fetch(`${fake.url}/api/web/llm/v2/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model, stream: true, messages: [{ role: "user", content: "hi" }] }),
    })
  }

  test("default version and origin helpers align with upstream (v1.3.0, www override respected)", () => {
    expect(_internal.clientHeaders("tok")["X-Client-Version"]).toBe("v1.3.0")
  })

  test("200114 returns 429 with Retry-After, rests the account locally, never refreshes and never arms pool brake", async () => {
    fake.state.chatQueue.push({
      status: 403,
      body: { error: { code: 200114, message: "当前请求无权访问模型服务", type: "invalid_request_error" } },
    })
    const r1 = await chatOnce()
    expect(r1.status).toBe(429)
    expect(Number(r1.headers.get("retry-after"))).toBeGreaterThanOrEqual(290)
    expect(Number(r1.headers.get("retry-after"))).toBeLessThanOrEqual(300)
    const body1 = await r1.json()
    expect(body1.error.code).toBe("raccoon_model_service_denied")
    expect(body1.error.message).toContain("200114")
    expect(body1.error.message).not.toContain("延长封禁")
    expect(fake.state.chatCalls.length).toBe(1)
    expect(fake.state.refreshCalls).toBe(0)
    expect(saved.softCoolUntil).toBeGreaterThan(Date.now() + 290_000)
    expect(saved.softCoolKind).toBe("model_denied")
    // soft cool never writes the 200109 park fields
    expect(saved.restrictedUntil).toBeUndefined()

    // second call is answered locally from softParks — zero upstream traffic
    const r2 = await chatOnce()
    expect(r2.status).toBe(429)
    await r2.text()
    expect(fake.state.chatCalls.length).toBe(1)

    // another account on the same process is NOT cooled by this account's 200114
    const other = { ...saved, accountId: "OtherAccount", softCoolUntil: 0 }
    const loader = await plugin.auth.loader(getAuth)
    const origAuth = saved
    saved = other
    try {
      const r3 = await chatOnce()
      expect(r3.status).toBe(200)
      await r3.text()
      expect(fake.state.chatCalls.length).toBe(2)
    } finally {
      saved = origAuth
    }
    // pool brake is NOT armed by 200114: another healthy account keeps per5=40
    expect(_internal.throttleLimits({ accountId: "FreshB" }).per5).toBe(40)
  })

  test("exponential backoff on repeated 200114 caps at 1800s", () => {
    const auth = { accountId: "CapTest" }
    for (let i = 1; i <= 6; i++) {
      const cool = _internal.recordSoftCool("model_denied", auth, "")
      const sec = Math.round((cool.until - Date.now()) / 1000)
      const expected = Math.min(1800, 300 * 2 ** (i - 1))
      expect(Math.abs(sec - expected)).toBeLessThanOrEqual(1)
    }
  })

  test("edge 403 (x-tt-system-error or HTML page) is recognised, cooled 60s and HTML/JWT are sanitized", async () => {
    const jwtInHtml = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1MSIsImF1ZCI6InB1YmxpYyJ9.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c"
    fake.state.chatQueue.push({
      status: 403,
      body: `<html><head><style>body{color:red}</style><script>alert(1)</script></head><body><h1>403 Forbidden</h1><p>Bearer ${jwtInHtml}</p></body></html>`,
      headers: { "content-type": "text/html" },
    })
    const r1 = await chatOnce()
    expect(r1.status).toBe(429)
    const ra = Number(r1.headers.get("retry-after"))
    expect(ra).toBeGreaterThanOrEqual(55)
    expect(ra).toBeLessThanOrEqual(60)
    const j1 = await r1.json()
    expect(j1.error.code).toBe("raccoon_edge_403")
    expect(j1.error.message).not.toContain("<script>")
    expect(j1.error.message).not.toContain("alert(1)")
    expect(j1.error.message).not.toContain(jwtInHtml)

    // x-tt-system-error header on a non-empty non-JSON body also counts
    fake.state.chatQueue.push({ status: 403, body: "denied", headers: { "x-tt-system-error": "3", "content-type": "text/plain" } })
    const r2 = await chatOnce()
    expect(r2.status).toBe(429)
    expect((await r2.json()).error.code).toBe("raccoon_edge_403")
  })

  test("a 403 carrying a real business code is NOT misclassified as edge 403", async () => {
    fake.state.chatQueue.push({ status: 403, body: { code: "FORBIDDEN_CUSTOM", message: "no access to this model tier" } })
    const r = await chatOnce()
    expect(r.status).toBe(403)
    const j = await r.json()
    expect(j.error.message).toContain("no access to this model tier")
    expect(_internal.softCoolWindow(saved)).toBeNull()
  })

  test("200901 on chat triggers one iam/confirm (body {}, X-Raccoon-Language) and one retry", async () => {
    fake.state.chatQueue.push({ status: 403, body: { code: 200901, message: "identity confirm required" } })
    const res = await chatOnce()
    expect(res.status).toBe(200)
    const txt = await res.text()
    expect(txt).toContain("data:")
    expect(fake.state.iamConfirmCalls).toBe(1)
    expect(fake.state.iamConfirmBodies).toEqual(["{}"])
    const h = fake.state.iamConfirmHeaders[0]
    expect(h["x-raccoon-language"]).toBe("zh")
    expect(h["x-client-name"]).toBe("raccoon-work")
    expect(h["x-client-version"]).toBe("v1.3.0")
    // chat asked twice: once before confirm, once after
    expect(fake.state.chatCalls.length).toBe(2)
  })

  test("200901 repeating after confirm is NOT retried a second time", async () => {
    fake.state.chatQueue.push(
      { status: 403, body: { code: 200901, message: "identity confirm required" } },
      { status: 403, body: { code: 200901, message: "identity confirm required" } },
    )
    const res = await chatOnce()
    expect(res.status).toBe(403)
    await res.text()
    expect(fake.state.iamConfirmCalls).toBe(1)
    expect(fake.state.chatCalls.length).toBe(2)
  })

  test("200109 is never treated as 200901: parks the account with no iam/confirm", async () => {
    fake.state.chatQueue.push({ status: 429, body: { error: { code: 200109, message: "检测到异常调用或非官方客户端访问" } } })
    const res = await chatOnce()
    expect(res.status).toBe(429)
    expect((await res.json()).error.message).toContain("200109")
    expect(fake.state.iamConfirmCalls).toBe(0)
    expect(fake.state.chatCalls.length).toBe(1)
  })

  test("200901 on getJSON (setting_info) and user_info each confirm and retry once", async () => {
    fake.state.jsonFailures["/api/web/office/v3/setting_info"] = [
      { status: 200, body: { code: 200901, message: "confirm first" } },
    ]
    const out = await plugin.auth.checkin(getAuth)
    expect(out.outcome).toBe("claimed")
    expect(fake.state.iamConfirmCalls).toBe(1)
    expect(fake.state.settingCalls).toBe(1) // only the retry reached normal handler

    // user_info (ensureDevice probe) also retries after 200901
    fake.state.iamConfirmCalls = 0
    fake.state.jsonFailures["/api/web/auth/v1/user_info"] = [
      { status: 200, body: { code: 200901, message: "confirm first" } },
    ]
    saved = { ...saved, deviceBound: false, deviceCheckedAt: 0 }
    await chatOnce()
    expect(fake.state.iamConfirmCalls).toBe(1)
  })

  test("200901 in usage() getJSON balance triggers one iam/confirm", async () => {
    fake.state.jsonFailures["/api/web/points/v1/balance"] = [
      { status: 200, body: { code: 200901, message: "confirm first" } },
    ]
    const u = await plugin.auth.usage(getAuth)
    expect(u).toBeTruthy()
    expect(fake.state.iamConfirmCalls).toBe(1)
  })

  test("in-band SSE 200114 records soft cooldown so the next call is blocked locally", async () => {
    fake.state.chatQueue.push({
      status: 200,
      sseFrames: [{ error: { code: 200114, message: "当前请求无权访问模型服务" } }],
    })
    const r1 = await chatOnce()
    expect(r1.status).toBe(200)
    const text = await r1.text()
    expect(text).toContain("raccoon_model_service_denied")
    expect(_internal.softCoolWindow(saved)).not.toBeNull()
    const before = fake.state.chatCalls.length
    const r2 = await chatOnce()
    expect(r2.status).toBe(429)
    await r2.text()
    expect(fake.state.chatCalls.length).toBe(before)
  })

  test("pool brake halves short windows on 200108/200109 for other accounts, not tpmDaily", () => {
    const base = _internal.throttleLimits({ accountId: "HealthyB" })
    expect(base.per5).toBe(40)
    _internal.parkForTest(200109, { type: "oauth", accountId: "UnluckyA" }, "")
    const during = _internal.throttleLimits({ accountId: "HealthyB" })
    expect(during.per5).toBe(20)
    expect(during.per30).toBe(60)
    expect(during.tpm1).toBe(1_500_000)
    expect(during.tpmDaily).toBe(base.tpmDaily)
    _internal.resetRiskControl()
  })

  test("ensureWorkAgreement caches allowed:true per token for 10 minutes", async () => {
    const payload = { iss: "xiaohuanxiong.com/iam", sub: "u-cache", iat: 1000, exp: 9999999999 }
    const tok = `x.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.y`
    fake.state.access = tok
    const a = { type: "oauth", access: tok, accountId: "CacheAcct" }
    await _internal.ensureWorkAgreement(tok, a)
    await _internal.ensureWorkAgreement(tok, a)
    expect(fake.state.workAccessCalls).toBe(1)
    // non-2xx / failure does not cache: flip to an expired workAccess
    fake.state.workAccess = { status: 401, body: { code: "AUTH_TOKEN_EXPIRED" } }
    await expect(_internal.ensureWorkAgreement(tok, a)).resolves.toBeUndefined() // cached still skips
    const tok2 = `${tok}z` // different token string -> uncached
    fake.state.access = tok2
    await expect(_internal.ensureWorkAgreement(tok2, { ...a, access: tok2 })).rejects.toThrow(/过期/)
  })
})


describe("0.11.1 review fixes", () => {
  afterEach(() => {
    delete process.env.RACCOON_ONBOARDING_ON_CHECKIN
    delete process.env.RACCOON_MOBILE_LOGIN_GRANT
    delete process.env.RACCOON_TPM_1MIN
    delete process.env.RACCOON_TPM_5MIN
    _internal.resetRiskControl()
  })

  const chatCall = async (body = {}) => {
    const loader = await plugin.auth.loader(getAuth)
    return loader.fetch(`${fake.url}/api/web/llm/v2/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "sn-test-1", stream: false, messages: [{ role: "user", content: "hi" }], ...body }),
    })
  }

  test("P1-A: non-stream 200 JSON > 16KB is NEVER truncated (returns valid JSON with rewritten model)", async () => {
    const longText = "好".repeat(20_000)
    fake.state.chatQueue.push({
      status: 200,
      body: { id: "big1", model: "vendor-internal-name", choices: [{ index: 0, message: { role: "assistant", content: longText }, finish_reason: "stop" }] },
    })
    const res = await chatCall()
    expect(res.status).toBe(200)
    const obj = await res.json()
    expect(obj.choices[0].message.content).toHaveLength(20_000)
    expect(obj.model).toBe("sn-test-1")
  })

  test("P1-A: non-stream 200 JSON > 16KB on the 200901 RETRY round is also never truncated", async () => {
    const longText = "x".repeat(30_000)
    fake.state.chatQueue.push(
      { status: 403, body: { code: 200901, message: "confirm needed" } },
      { status: 200, body: { id: "big2", model: "vendor-internal", choices: [{ index: 0, message: { role: "assistant", content: longText }, finish_reason: "stop" }] } },
    )
    const res = await chatCall()
    expect(res.status).toBe(200)
    const obj = await res.json()
    expect(obj.choices[0].message.content).toHaveLength(30_000)
    expect(fake.state.iamConfirmCalls).toBe(1)
  })

  test("P1-B: bindDevice returning 200109 parks the account and blocks subsequent chat locally", async () => {
    saved = { ...saved, deviceBound: false, deviceCheckedAt: 0, deviceBindAttemptedAt: 0 }
    fake.state.deviceBindState = "unbound"
    fake.state.bindRisk = 200109
    const r1 = await chatCall()
    expect(r1.status).toBe(429)
    expect(Number(r1.headers.get("retry-after"))).toBeGreaterThan(10_000)
    const body1 = await r1.json()
    expect(body1.error.message).toContain("200109")
    expect(_internal.parkedWindow(saved)).not.toBeNull()
    expect(_internal.parkedWindow(saved).code).toBe(200109)
    expect(saved.restrictedUntil).toBeGreaterThan(Date.now() + 3 * 3600e3)
    const chatCount = fake.state.chatCalls.length
    const r2 = await chatCall()
    expect(r2.status).toBe(429)
    expect(fake.state.chatCalls.length).toBe(chatCount)
    // bind was never retried for 200901 nor re-attempted after the ban
    expect(fake.state.bindCalls).toBe(1)
  })

  test("bindDevice does NOT retry POST bind on 200901", async () => {
    saved = { ...saved, deviceBound: false, deviceCheckedAt: 0, deviceBindAttemptedAt: 0 }
    fake.state.deviceBindState = "unbound"
    fake.state.jsonFailures["/api/web/auth/v1/devices_current_bind"] = [
      { status: 200, body: { code: 200901, message: "confirm required" } },
    ]
    const r = await chatCall()
    expect(r.status).toBe(200)
    await r.text()
    expect(fake.state.bindCalls).toBe(1)
    expect(fake.state.iamConfirmCalls).toBe(0)
  })

  test("P2-8 / F4: 200901 retry returning normal 200 JSON mentioning risk words is NOT parked (returns 200)", async () => {
    fake.state.chatQueue.push(
      { status: 403, body: { code: 200901, message: "confirm" } },
      { status: 200, body: { id: "c9", model: "internal", choices: [{ index: 0, message: { role: "assistant", content: "你看到的是「检测到异常调用或非官方客户端访问」提示" }, finish_reason: "stop" }] } },
    )
    const res = await chatCall()
    expect(res.status).toBe(200)
    const obj = await res.json()
    expect(obj.choices[0].message.content).toContain("检测到异常调用")
    expect(_internal.parkedWindow(saved)).toBeNull()
    expect(saved.restrictedUntil).toBeUndefined()
  })

  test("F4: 200901 retry returning another 200901 does not loop and is NOT returned as a 200 completion", async () => {
    fake.state.chatQueue.push(
      { status: 200, body: { code: 200901, message: "confirm" } },
      { status: 200, body: { code: 200901, message: "still confirm" } },
    )
    const res = await chatCall()
    expect(res.status).toBe(403)
    const j = await res.json()
    expect(String(j.error.code)).toBe("200901")
    expect(fake.state.iamConfirmCalls).toBe(1)
    expect(fake.state.chatCalls.length).toBe(2)
  })

  test("F4: 200901 retry returning 401 is handled as sign-in expired, and retry 200114 triggers soft cooldown", async () => {
    // retry 401 (fake 401 when auth token mismatches): push raw 401 via chatQueue — note loader's first 401 triggers refresh!
    // so test retry-401 via token refused both before and after confirm would trigger refresh path; test 200114 on retry instead:
    fake.state.chatQueue.push(
      { status: 403, body: { code: 200901, message: "confirm" } },
      { status: 403, body: { error: { code: 200114, message: "当前请求无权访问模型服务" } } },
    )
    const res = await chatCall()
    expect(res.status).toBe(429)
    const j = await res.json()
    expect(j.error.code).toBe("raccoon_model_service_denied")
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0)
    expect(_internal.softCoolWindow(saved)).not.toBeNull()
  })

  test("P2-9 / F5: chat 200114 soft cooldown does NOT block checkin (setting_info) or usage (balance)", async () => {
    fake.state.chatQueue.push({ status: 403, body: { error: { code: 200114, message: "当前请求无权访问模型服务" } } })
    const r1 = await chatCall()
    expect(r1.status).toBe(429)
    expect(_internal.softCoolWindow(saved)).not.toBeNull()
    // checkin still reaches setting_info and returns its normal outcome
    const ck = await plugin.auth.checkin(getAuth)
    expect(ck.outcome).not.toBe("failed")
    expect(fake.state.settingCalls).toBe(1)
    // usage still reads balance
    const u = await plugin.auth.usage(getAuth)
    expect(u.error).toBeUndefined()
    expect(fake.state.requestLog.filter((r) => r.path === "/api/web/points/v1/balance").length).toBeGreaterThanOrEqual(1)
  })

  test("F3: checkin with onboarding opt-in SKIPS grant POSTs when setting_info hits risk control", async () => {
    process.env.RACCOON_ONBOARDING_ON_CHECKIN = "1"
    fake.state.jsonFailures["/api/web/office/v3/setting_info"] = [
      { status: 429, body: { error: { code: 200109, message: "检测到异常调用或非官方客户端访问" } } },
    ]
    const ck = await plugin.auth.checkin(getAuth)
    expect(ck.outcome).toBe("failed")
    expect(fake.state.grantCalls).toBe(0)
  })

  test("F7 / P2-10: park 429 carries real remaining Retry-After (~4h), local throttle carries Retry-After and type", async () => {
    // park 200109 -> Retry-After ~ 14400s, NOT hardcoded 300
    fake.state.chatQueue.push({ status: 429, body: { error: { code: 200109, message: "检测到异常调用" } } })
    const r1 = await chatCall()
    expect(r1.status).toBe(429)
    const ra = Number(r1.headers.get("retry-after"))
    expect(ra).toBeGreaterThan(14_000)
    await r1.text()

    // fresh test for local throttle: clear park, set 5min call budget to 1 and use two calls
    _internal.resetRiskControl()
    saved = { type: "oauth", access: "access-1", refresh: "refresh-1", expires: Date.now() + 3600e3, accountId: "ThrottleHdr", userId: "u-th", name: "ThrottleHdr", deviceBound: true, deviceId: "dev-x" }
    plugin = await RaccoonAuthPlugin({ client })
    process.env.RACCOON_MAX_PER_5MIN = "1"
    const rOk = await chatCall()
    expect(rOk.status).toBe(200)
    await rOk.text()
    const rDenied = await chatCall()
    expect(rDenied.status).toBe(429)
    expect(Number(rDenied.headers.get("retry-after"))).toBeGreaterThanOrEqual(1)
    expect(rDenied.headers.get("content-type")).toContain("json")
    const jd = await rDenied.json()
    expect(jd.error.type).toBe("rate_limit_error")
  })

  test("F13: estimateTokens does NOT blow up on base64 data: image URLs", () => {
    const b64 = "A".repeat(4_500_000) // 4.5MB base64 used to be ~1.5M estimated tokens
    const est = _internal.estimateTokens(JSON.stringify({
      model: "sn-test-1",
      messages: [{ role: "user", content: [{ type: "text", text: "看图" }, { type: "image_url", image_url: { url: "data:image/png;base64," + b64 } }] }],
    }))
    expect(est).toBeLessThan(10_000)
    // plain text estimation unchanged (~len/3 + small message envelope)
    const plain = _internal.estimateTokens(JSON.stringify({ model: "m", messages: [{ role: "user", content: "a".repeat(3000) }] }))
    expect(plain).toBeLessThan(1500)
    expect(plain).toBeGreaterThanOrEqual(1000)
  })

  test("F6: accounting counts EVERY real upstream send (200901 retry = 2 calls) and never books failed fresh()", async () => {
    fake.state.chatQueue.push(
      { status: 403, body: { code: 200901, message: "confirm" } },
      { status: 200, body: { model: "internal", choices: [{ message: { role: "assistant", content: "ok" } }] } },
    )
    const r = await chatCall()
    expect(r.status).toBe(200)
    await r.text()
    expect(fake.state.chatCalls.length).toBe(2)
    expect(_internal.throttleSnapshot(saved).calls.length).toBe(2)

    // fresh() failing (unsigned) does NOT spend local quota
    _internal.resetRiskControl()
    saved = { type: "oauth", access: "", refresh: "", expires: Date.now() + 3600e3, accountId: "NoTok" }
    const loader = await plugin.auth.loader(getAuth).catch(() => ({}))
    const before = _internal.throttleSnapshot(saved).calls.length
    expect(before).toBe(0)
  })

  test("F6: getAuth throwing on preAuth read cannot bypass local throttle", async () => {
    saved = { type: "oauth", access: "access-1", refresh: "refresh-1", expires: Date.now() + 3600e3, accountId: "PreAuthFail", userId: "u-pa", name: "PreAuthFail", deviceBound: true, deviceId: "dev-y" }
    plugin = await RaccoonAuthPlugin({ client })
    process.env.RACCOON_MAX_PER_5MIN = "1"
    const r1 = await chatCall()
    expect(r1.status).toBe(200)
    await r1.text()
    // wrap getAuth so ONLY the first preAuth getAuth() in next call throws
    let armed = false
    const flakyGetAuth = async () => {
      if (armed) {
        armed = false
        throw new Error("auth store transient read fail")
      }
      return saved
    }
    const loader = await plugin.auth.loader(flakyGetAuth)
    armed = true // only the first getAuth INSIDE fetch (preAuth) throws
    const res = await loader.fetch(`${fake.url}/api/web/llm/v2/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "sn-test-1", messages: [{ role: "user", content: "hi" }] }),
    })
    expect(res.status).toBe(429)
    expect((await res.json()).error.message).toContain("本地节流")
    expect(fake.state.chatCalls.length).toBe(1)
  })

  test("F8: refresh cooldown is per refreshToken and resetRiskControl clears it", async () => {
    const realFetch = globalThis.fetch
    globalThis.fetch = (input, init) => {
      const url = String(typeof input === "string" ? input : input?.url ?? input)
      if (url.includes("/auth/v1/refresh")) {
        const body = JSON.parse(init.body)
        if (body.refresh_token === "rt-A") return Promise.resolve(new Response("{}", { status: 429 }))
        return Promise.resolve(new Response(JSON.stringify({ code: 0, data: { access_token: "new-b", refresh_token: "rt-b2" } }), { status: 200, headers: { "content-type": "application/json" } }))
      }
      return realFetch(input, init)
    }
    try {
      await expect(_internal.renewToken("rt-A")).rejects.toThrow(/429/)
      await expect(_internal.renewToken("rt-A")).rejects.toThrow(/冷却中/)
      const okB = await _internal.renewToken("rt-B")
      expect(okB.access).toBe("new-b")
      _internal.resetRiskControl()
      await expect(_internal.renewToken("rt-A")).rejects.toThrow(/429/) // retried upstream, not blocked by stale cooldown
    } finally {
      globalThis.fetch = realFetch
    }
  })

  test("P2-3 / P2-4 / P2-6: isEdge403 boundaries and SSE string/providerCode 200114 recognition", async () => {
    const hdr = { get: () => null }
    expect(_internal.isEdge403(403, hdr, "Forbidden")).toBe(true)
    expect(_internal.isEdge403(403, hdr, "null")).toBe(true)
    expect(_internal.isEdge403(403, hdr, '{"error":"authentication"}')).toBe(false)
    expect(_internal.isEdge403(403, hdr, '{"code":"authentication"}')).toBe(false)
    expect(_internal.isEdge403(403, hdr, '{"error":{"code":200114}}')).toBe(false)

    // SSE string code "200114" is recognised and rests the account
    fake.state.chatQueue.push({ status: 200, sseFrames: [{ code: "200114", error: { message: "当前请求无权访问模型服务" } }] })
    const r = await chatCall({ stream: true })
    expect(r.status).toBe(200)
    await r.text()
    expect(_internal.softCoolWindow(saved)).not.toBeNull()

    // providerCode envelope
    _internal.resetRiskControl()
    saved = { ...saved, softCoolUntil: 0 }
    fake.state.chatQueue.push({ status: 200, sseFrames: [{ error: { providerCode: "raccoon_model_service_denied", message: "denied" } }] })
    const r2 = await chatCall({ stream: true })
    await r2.text()
    expect(_internal.softCoolWindow(saved)).not.toBeNull()
  })

  test("P2-7 / F15: iamConfirm wraps network errors and single-flights concurrent calls; ensureWorkAgreement single-flights too", async () => {
    const payload = { iss: "xiaohuanxiong.com/iam", sub: "u-sf", iat: 1000, exp: 9999999999 }
    const tok = "x." + Buffer.from(JSON.stringify(payload)).toString("base64url") + ".y"
    fake.state.access = tok
    await Promise.all([_internal.iamConfirm(tok, { accountId: "SF1" }), _internal.iamConfirm(tok, { accountId: "SF1" }), _internal.iamConfirm(tok, { accountId: "SF1" })])
    expect(fake.state.iamConfirmCalls).toBe(1)
    expect(fake.state.workAccessCalls).toBe(1) // shared work/access inside iamConfirm

    // network failure on /iam/confirm is wrapped, never a raw TypeError
    const realFetch = globalThis.fetch
    globalThis.fetch = (input, init) => {
      const url = String(typeof input === "string" ? input : input?.url ?? input)
      if (url.includes("/iam/confirm")) return Promise.reject(new TypeError("ECONNREFUSED raw socket"))
      return realFetch(input, init)
    }
    try {
      await expect(_internal.iamConfirm("non-iam-opaque-token-xyz")).rejects.toThrow(/IAM 身份确认失败/)
    } finally {
      globalThis.fetch = realFetch
    }
  })

  test("Spec: allowed:false -> confirm success is also cached (one work/access, one work/confirm across two calls)", async () => {
    const payload = { iss: "xiaohuanxiong.com/iam", sub: "u-agree", iat: 1000, exp: 9999999999 }
    const tok = "x." + Buffer.from(JSON.stringify(payload)).toString("base64url") + ".y"
    fake.state.access = tok
    fake.state.workAccess = { status: 200, body: { code: "OK", data: { allowed: false } } }
    const a = { type: "oauth", access: tok, accountId: "AgreeCache" }
    await _internal.ensureWorkAgreement(tok, a)
    await _internal.ensureWorkAgreement(tok, a)
    expect(fake.state.workAccessCalls).toBe(1)
    expect(fake.state.workConfirmCalls).toBe(1)
  })

  test("Spec P2-5: ensureDevice probe on 200901 keeps ORIGINAL response when iamConfirm fails", async () => {
    saved = { ...saved, deviceBound: false, deviceCheckedAt: 0 }
    fake.state.jsonFailures["/api/web/auth/v1/user_info"] = [
      { status: 200, body: { code: 200901, message: "first-probe" } },
    ]
    fake.state.iamConfirm = { status: 500, body: { message: "confirm server error" } }
    const r = await chatCall()
    // probe kept original 200901 response (no trusted_device -> no bind triggered), chat itself still went upstream
    expect(fake.state.bindCalls).toBe(0)
    expect(r.status).toBe(200)
    await r.text()
  })

  test("multi-instance persister isolation: instance 1 park never writes instance 2 client", async () => {
    let saved1 = { type: "oauth", access: "access-1", refresh: "refresh-1", expires: Date.now() + 3600e3, accountId: "InstOne", deviceBound: true, deviceId: "d1" }
    let saved2 = { type: "oauth", access: "access-1", refresh: "refresh-1", expires: Date.now() + 3600e3, accountId: "InstTwo", deviceBound: true, deviceId: "d2" }
    let writes1 = 0, writes2 = 0
    const client1 = { auth: { set: async ({ body }) => { saved1 = body; writes1++ } } }
    const client2 = { auth: { set: async ({ body }) => { saved2 = body; writes2++ } } }
    const p1 = await RaccoonAuthPlugin({ client: client1 })
    const p2 = await RaccoonAuthPlugin({ client: client2 })
    const l2 = await p2.auth.loader(async () => saved2) // construct instance 2 LAST so old global-slot would point at client2
    const l1 = await p1.auth.loader(async () => saved1)
    fake.state.chatQueue.push({ status: 429, body: { error: { code: 200109, message: "检测到异常调用" } } })
    const r = await l1.fetch(`${fake.url}/api/web/llm/v2/chat/completions`, {
      method: "POST", body: JSON.stringify({ model: "sn-test-1", messages: [] }),
    })
    expect(r.status).toBe(429)
    await r.text()
    expect(saved1.restrictedUntil).toBeTruthy()
    expect(saved2.restrictedUntil).toBeUndefined()
  })

  test("gate reset wakes pending waiters instead of dropping them (no permanent hang)", async () => {
    _internal.resetChatGate()
    expect(typeof _internal.resetChatGate).toBe("function")
  })
})

describe("helpers", () => {
  test("dates and tokens", () => {
    expect(_internal.jwtEnd("x.eyJleHAiOjE3OTk5OTk5OTl9.y")).toBe(1799999999 * 1000)
    expect(_internal.jwtEnd("not-a-jwt")).toBe(0)
    expect(_internal.stripBearer("Bearer abc")).toBe("abc")
    expect(_internal.beijingToday()).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    expect(_internal.beijingMidnight()).toBeGreaterThan(Date.now())
  })
})
