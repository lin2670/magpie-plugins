import { describe, test, expect, beforeAll, afterAll, beforeEach, afterEach } from "bun:test"
import { Database } from "bun:sqlite"
import { request as httpRequest } from "node:http"
import { createServer } from "node:net"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AutoClawAuthPlugin, AutoClawIntlAuthPlugin, _internal } from "./index.mjs"
import { fakeAutoClaw } from "./fake.mjs"

// every case here talks to the fake upstream in fake.mjs only: no network, no
// real token, and the usage state goes to this run's temp dir (never
// ~/.config/magpie). The loopback sign-in service is driven through its own
// HTTP routes, exactly as the guide page would.

let fake
let tmpDir
let saved = {}
const client = { auth: { set: async ({ body }) => (saved = body) } }
const settings = _internal.oauthSettings

beforeAll(() => {
  fake = fakeAutoClaw()
  tmpDir = mkdtempSync(join(tmpdir(), "autoclaw-oauth-test-"))
  // the import row makes the 国内版's methods list its full three entries
  const db = new Database(join(tmpDir, "agent2api.db"))
  db.run("CREATE TABLE accounts (id TEXT PRIMARY KEY, provider TEXT, enabled INTEGER, data TEXT)")
  db.run("INSERT INTO accounts VALUES (?, ?, 1, ?)", [
    "user-20260001",
    "autoclaw",
    JSON.stringify({
      id: "user-20260001",
      provider: "autoclaw",
      accessToken: fake.state.access,
      refreshToken: fake.state.refresh,
      deviceId: fake.state.deviceId,
      expiresAt: Date.now() + 3600e3,
      name: "Test User",
      userId: "20260001",
    }),
  ])
  db.close()
  process.env.AUTOCLAW_INTL_USERAPI_BASE_URL = fake.base
  process.env.AGENT2API_DB = join(tmpDir, "agent2api.db")
  _internal.setUsageStatePath(join(tmpDir, "usage.json"))
})

afterAll(() => {
  fake.server.stop(true)
  fake.intlServer.stop(true)
  rmSync(tmpDir, { recursive: true, force: true })
  delete process.env.AUTOCLAW_INTL_USERAPI_BASE_URL
  delete process.env.AGENT2API_DB
})

let sessions = []
settings.onSession = (session) => sessions.push(session)

beforeEach(() => {
  fake.state.reset()
  fake.intlState.reset()
  // the loopback sign-in cases keep the CN deployment; the display-name cases
  // point the 国际版 at its own deployment inside the test
  process.env.AUTOCLAW_INTL_USERAPI_BASE_URL = fake.base
  saved = {}
  sessions = []
  settings.sessionTtlMs = 4000
  settings.ports = [18432, 19654, 19723, 53699]
})

// a failed assertion must not leave a listener behind (a stale one would
// answer a later case's requests on the same port)
afterEach(async () => {
  for (const session of sessions) session.abort()
  for (const session of sessions) {
    const port = session.port
    if (port) await waitBindable(port)
  }
  sessions = []
})

// ── loopback helpers ───────────────────────────────────────────────────────

const freePort = () =>
  new Promise((resolve, reject) => {
    const s = createServer()
    s.once("error", reject)
    s.listen(0, "127.0.0.1", () => {
      const p = s.address().port
      s.close(() => resolve(p))
    })
  })

const holdPort = (port) =>
  new Promise((resolve, reject) => {
    const s = createServer()
    s.once("error", reject)
    s.listen(port, "127.0.0.1", () => resolve(s))
  })

const releaseHold = (s) => new Promise((resolve) => s.close(resolve))

const canBind = (port) =>
  new Promise((resolve) => {
    const s = createServer()
    s.once("error", () => resolve(false))
    s.listen(port, "127.0.0.1", () => s.close(() => resolve(true)))
  })

// a bound port becomes available a tick after close(): poll briefly
const waitBindable = async (port) => {
  for (let i = 0; i < 50; i++) {
    if (await canBind(port)) return true
    await new Promise((r) => setTimeout(r, 20))
  }
  return false
}

// ── the sign-in service's routes ───────────────────────────────────────────

const get = (port, path) => fetch(`http://127.0.0.1:${port}${path}`)
const post = (port, path, body) =>
  fetch(`http://127.0.0.1:${port}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body ?? {}),
  })

const stateOf = (url) => new URL(url).searchParams.get("state") ?? ""

// start one session (no guide-page interaction needed for the server-side tests)
const start = async (plugin, vendor = "zai") => plugin.auth.methods[0].authorize({ vendor })
const portOf = (flow) => Number(new URL(flow.url).port)

// the page's steps: slider receipt → /open-auth → the browser's callback
const launch = async (port, vendor = "zai", receipt = "ali-captcha-receipt") => {
  const captcha = await post(port, "/captcha", { receipt })
  expect(captcha.status).toBe(200)
  const opened = await post(port, "/open-auth", {})
  return opened.json()
}

const callback = (port, vendor, code, state) =>
  get(port, `/auth/callback-${vendor}?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`)

const oauthCalls = (kind) => fake.state.oauthCalls.filter((c) => c.path.endsWith(`-oauth-${kind}`))

// ── the two instances' methods ─────────────────────────────────────────────

describe("sign-in methods", () => {
  test("the 国际版 offers exactly the web OAuth and pasted tokens", async () => {
    const intl = await AutoClawIntlAuthPlugin({ client })
    expect(intl.auth.methods.map((m) => m.label)).toEqual([
      "网页登录（z.ai / Google）",
      "手动粘贴 token（国际版）（Paste tokens）",
    ])
    expect(intl.auth.methods[0].type).toBe("oauth")
    expect(intl.auth.methods[0].prompts).toEqual([
      {
        type: "select",
        key: "vendor",
        message: "登录方式",
        options: [
          { label: "z.ai 账号", value: "zai" },
          { label: "Google 账号", value: "google" },
        ],
      },
    ])
    // neither the agent2api import nor the SMS code is offered
    const labels = intl.auth.methods.map((m) => m.label).join("|")
    expect(labels).not.toContain("agent2api")
    expect(labels).not.toContain("SMS")
  })

  test("the 国内版 keeps its three entries, labels and order", async () => {
    const cn = await AutoClawAuthPlugin({ client })
    expect(cn.auth.methods.map((m) => m.label)).toEqual([
      "从 agent2api 导入 Test User（Import from agent2api）",
      "手机验证码登录（SMS sign-in）",
      "手动粘贴 token（Paste tokens）",
    ])
    expect(cn.auth.methods.map((m) => m.type)).toEqual(["oauth", "oauth", "oauth"])
  })

  test("the 国际版 paste form says a bare access token cannot renew", async () => {
    const intl = await AutoClawIntlAuthPlugin({ client })
    const paste = intl.auth.methods.find((m) => m.label.includes("Paste"))
    const refreshPrompt = paste.prompts.find((p) => p.key === "refresh")
    expect(refreshPrompt.message).toContain("不会自动续期")
    expect(refreshPrompt.message).toContain("建议使用网页登录")
  })
})

// ── callback ports ─────────────────────────────────────────────────────────

describe("callback ports", () => {
  test("a held port falls through to the next one", async () => {
    const first = await freePort()
    const second = await freePort()
    settings.ports = [first, second]
    fake.state.oauthPorts = [first, second]
    const hold = await holdPort(first)
    try {
      const intl = await AutoClawIntlAuthPlugin({ client })
      const flow = await start(intl)
      expect(flow.url).toBe(`http://127.0.0.1:${second}/`)
      const opened = await launch(second)
      await callback(second, "zai", "code-ok", stateOf(opened.url))
      const result = await flow.callback()
      expect(result.type).toBe("success")
    } finally {
      await releaseHold(hold)
    }
  })

  test("all four ports held: the sign-in fails with the exit-the-client hint", async () => {
    const ports = [await freePort(), await freePort(), await freePort(), await freePort()]
    settings.ports = ports
    const holds = []
    try {
      for (const p of ports) holds.push(await holdPort(p))
      const intl = await AutoClawIntlAuthPlugin({ client })
      const flow = await start(intl)
      expect(flow.type).toBe("failed")
      expect(flow.error).toBe("回调端口均被占用，请先退出 AutoClaw 客户端后重试")
    } finally {
      for (const h of holds) await releaseHold(h)
    }
  })
})

// ── the four-step chain ────────────────────────────────────────────────────

describe("the OAuth chain", () => {
  test("the callback URI is the client's shape and ②④ share one device id", async () => {
    const intl = await AutoClawIntlAuthPlugin({ client })
    const flow = await start(intl, "google")
    const port = portOf(flow)
    const opened = await launch(port, "google")
    await callback(port, "google", "code-ok", stateOf(opened.url))
    const result = await flow.callback()
    expect(result.type).toBe("success")

    const urlCall = oauthCalls("url")[0]
    const loginCall = oauthCalls("login")[0]
    expect(urlCall.body.navigate_uri).toMatch(/^http:\/\/localhost:(18432|19654|19723|53699)\/auth\/callback-google$/)
    expect(urlCall.body.navigate_uri).toContain(`:${port}/auth/callback-google`)
    expect(loginCall.body.navigate_uri).toBe(urlCall.body.navigate_uri)
    expect(loginCall.body.device_id).toBe(urlCall.body.device_id)
    expect(loginCall.body.device_id).toMatch(/^[0-9a-f]{64}$/)
    expect(urlCall.body.source_id).toBe("autoclaw")
    expect(loginCall.body.source_id).toBe("autoclaw")
    expect(urlCall.body.ali_captcha_verify_param).toBe("ali-captcha-receipt")
  })

  test("a matching state exchanges the code and returns the account fields", async () => {
    const intl = await AutoClawIntlAuthPlugin({ client })
    const flow = await start(intl, "zai")
    const port = portOf(flow)
    const opened = await launch(port)
    expect(opened.url).toContain("state-123")

    const res = await callback(port, "zai", "code-ok", stateOf(opened.url))
    expect(res.status).toBe(200)
    expect(await res.text()).toContain("登录成功")

    const result = await flow.callback()
    expect(result).toEqual({
      type: "success",
      access: fake.state.oauthAccess,
      refresh: fake.state.oauthRefresh,
      expires: _internal.jwtEnd(fake.state.oauthAccess),
      userId: fake.state.oauthUserId,
      name: "Intl User",
      accountId: "Intl User",
      deviceId: expect.stringMatching(/^[0-9a-f]{64}$/),
      vendor: "zai",
      source: "oauth",
    })
  })

  test("a wrong state is refused without calling ④, and a later valid callback still signs in", async () => {
    const intl = await AutoClawIntlAuthPlugin({ client })
    const flow = await start(intl, "zai")
    const port = portOf(flow)
    const opened = await launch(port)

    const rejected = await callback(port, "zai", "code-ok", "state-bad")
    expect(rejected.status).toBe(400)
    expect(await rejected.text()).toContain("回调校验失败，请回到引导页重试")
    expect(oauthCalls("login").length).toBe(0)

    // the session is still open: the legitimate callback completes it
    const accepted = await callback(port, "zai", "code-ok", stateOf(opened.url))
    expect(accepted.status).toBe(200)
    expect(await accepted.text()).toContain("登录成功")
    const result = await flow.callback()
    expect(result.type).toBe("success")
    expect(oauthCalls("login").length).toBe(1)
  })

  test("a callback with no code is refused", async () => {
    const intl = await AutoClawIntlAuthPlugin({ client })
    const flow = await start(intl, "zai")
    const port = portOf(flow)
    const opened = await launch(port)

    const res = await callback(port, "zai", "", stateOf(opened.url))
    expect(res.status).toBe(400)
    expect(await res.text()).toContain("回调校验失败")
    expect(oauthCalls("login").length).toBe(0)

    await callback(port, "zai", "code-ok", stateOf(opened.url))
    expect((await flow.callback()).type).toBe("success")
  })

  test("a consent URL without a state cancels the sign-in", async () => {
    const intl = await AutoClawIntlAuthPlugin({ client })
    fake.state.oauthUrl = "https://auth.example.test/oauth"
    const flow = await start(intl)
    const port = portOf(flow)
    const opened = await launch(port)
    expect(opened.error).toBe("上游授权页地址缺少 state，已取消登录")
    const result = await flow.callback()
    expect(result.type).toBe("failed")
    expect(result.error).toContain("缺少 state")
    expect(oauthCalls("login").length).toBe(0)
    expect(await waitBindable(port)).toBe(true)
  })
})

// ── the display name ──────────────────────────────────────────────────────

describe("the 国际版 display name", () => {
  // run one full sign-in against the 国际版 fake deployment and hand back the
  // authorize callback's verdict
  const signIn = async () => {
    process.env.AUTOCLAW_INTL_USERAPI_BASE_URL = fake.intlBase
    const intl = await AutoClawIntlAuthPlugin({ client })
    const flow = await start(intl)
    const port = portOf(flow)
    const opened = await launch(port)
    await callback(port, "zai", "code-ok", stateOf(opened.url))
    return flow.callback()
  }

  test("user_name 'None' falls back to the profile email's local part", async () => {
    const result = await signIn()
    expect(result.type).toBe("success")
    expect(result.name).toBe("tester")
    expect(result.accountId).toBe("tester")
    expect(fake.intlState.profileCalls).toBe(1)
    expect(fake.intlState.lastProfileBody).toEqual({
      source_id: "autoclaw",
      device_id: result.deviceId,
    })
    expect(fake.intlState.lastProfileHeaders.authorization).toBe(`Bearer ${fake.intlState.oauthAccess}`)
  })

  test("a failing profile read falls back to {vendor}-{userId first 8}", async () => {
    fake.intlState.oauthUserId = ["1", "3", "3", "e", "8", "b", "7", "4"].join("")
    fake.intlState.profileStatus = 500
    const result = await signIn()
    expect(result.type).toBe("success")
    expect(result.name).toBe("zai-133e8b74")
    expect(result.accountId).toBe("zai-133e8b74")
    expect(fake.intlState.profileCalls).toBe(1)
  })

  test("a real user_name is used without reading the profile", async () => {
    fake.intlState.oauthUserName = "Real User"
    const result = await signIn()
    expect(result.type).toBe("success")
    expect(result.name).toBe("Real User")
    expect(result.accountId).toBe("Real User")
    expect(fake.intlState.profileCalls).toBe(0)
  })
})

// ── the local routes ──────────────────────────────────────────────────────

describe("the local guide service", () => {
  test("a foreign Host is refused with 403", async () => {
    const intl = await AutoClawIntlAuthPlugin({ client })
    const flow = await start(intl)
    const port = portOf(flow)
    const res = await new Promise((resolve, reject) => {
      const req = httpRequest({ host: "127.0.0.1", port, path: "/", method: "GET", headers: { Host: `evil.example:${port}` } }, (r) => {
        let body = ""
        r.on("data", (c) => (body += c))
        r.on("end", () => resolve({ status: r.statusCode, body }))
      })
      req.on("error", reject)
      req.end()
    })
    expect(res.status).toBe(403)
    // finish the session so its port is released
    const opened = await launch(port)
    await callback(port, "zai", "code-ok", stateOf(opened.url))
    await flow.callback()
  })

  test("/captcha-config returns step ①'s payload as received", async () => {
    const intl = await AutoClawIntlAuthPlugin({ client })
    const flow = await start(intl)
    const port = portOf(flow)
    const res = await get(port, "/captcha-config")
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      enabled: true,
      region: "cn",
      prefix: "x",
      scene_id: "s",
      captcha_supplier: "aliyun",
    })
    const opened = await launch(port)
    await callback(port, "zai", "code-ok", stateOf(opened.url))
    await flow.callback()
  })

  test("the guide page is served on the localhost Host form too, and POST routes reject other methods/bodies", async () => {
    const intl = await AutoClawIntlAuthPlugin({ client })
    const flow = await start(intl)
    const port = portOf(flow)
    const local = await new Promise((resolve, reject) => {
      const req = httpRequest({ host: "127.0.0.1", port, path: "/", method: "GET", headers: { Host: `localhost:${port}` } }, (r) => {
        let body = ""
        r.on("data", (c) => (body += c))
        r.on("end", () => resolve({ status: r.statusCode, body }))
      })
      req.on("error", reject)
      req.end()
    })
    expect(local.status).toBe(200)
    expect(local.body).toContain("继续授权")
    const notAllowed = await get(port, "/captcha")
    expect(notAllowed.status).toBe(405)
    const notJson = await fetch(`http://127.0.0.1:${port}/open-auth`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "hello",
    })
    expect(notJson.status).toBe(400)
    // finish the session to release the port
    const opened = await launch(port)
    await callback(port, "zai", "code-ok", stateOf(opened.url))
    await flow.callback()
  })

  test("/open-auth without a receipt says to verify first", async () => {
    const intl = await AutoClawIntlAuthPlugin({ client })
    const flow = await start(intl)
    const port = portOf(flow)
    const res = await post(port, "/open-auth", {})
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: "请先完成安全验证" })
    expect(oauthCalls("url").length).toBe(0)
    // the session survives, so the page can still verify and continue
    const opened = await launch(port)
    await callback(port, "zai", "code-ok", stateOf(opened.url))
    expect((await flow.callback()).type).toBe("success")
  })

  test("the guide page carries no token and its script parses", async () => {
    const intl = await AutoClawIntlAuthPlugin({ client })
    const flow = await start(intl)
    const port = portOf(flow)
    const html = await (await get(port, "/")).text()
    expect(html).toContain("继续授权")
    expect(html).toContain("AliyunCaptcha.js")
    expect(html).not.toContain(fake.state.oauthAccess)
    expect(html).not.toContain(fake.state.oauthRefresh)
    const script = html.split("<script>")[1].split("</script>")[0]
    expect(() => new Function(script)).not.toThrow()
    const opened = await launch(port)
    await callback(port, "zai", "code-ok", stateOf(opened.url))
    await flow.callback()
  })
})

// ── business codes ────────────────────────────────────────────────────────

describe("business codes", () => {
  test("631002 (missing risk check) reads as a captcha failure, not the vendor's version text", async () => {
    const intl = await AutoClawIntlAuthPlugin({ client })
    fake.state.oauthUrlCode = 631_002
    const flow = await start(intl)
    const port = portOf(flow)
    const opened = await launch(port)
    expect(opened.error).toContain("安全验证未通过")
    expect(opened.error).not.toContain("停止服务")
    const result = await flow.callback()
    expect(result.type).toBe("failed")
    expect(result.error).toContain("安全验证未通过")
    expect(await waitBindable(port)).toBe(true)
  })

  test("630014 (failed risk check) reads the same way", async () => {
    const intl = await AutoClawIntlAuthPlugin({ client })
    fake.state.oauthUrlCode = 630_014
    const flow = await start(intl)
    const port = portOf(flow)
    const opened = await launch(port)
    expect(opened.error).toContain("安全验证未通过")
    expect(opened.error).not.toContain("审核失败")
    expect((await flow.callback()).type).toBe("failed")
  })

  test("631001 (bad authorization code) says the code is invalid or expired", async () => {
    const intl = await AutoClawIntlAuthPlugin({ client })
    fake.state.oauthCode = "code-other"
    const flow = await start(intl)
    const port = portOf(flow)
    const opened = await launch(port)
    await callback(port, "zai", "code-ok", stateOf(opened.url))
    const result = await flow.callback()
    expect(result.type).toBe("failed")
    expect(result.error).toContain("授权码无效或已过期")
  })
})

// ── session lifetime ──────────────────────────────────────────────────────

describe("session lifetime", () => {
  test("the session times out and releases its port", async () => {
    settings.sessionTtlMs = 60
    const intl = await AutoClawIntlAuthPlugin({ client })
    const flow = await start(intl)
    const port = portOf(flow)
    const result = await flow.callback()
    expect(result.type).toBe("failed")
    expect(result.error).toContain("登录已超时")
    expect(await waitBindable(port)).toBe(true)
  })

  test("the port is released once the sign-in completes", async () => {
    const intl = await AutoClawIntlAuthPlugin({ client })
    const flow = await start(intl)
    const port = portOf(flow)
    const opened = await launch(port)
    await callback(port, "zai", "code-ok", stateOf(opened.url))
    expect((await flow.callback()).type).toBe("success")
    expect(await waitBindable(port)).toBe(true)
  })
})

// ── pasted tokens ─────────────────────────────────────────────────────────

describe("pasted tokens (国际版)", () => {
  test("behaves like the 国内版 form and reports source manual", async () => {
    const intl = await AutoClawIntlAuthPlugin({ client })
    const result = await intl.auth.methods[1].authorize({ access: "Bearer pasted-intl", refresh: "r", deviceId: "d" })
    expect(result).toEqual({
      type: "success",
      refresh: "r",
      access: "pasted-intl",
      expires: 0,
      deviceId: "d",
      source: "manual",
    })
    const cn = await AutoClawAuthPlugin({ client })
    const cnResult = await cn.auth.methods.find((m) => m.label === "手动粘贴 token（Paste tokens）").authorize({
      access: "Bearer pasted-intl",
      refresh: "r",
      deviceId: "d",
    })
    expect(cnResult).toEqual(result)
  })

  test("a bare access token is accepted (renewal is the user's problem)", async () => {
    const intl = await AutoClawIntlAuthPlugin({ client })
    const bare = "eyJhbGciOiJub25lIn0.eyJleHAiOjQxMDI0NDQ4MDB9.sig"
    const result = await intl.auth.methods[1].authorize({ access: bare })
    expect(result.type).toBe("success")
    expect(result.refresh).toBe("")
    expect((await intl.auth.methods[1].authorize({ access: "" })).type).toBe("failed")
  })
})
