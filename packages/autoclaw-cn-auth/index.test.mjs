import { describe, test, expect, beforeAll, afterAll, beforeEach } from "bun:test"
import { Database } from "bun:sqlite"
import { createHash } from "node:crypto"
import { rmSync, mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AutoClawAuthPlugin, _internal } from "./index.mjs"
import { fakeAutoClaw } from "./fake.mjs"

// every test runs against the fake upstream in fake.mjs: no network, no real
// token ever leaves this process

let fake
let plugin
let saved = {}
let tmpDir
let usageSeq = 0
const client = { auth: { set: async ({ body }) => (saved = body) } }
const getAuth = async () => saved

beforeAll(async () => {
  fake = fakeAutoClaw()
  tmpDir = mkdtempSync(join(tmpdir(), "autoclaw-auth-test-"))
  const dbPath = join(tmpDir, "agent2api.db")
  const db = new Database(dbPath)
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
      name: "138****8000",
      userId: "20260001",
    }),
  ])
  db.close()
  process.env.AUTOCLAW_USERAPI_BASE_URL = fake.base
  process.env.AUTOCLAW_UPSTREAM_BASE_URL = fake.proxyBase
  process.env.AGENT2API_DB = dbPath
  // the user-info fallback host: a closed loopback port, so a failed login
  // event never reaches the real vendor in a test
  process.env.AUTOCLAW_USERINFO_ALT_BASE_URL = "http://127.0.0.1:1"
})

afterAll(() => {
  fake.server.stop(true)
  rmSync(tmpDir, { recursive: true, force: true })
  delete process.env.AUTOCLAW_USERINFO_ALT_BASE_URL
})

beforeEach(async () => {
  fake.state.reset()
  saved = { type: "oauth", access: fake.state.access, refresh: fake.state.refresh, deviceId: fake.state.deviceId, expires: Date.now() + 3600e3, accountId: "138****8000", name: "138****8000", source: "agent2api" }
  plugin = await AutoClawAuthPlugin({ client })
  // never touch the real ~/.config/magpie: every test gets its own state file
  _internal.setUsageStatePath(join(tmpDir, `usage-${++usageSeq}.json`))
  _internal.campaignCache.clear()
  _internal.cardCache.clear()
})

describe("sign-in methods", () => {
  test("imports the agent2api account, read-only", async () => {
    const method = plugin.auth.methods.find((m) => m.label.includes("agent2api"))
    expect(method).toBeTruthy()
    const flow = method.authorize()
    const result = await flow.callback()
    expect(result.type).toBe("success")
    expect(result.access).toBe(fake.state.access)
    expect(result.refresh).toBe(fake.state.refresh)
    expect(result.deviceId).toBe(fake.state.deviceId)
    expect(result.source).toBe("agent2api")
  })

  test("SMS: sends the code, then trades it for a token pair", async () => {
    const method = plugin.auth.methods.find((m) => m.label.includes("SMS"))
    const flow = await method.authorize({ phone: "138 0013 8000" }) // spaces tolerated
    expect(flow.method).toBe("code")
    expect(flow.instructions).toContain("已发送")
    expect(fake.state.sendCodeCalls.length).toBe(1)
    expect(fake.state.sendCodeCalls[0].source_id).toBe("autoclaw")
    // a wrong code fails with a readable reason
    const wrong = await flow.callback("000000")
    expect(wrong.type).toBe("failed")
    const result = await flow.callback("123456")
    expect(result.type).toBe("success")
    expect(result.access).toBe(fake.state.access)
    expect(result.expires).toBeGreaterThan(Date.now() + 3000e3)
    expect(result.accountId).toBe("138****8000")
    // the code goes up as a number, not a string (the vendor rejects strings)
    const ok = fake.state.loginCalls[fake.state.loginCalls.length - 1]
    expect(ok.code).toBe(123456)
    expect(ok.platform).toBe("web")
    expect(ok.source_id).toBe("autoclaw")
  })

  test("SMS: an invalid phone is refused before anything is sent", async () => {
    const method = plugin.auth.methods.find((m) => m.label.includes("SMS"))
    const bad = await method.authorize({ phone: "12345" })
    expect(bad.type).toBe("failed")
    expect(fake.state.sendCodeCalls.length).toBe(0)
  })

  test("manual paste works, and the access token is Bearer-stripped", async () => {
    const method = plugin.auth.methods.find((m) => m.label.includes("Paste"))
    const result = await method.authorize({ access: "Bearer pasted", refresh: "r", deviceId: "d" })
    expect(result.type).toBe("success")
    expect(result.access).toBe("pasted")
    expect(result.refresh).toBe("r")
    expect(result.deviceId).toBe("d")
  })
})

describe("chat", () => {
  const call = async (body) => {
    const loader = await plugin.auth.loader(getAuth)
    return loader.fetch(`${fake.proxyBase}/chat/completions`, { method: "POST", body: JSON.stringify(body) })
  }

  test("forwards with X-Authorization, the route header and a stripped body model", async () => {
    const res = await call({ model: "glm-5.3-flash", stream: true, messages: [{ role: "user", content: "hi" }] })
    expect(res.status).toBe(200)
    const text = await res.text()
    // the proxy's own model name in every frame is rewritten to the asked one
    expect(text).toContain('"model":"glm-5.3-flash"')
    expect(text).toContain("data: [DONE]")
    const h = fake.state.lastProxyHeaders
    expect(h["x-authorization"]).toBe(`Bearer ${fake.state.access}`)
    expect(h["x-request-model"]).toBe("zai_glm-5.3-flash")
    // the proxy refuses `zcode` on this path: the harness header must be gone
    expect(h["x-harness-type"]).toBeUndefined()
    expect(h["x-product"]).toBe("autoclaw")
    expect(h["x-tm"]).toBe("win")
    // body.model is the route id with its prefix stripped
    expect(fake.state.chatCalls[0].model).toBe("glm-5.3-flash")
  })

  test("a known prefix is passed through as the route id", async () => {
    await call({ model: "zaicoding_glm-5.3", stream: false, messages: [] })
    expect(fake.state.lastProxyHeaders["x-request-model"]).toBe("zaicoding_glm-5.3")
    expect(fake.state.chatCalls[0].model).toBe("glm-5.3")
  })

  test("an unknown model falls back to the default route", async () => {
    const res = await call({ model: "claude-sonnet-4", stream: false, messages: [] })
    expect(res.status).toBe(200)
    expect(fake.state.lastProxyHeaders["x-request-model"]).toBe("zai_auto")
    expect(fake.state.chatCalls[0].model).toBe("auto")
  })

  test("a remote-only model (auto-fast) resolves through the catalog", async () => {
    const p = { models: {} }
    await plugin.provider.models(p, { auth: saved }) // learns zai_auto-fast
    await call({ model: "auto-fast", stream: false, messages: [] })
    expect(fake.state.lastProxyHeaders["x-request-model"]).toBe("zai_auto-fast")
    expect(fake.state.chatCalls[0].model).toBe("auto-fast")
  })

  test("a small max_tokens is lifted to 10000", async () => {
    await call({ model: "glm-5.3", stream: false, max_tokens: 1024, messages: [] })
    expect(fake.state.chatCalls[0].max_tokens).toBe(10_000)
    // an absent max_tokens is not injected
    await call({ model: "glm-5.3", stream: false, messages: [] })
    expect(fake.state.chatCalls[1].max_tokens).toBeUndefined()
  })

  test("the first system message is opened with the OpenClaw identity line", async () => {
    await call({ model: "glm-5.3", stream: false, messages: [{ role: "system", content: "You are ZCode, an interactive coding agent" }, { role: "user", content: "hi" }] })
    const first = fake.state.chatCalls[0].messages[0]
    expect(first.role).toBe("system")
    expect(first.content.startsWith(_internal.IDENTITY_LINE)).toBe(true)
    expect(first.content).toContain("## Tooling")
    // the foreign identity is rewritten so the literal gate doesn't match
    expect(first.content).not.toContain("You are ZCode")
    expect(first.content).toContain("You are an interactive coding agent")
  })

  test("the pi preamble identity line is rewritten (upstream 406 fingerprint, 2026-10-15)", async () => {
    const preamble =
      "You are an expert coding assistant operating inside pi, a coding agent harness. " +
      "You help users by reading files, executing commands, editing code, and writing new files."
    await call({ model: "glm-5.3", stream: false, messages: [{ role: "system", content: preamble }, { role: "user", content: "hi" }] })
    const first = fake.state.chatCalls[0].messages[0]
    expect(first.content).not.toContain("inside pi")
    expect(first.content).toContain("You are an expert coding assistant")
  })

  test("the pi short-form fingerprint (no appositive) is rewritten too", async () => {
    await call({ model: "glm-5.3", stream: false, messages: [{ role: "system", content: "You are an expert coding assistant operating inside pi. Check files." }, { role: "user", content: "hi" }] })
    const first = fake.state.chatCalls[0].messages[0]
    expect(first.content).not.toContain("inside pi")
    expect(first.content).toContain("You are an expert coding assistant")
  })

  test("no system message: a prefix-only one is inserted, others untouched", async () => {
    await call({ model: "glm-5.3", stream: false, messages: [{ role: "user", content: "hi" }] })
    const messages = fake.state.chatCalls[0].messages
    expect(messages[0].role).toBe("system")
    expect(messages[0].content).toBe(_internal.IDENTITY_PREFIX)
    expect(messages[1].content).toBe("hi")
  })

  test("a 401 on a fresh token is renewed once and retried", async () => {
    saved = { type: "oauth", access: "stale", refresh: fake.state.refresh, deviceId: fake.state.deviceId, expires: Date.now() + 3600e3 }
    const res = await call({ model: "glm-5.3", stream: false, messages: [] })
    expect(res.status).toBe(200)
    expect(fake.state.refreshCalls.length).toBe(1)
    expect(saved.access).toBe(fake.state.access)
  })

  test("only chat completions are served", async () => {
    const loader = await plugin.auth.loader(getAuth)
    const res = await loader.fetch(`${fake.proxyBase}/embeddings`, { method: "POST", body: "{}" })
    expect(res.status).toBe(404)
  })

  test("a 403 quota refusal becomes a 429 with the sign-in kept", async () => {
    fake.state.chatRefusal = "quota"
    const res = await call({ model: "glm-5.3", stream: false, messages: [] })
    expect(res.status).toBe(429)
    expect(res.headers.get("x-magpie-sign-in")).toBe("kept")
    const body = await res.json()
    expect(body.error.message).toContain("额度已用完")
    expect(body.error.type).toBe("rate_limit_error")
  })

  test("a 403 banned account stays a 403 with the sign-in kept", async () => {
    fake.state.chatRefusal = "banned"
    const res = await call({ model: "glm-5.3", stream: false, messages: [] })
    expect(res.status).toBe(403)
    expect(res.headers.get("x-magpie-sign-in")).toBe("kept")
    const body = await res.json()
    expect(body.error.message).toContain("banned")
    expect(body.error.type).toBe("permission_error")
  })

  test("a plain 401 is still an expired sign-in", async () => {
    fake.state.proxyStatus = 401
    const res = await call({ model: "glm-5.3", stream: false, messages: [] })
    expect(res.status).toBe(401)
    expect(res.headers.get("x-magpie-sign-in")).toBe("expired")
  })
})

describe("renewal", () => {
  test("a 400002 on /refresh degrades to /agent-refresh", async () => {
    fake.state.refreshNeedsFallback = true
    const next = await _internal.renewTokens({ access: fake.state.access, refresh: fake.state.refresh, deviceId: fake.state.deviceId })
    expect(fake.state.refreshCalls.length).toBe(1)
    expect(fake.state.agentRefreshCalls.length).toBe(1)
    expect(next.access).toBe(fake.state.access)
    expect(next.refresh).toBe(fake.state.refresh)
  })

  test("the refresh hook renews and reports the new pair", async () => {
    const next = await plugin.auth.refresh({ type: "oauth", access: fake.state.access, refresh: fake.state.refresh, deviceId: fake.state.deviceId })
    expect(next.access).toBe(fake.state.access)
    expect(next.expires).toBeGreaterThan(Date.now() + 3000e3)
  })

  test("a refused refresh token says the sign-in is gone", async () => {
    await expect(plugin.auth.refresh({ type: "oauth", access: "x", refresh: "wrong" })).rejects.toThrow(/失效|刷新失败/)
  })
})

describe("checkin", () => {
  // the one task still pressed (the inspiration-center task is retired: the
  // server marks it completed but never paid it — no press, no message)
  const pressed = () => fake.state.taskCalls.map((c) => c.task_id)

  test("user-info runs first, then the daily task, and the message has no miss note", async () => {
    const result = await plugin.auth.checkin(getAuth)
    expect(result.outcome).toBe("claimed")
    expect(result.credit).toBe(200)
    expect(result.message).toContain("签到成功，获得 200 积分")
    expect(result.message).not.toContain("灵感中心")
    expect(result.message).not.toContain("活动奖励未触发")

    // the official desktop fingerprint reached the fake
    expect(fake.state.userInfoCalls.length).toBe(1)
    expect(fake.state.userInfoCalls[0]).toMatchObject({ source_id: "autoclaw", device_id: fake.state.deviceId })
    const h = fake.state.lastUserInfoHeaders
    expect(h["user-agent"]).toBe("AutoClaw/2.2.0 (win-x64)")
    expect(h["x-version"]).toBe("2.2.0")
    expect(h["x-tm"]).toBe("win-x64")
    expect(h["x-channel"]).toBe("AutoClaw20")
    expect(h["x-product"]).toBe("autoclaw")
    expect(h["x-lang"]).toBe("zh-CN")
    expect(h["authorization"]).toBe(`Bearer ${fake.state.access}`)
    expect(h["x-auth-sign"]).toBe(
      createHash("md5").update(`100003&${h["x-auth-timestamp"]}&38d2391985e2369a5fb8227d8e6cd5e5`).digest("hex"),
    )

    expect(pressed()).toEqual(["daily_signin"])
    expect(fake.state.taskListCalls).toBe(1)
  })

  test("a second press the same day is 'done'", async () => {
    await plugin.auth.checkin(getAuth)
    const again = await plugin.auth.checkin(getAuth)
    expect(again.outcome).toBe("done")
    expect(again.credit).toBe(0)
    expect(again.message).toContain("已签到")
    // the task list reports it completed: the task is not pressed again
    expect(pressed()).toEqual(["daily_signin"])
  })

  test("user-info failure is reported but never blocks the check-in", async () => {
    fake.state.userInfoCode = 500_001
    const result = await plugin.auth.checkin(getAuth)
    expect(result.outcome).toBe("claimed")
    expect(result.credit).toBe(200)
    expect(result.message).toContain("签到成功，获得 200 积分")
    expect(result.message.endsWith("活动奖励未触发（登录未上报）")).toBe(true)
  })

  test("a completed daily_signin in the task list is skipped and the day is 'done'", async () => {
    fake.state.signinDone = true
    const result = await plugin.auth.checkin(getAuth)
    expect(result.outcome).toBe("done")
    expect(result.credit).toBe(0)
    expect(pressed()).toEqual([])
    expect(result.message).toContain("今天已签到")
  })

  test("an empty task list is 'inactive' with nothing pressed", async () => {
    fake.state.taskListMode = "empty"
    const result = await plugin.auth.checkin(getAuth)
    expect(result.outcome).toBe("inactive")
    expect(result.message).toBe("当前没有签到活动")
    expect(pressed()).toEqual([])
  })

  test("an unanswered task list falls back to pressing the task", async () => {
    fake.state.taskListMode = "error"
    const result = await plugin.auth.checkin(getAuth)
    expect(result.outcome).toBe("claimed")
    expect(result.credit).toBe(200)
    expect(pressed()).toEqual(["daily_signin"])
  })

  test("a 403 quota on the task list throws {quota, signIn:kept} without renewing", async () => {
    fake.state.taskListMode = "quota"
    await expect(plugin.auth.checkin(getAuth)).rejects.toMatchObject({ quota: true, signIn: "kept" })
    expect(fake.state.refreshCalls.length).toBe(0)
    expect(pressed()).toEqual([])
  })

  test("a 403 ban on the task list throws {banned, signIn:kept} without renewing", async () => {
    fake.state.taskListMode = "banned"
    await expect(plugin.auth.checkin(getAuth)).rejects.toMatchObject({ banned: true, signIn: "kept" })
    expect(fake.state.refreshCalls.length).toBe(0)
    expect(pressed()).toEqual([])
  })

  test("a failing sign-in task is 'failed' with the upstream's reason", async () => {
    fake.state.signinError = 500_001
    const result = await plugin.auth.checkin(getAuth)
    expect(result.outcome).toBe("failed")
    expect(result.credit).toBe(0)
    expect(result.message).toContain("签到失败")
  })

  test("an auth business code on the task ends the check-in as expired", async () => {
    fake.state.signinError = 410_000
    await expect(plugin.auth.checkin(getAuth)).rejects.toThrow(/失效/)
    // the expired press stops there: nothing more is attempted
    expect(pressed()).toEqual(["daily_signin"])
  })

  test("an expired sign-in says so", async () => {
    // a spent refresh token: the near-expiry renewal is what fails
    saved = { type: "oauth", access: "stale", refresh: "wrong", expires: Date.now() + 1_000 }
    await expect(plugin.auth.checkin(getAuth)).rejects.toThrow(/失效/)
  })
})

describe("checkin activity reward", () => {
  const pressed = () => fake.state.taskCalls.map((c) => c.task_id)
  // the vendor's ledger timestamp shape (+08:00), so the Beijing day is clear
  const beijingIso = (ms = Date.now()) => new Date(ms + 8 * 3600e3).toISOString().replace(/\.\d+Z$/, "+08:00")
  const activityEntry = (over = {}, md = {}) => ({
    wallet_id: "w-login",
    wallet_scope: "campaign",
    mutation_type: "credit",
    amount: 10000,
    occurred_at: beijingIso(),
    metadata: {
      event_type: "autoclaw_user_active",
      activity_id: "autoclaw_user_active_reward_202611",
      description: "每周限时激励",
      ...md,
    },
    ...over,
  })

  test("a payout already in today's ledger skips user-info and is reported", async () => {
    fake.state.campaignEntries = [activityEntry()]
    const result = await plugin.auth.checkin(getAuth)
    // the login event is not fired: the desktop client already paid it
    expect(fake.state.userInfoCalls.length).toBe(0)
    expect(fake.state.lastUserInfoHeaders).toBeNull()
    expect(result.outcome).toBe("claimed")
    expect(result.credit).toBe(200) // the activity payout never counts as credit
    expect(result.message).toContain("活动奖励已到账 +10,000（每周限时激励）")
    expect(result.message).not.toContain("活动奖励未触发")
    // both tasks still run
    expect(pressed()).toEqual(["daily_signin"])
  })

  test("no payout yet: user-info pays it, the read-back reports it and the cache drops", async () => {
    fake.state.creditOnUserInfo = { amount: 10000, description: "每周限时激励" }
    // prime the display cache with the (still empty) ledger
    await plugin.auth.usage(getAuth)
    expect(fake.state.ledgerCalls).toBe(1)
    const result = await plugin.auth.checkin(getAuth)
    expect(fake.state.userInfoCalls.length).toBe(1)
    expect(result.outcome).toBe("claimed")
    expect(result.credit).toBe(200)
    expect(result.message).toContain("活动奖励已到账 +10,000（每周限时激励）")
    // live read before the trigger + one read-back after it
    expect(fake.state.ledgerCalls).toBe(3)
    // the login event may have just paid: the display cache is dropped
    await plugin.auth.usage(getAuth)
    expect(fake.state.ledgerCalls).toBe(4)
  })

  test("no payout and a failed login event: the miss note is appended, tasks unaffected", async () => {
    fake.state.userInfoCode = 500_001
    const result = await plugin.auth.checkin(getAuth)
    expect(result.outcome).toBe("claimed")
    expect(result.credit).toBe(200)
    expect(result.message).toContain("签到成功，获得 200 积分")
    expect(result.message.endsWith("活动奖励未触发（登录未上报）")).toBe(true)
    expect(pressed()).toEqual(["daily_signin"])
    // no read-back after a failed trigger
    expect(fake.state.ledgerCalls).toBe(1)
  })

  test("a failed ledger read leaves the message clean and the check-in intact", async () => {
    fake.state.ledgerStatus = 500
    const result = await plugin.auth.checkin(getAuth)
    expect(result.outcome).toBe("claimed")
    expect(result.credit).toBe(200)
    // the login event is still attempted, the tasks still run
    expect(fake.state.userInfoCalls.length).toBe(1)
    expect(pressed()).toEqual(["daily_signin"])
    // unknown is not 「未触发」: the activity segment is absent entirely
    expect(result.message).not.toContain("活动奖励")
  })

  test("two activities pay out: labels collapse to a count and the amounts sum", async () => {
    fake.state.campaignEntries = [
      activityEntry({ wallet_id: "w-a", amount: 10000 }, { description: "每周限时激励" }),
      activityEntry({ wallet_id: "w-b", amount: 500 }, { description: "新手 Day 1/7" }),
    ]
    const result = await plugin.auth.checkin(getAuth)
    expect(fake.state.userInfoCalls.length).toBe(0)
    expect(result.message).toContain("活动奖励已到账 +10,500（2 个活动）")
    expect(result.credit).toBe(200)
  })
})

describe("todayActivityReward", () => {
  const now = Date.parse("2026-11-25T04:00:00Z") // Beijing 2026-11-25 12:00
  const row = (over = {}, md = {}) => ({
    wallet_scope: "campaign",
    mutation_type: "credit",
    amount: 500,
    occurred_at: "2026-11-25T11:52:16.804+08:00",
    metadata: { event_type: "autoclaw_user_active", description: "每周限时激励", ...md },
    ...over,
  })

  test("only today's matching campaign credits are counted", () => {
    const entries = [
      row(),
      // the same activity, but yesterday's Beijing day
      row({ occurred_at: "2026-11-24T23:59:59+08:00" }),
      // another family: the check-in task itself is not a login payout
      row({}, { event_type: "autoclaw_checkin_daily" }),
      // not a credit
      row({ mutation_type: "debit" }),
      // not the campaign wallet (the server may ignore the filter)
      row({ wallet_scope: "daily" }),
      // no readable timestamp: conservatively skipped
      row({ occurred_at: null }),
    ]
    expect(_internal.todayActivityReward(entries, now)).toEqual({ amount: 500, labels: ["每周限时激励"], count: 1 })
    expect(_internal.todayActivityReward([], now)).toBeNull()
    expect(_internal.todayActivityReward(null, now)).toBeNull()
  })

  test("activity_id is the fallback without event_type, and the signup-day family counts", () => {
    const entries = [
      row(
        { amount: 20000 },
        { event_type: undefined, activity_id: "autoclaw_user_active_bonus_20261125", description: "一次性大礼包" },
      ),
      row(
        { amount: 10000 },
        { event_type: "autoclaw_user_signup_day_2", activity_id: "autoclaw_new_user_day_1_to_7_bonus", description: "新手 Day 2/7" },
      ),
      // no event_type and an unknown activity_id: not a payout
      row({ amount: 5000 }, { event_type: undefined, activity_id: "autoclaw_checkin_daily_202611" }),
    ]
    const reward = _internal.todayActivityReward(entries, now)
    expect(reward.amount).toBe(30000)
    expect(reward.count).toBe(2)
    expect(reward.labels.length).toBe(2)
  })

  test("a payout with no description still counts, without a label", () => {
    expect(_internal.todayActivityReward([row({}, { description: "" })], now)).toEqual({ amount: 500, labels: [], count: 1 })
  })

  test("labels are de-duplicated, truncated to 40 chars and stripped of the credit suffix", () => {
    const description = `${"超长活动名".repeat(12)} +12,345 credits`
    const reward = _internal.todayActivityReward([row({}, { description }), row({}, { description })], now)
    expect(reward.labels.length).toBe(1)
    expect(reward.labels[0].length).toBe(40)
    expect(reward.labels[0]).not.toContain("credits")
  })
})

describe("usage", () => {
  const webWindow = (usage) => usage.windows.find((w) => w.name === "网页版快捷登录")
  const balanceWindow = (usage) => usage.windows.find((w) => w.name === "积分余额")
  const campaignWindow = (usage) => usage.windows.find((w) => w.name === "活动积分")

  test("windows are ordered check-in → balance → campaign → web, with a wallet breakdown", async () => {
    const usage = await plugin.auth.usage(getAuth)
    expect(usage.signIn).toBe("kept")
    expect(usage.windows.map((w) => w.name)).toEqual(["每日签到", "积分余额", "网页版快捷登录"])
    expect(usage.windows[0].display).toBe("今日未签（+200）")
    const balance = balanceWindow(usage)
    expect(balance.balance).toBe(12700)
    expect(balance.unit).toBe("积分")
    // a pure balance reads `balance`, never `used`
    expect(balance.used).toBeUndefined()
    expect(usage.balance).toBe("12,700 积分（赠送积分 200 · 通用积分 12,500）")
    // the hidden wallet (display:false) contributes nothing
    expect(usage.balance).not.toContain("999")
    expect(fake.state.walletCalls).toBe(1)
  })

  test("the web entry is a fixed short hint and carries no token", async () => {
    const usage = await plugin.auth.usage(getAuth)
    const web = webWindow(usage)
    expect(web.aside).toBe(true)
    expect(web.used).toBeUndefined()
    expect(web.display).toBe(_internal.webEntryHintText)
    expect(web.display).toBe("打开网页版：bunx magpie-autoclaw-cn-auth web")
    // the GUI truncates a long `display` and offers no copy action, so the
    // token link must never land there (web.mjs prints it instead)
    expect(web.display).not.toContain("autoglm_token")
    expect(web.display).not.toContain(fake.state.access)
    expect(JSON.stringify(usage.windows)).not.toContain(encodeURIComponent(fake.state.access))
    // host.js drops unknown window fields: nothing invented
    expect(Object.keys(web).sort()).toEqual(["aside", "display", "name"])
  })

  test("a near-expiry token still renews before the card is built", async () => {
    saved = { type: "oauth", access: "stale-token", refresh: fake.state.refresh, deviceId: fake.state.deviceId, expires: Date.now() + 30_000 }
    const usage = await plugin.auth.usage(getAuth)
    expect(fake.state.refreshCalls.length).toBe(1)
    expect(saved.access).toBe(fake.state.access)
    // the renewed token is used, but the window stays the hint
    expect(webWindow(usage).display).toBe(_internal.webEntryHintText)
    expect(webWindow(usage).display).not.toContain(fake.state.access)
  })

  test("a custom web host no longer changes the window text", async () => {
    process.env.AUTOCLAW_WEB_BASE_URL = "https://web.example.test/"
    try {
      const usage = await plugin.auth.usage(getAuth)
      expect(webWindow(usage).display).toBe(_internal.webEntryHintText)
      // the link builder still honours the override (web.mjs prints that link)
      expect(_internal.webEntryUrl(fake.state.access)).toBe(
        `https://web.example.test/?autoglm_token=${encodeURIComponent(fake.state.access)}`,
      )
    } finally {
      delete process.env.AUTOCLAW_WEB_BASE_URL
    }
  })

  test("the campaign ledger reconciles per wallet instance and filters non-campaign rows", async () => {
    const now = Math.floor(Date.now() / 1000)
    fake.state.campaignEntries = [
      { wallet_id: "w1", wallet_scope: "campaign", mutation_type: "credit", amount: 5000, wallet_expires_at: now + 3 * 86400, metadata: { description: "AutoClaw 用户登录奖励 +5000 credits" } },
      { wallet_id: "w1", wallet_scope: "campaign", mutation_type: "debit", amount: 1000, wallet_expires_at: now + 3 * 86400 },
      // an instance whose credit row fell out of the window: 0 left, expiry still counts
      { wallet_id: "w2", wallet_scope: "campaign", mutation_type: "expire", amount: 7711, wallet_expires_at: now - 86400 },
      // the server ignores the scope filter: a non-campaign row must be dropped
      { wallet_id: "w3", wallet_scope: "daily", mutation_type: "credit", amount: 9999, metadata: { description: "非活动" } },
    ]
    const usage = await plugin.auth.usage(getAuth)
    expect(usage.windows.map((w) => w.name)).toEqual(["每日签到", "积分余额", "活动积分", "网页版快捷登录"])
    const campaign = campaignWindow(usage)
    expect(campaign.display).toBe("剩 4,000（AutoClaw 用户登录奖励） · 已领 5,000 · 过期 7,711（近期）")
    // never a second balance-bearing window
    expect(campaign.balance).toBeUndefined()
    expect(Object.keys(campaign).sort()).toEqual(["aside", "display", "name", "used"])
    // the soonest lapse is marked on the balance window, capped at the total
    const balance = balanceWindow(usage)
    expect(balance.runsOutAt).toBe(new Date((now + 3 * 86400) * 1000).toISOString())
    expect(balance.runsOut).toBe(4000)
    expect(fake.state.ledgerCalls).toBe(1)
  })

  test("an empty ledger adds no activity row", async () => {
    fake.state.campaignEntries = []
    const usage = await plugin.auth.usage(getAuth)
    expect(campaignWindow(usage)).toBeUndefined()
    expect(balanceWindow(usage).balance).toBe(12700)
  })

  test("a failing ledger omits the row without caching the failure", async () => {
    fake.state.ledgerStatus = 500
    const first = await plugin.auth.usage(getAuth)
    expect(campaignWindow(first)).toBeUndefined()
    expect(balanceWindow(first).balance).toBe(12700)
    expect(fake.state.ledgerCalls).toBe(1)
    // not cached: the next usage retries at once
    await plugin.auth.usage(getAuth)
    expect(fake.state.ledgerCalls).toBe(2)
    // once it answers, the row appears
    fake.state.ledgerStatus = 0
    const now = Math.floor(Date.now() / 1000)
    fake.state.campaignEntries = [
      { wallet_id: "w1", wallet_scope: "campaign", mutation_type: "credit", amount: 5000, wallet_expires_at: now + 86400, metadata: { description: "AutoClaw 用户登录奖励" } },
    ]
    const third = await plugin.auth.usage(getAuth)
    expect(campaignWindow(third).display).toContain("剩 5,000")
    expect(fake.state.ledgerCalls).toBe(3)
  })

  test("a successful ledger read is cached for 10 minutes and user-info clears it", async () => {
    const now = Math.floor(Date.now() / 1000)
    fake.state.campaignEntries = [
      { wallet_id: "w1", wallet_scope: "campaign", mutation_type: "credit", amount: 5000, wallet_expires_at: now + 86400, metadata: { description: "AutoClaw 用户登录奖励" } },
    ]
    await plugin.auth.usage(getAuth)
    await plugin.auth.usage(getAuth)
    expect(fake.state.ledgerCalls).toBe(1)
    // a successful login event may have just paid a reward: the cache goes
    // (the check-in's own reads are live: pre-payout + read-back)
    await plugin.auth.checkin(getAuth)
    expect(fake.state.ledgerCalls).toBe(3)
    await plugin.auth.usage(getAuth)
    expect(fake.state.ledgerCalls).toBe(4)
  })

  test("an invalid total_balance is an error, never recorded as 0", async () => {
    fake.state.walletTotal = null
    const usage = await plugin.auth.usage(getAuth)
    expect(usage).toEqual({ error: "积分响应异常", windows: [] })
  })

  test("this round's spend: nothing on the first read, a new round on a rise, spent on a fall", async () => {
    const first = await plugin.auth.usage(getAuth)
    expect(first.windows.map((w) => w.name)).not.toContain("本轮消耗")

    fake.state.walletTotal = 13000
    const risen = await plugin.auth.usage(getAuth)
    // any rise starts a new round: peak = total, used = 0
    expect(risen.windows.map((w) => w.name)).not.toContain("本轮消耗")

    fake.state.walletTotal = 12000
    const spent = await plugin.auth.usage(getAuth)
    const row = spent.windows.find((w) => w.name === "本轮消耗")
    expect(row).toBeTruthy()
    expect(row.used).toBe(7.7) // 1000 / 13000
    expect(row.amount).toBe(1000)
    expect(row.limit).toBe(13000)
    expect(row.aside).toBe(true)
    expect(row.display).toBe("1,000 / 13,000 积分 · 今日 -1,000 · 今日 +300")
    expect(Object.keys(row).sort()).toEqual(["amount", "aside", "display", "limit", "name", "used"])
    // the balance window still carries the live total
    expect(balanceWindow(spent).balance).toBe(12000)
  })

  test("a failing usage keeps {error, signIn} and adds no window", async () => {
    saved = { type: "oauth", access: "gone", refresh: "wrong", expires: Date.now() + 3600e3 }
    const usage = await plugin.auth.usage(getAuth)
    expect(usage.error).toBeTruthy()
    expect(usage.signIn).toBe("expired")
    expect(usage.windows).toBeUndefined()
  })
})

describe("models", () => {
  test("the remote catalog is registered into the provider table", async () => {
    const p = { models: {} }
    const list = await plugin.provider.models(p, { auth: saved })
    expect(Object.keys(list)).toEqual(["glm-5.3", "glm-5.3-flash", "auto", "auto-fast"])
    expect(list["glm-5.3"].name).toBe("GLM-5.3")
    expect(list["glm-5.3"].reasoning).toBe(true)
    expect(list["glm-5.3"].tool_call).toBe(true)
    expect(list["glm-5.3"].limit).toEqual({ context: 1048576, output: 307200 })
    // creditConsumptionLevel passes through as a word, not a number
    expect(list["glm-5.3"].rate).toBe("低")
    expect(list["glm-5.3-flash"].modalities).toEqual({ input: ["text", "image"], output: ["text"] })
    expect(fake.state.catalogCalls).toBe(1)
  })

  test("without a sign-in the table is left as it was", async () => {
    const p = { models: { x: { name: "X" } } }
    const list = await plugin.provider.models(p, { auth: { type: "oauth", access: "" } })
    expect(list).toBe(p.models)
    expect(fake.state.catalogCalls).toBe(0)
  })

  test("the config hook advertises the static fallback", async () => {
    const config = {}
    await plugin.config(config)
    expect(config.provider.autoclaw.name).toBe("AutoClaw 国内版")
    expect(config.provider.autoclaw.api).toBe(fake.proxyBase)
    expect(Object.keys(config.provider.autoclaw.models)).toEqual(["glm-5.3", "glm-5.3-flash"])
  })
})

describe("signature", () => {
  test("X-Auth-Sign is md5(appId&ts&appKey), lowercase hex", () => {
    const h = _internal.userapiHeaders("tok")
    expect(h["X-Auth-Appid"]).toBe("100003")
    expect(h["X-Auth-TimeStamp"]).toMatch(/^\d{10}$/)
    expect(h["X-Auth-Sign"]).toBe(
      createHash("md5").update(`100003&${h["X-Auth-TimeStamp"]}&38d2391985e2369a5fb8227d8e6cd5e5`).digest("hex"),
    )
    expect(h.authorization).toBe("Bearer tok")
    // the account domain keeps the harness header
    expect(h["X-Harness-Type"]).toBe("zcode")
  })

  test("an empty token drops the Authorization header", () => {
    expect(_internal.userapiHeaders("").authorization).toBeUndefined()
  })
})

describe("helpers", () => {
  test("phone normalization", () => {
    expect(_internal.normalizePhone("13800138000")).toBe("13800138000")
    expect(_internal.normalizePhone("+86 138-0013-8000")).toBe("13800138000")
    expect(_internal.normalizePhone("8613800138000")).toBe("13800138000")
    expect(_internal.normalizePhone("12345")).toBeNull()
    expect(_internal.normalizePhone("12800138000")).toBe("12800138000") // second digit 2-9 is allowed by this vendor
    expect(_internal.normalizePhone("1080013800")).toBeNull()
  })

  test("code normalization requires six digits", () => {
    expect(_internal.normalizeCode("123456")).toBe(123456)
    expect(_internal.normalizeCode("000123")).toBe(123)
    expect(_internal.normalizeCode("12345")).toBeNull()
    expect(_internal.normalizeCode("abcdef")).toBeNull()
  })

  test("route id shape", () => {
    expect(_internal.isRouteId("zai_glm-5.3")).toBe(true)
    expect(_internal.isRouteId("auto-fast")).toBe(false)
    expect(_internal.isRouteId("ZAI_x")).toBe(false)
    expect(_internal.stripRoutePrefix("zaicoding_glm-5.3")).toBe("glm-5.3")
    expect(_internal.stripRoutePrefix("zai_glm-5.3-flash")).toBe("glm-5.3-flash")
    expect(_internal.stripRoutePrefix("glm-5.3")).toBe("glm-5.3")
  })

  test("catalog base sits one level above the chat proxy", () => {
    expect(_internal.configBase()).toBe(`${fake.base}/autoclaw-proxy/proxy/`)
  })

  test("the web entry URL is the web host plus an encoded token", () => {
    expect(_internal.webBase()).toBe("https://autoglm.zhipuai.cn")
    expect(_internal.webEntryUrl("a+b/c=")).toBe(`https://autoglm.zhipuai.cn/?autoglm_token=${encodeURIComponent("a+b/c=")}`)
    // a pasted "Bearer " prefix never reaches the link
    expect(_internal.webEntryUrl("Bearer tok")).toBe("https://autoglm.zhipuai.cn/?autoglm_token=tok")
  })

  test("foreign identities rewrite case-insensitively, longest first", () => {
    expect(_internal.rewriteIdentities("You are ZCode, an interactive coding agent")).toBe("You are an interactive coding agent")
    // the whole matched span is replaced, so the rewrite's own casing shows
    expect(_internal.rewriteIdentities("you are codex, based on GPT-5")).toBe("You are a coding agent, based on GPT-5")
    expect(_internal.rewriteIdentities("You are powered by the model GLM-5.4 · routing group (id: auto/glm-5.4, provider: magpie).")).toBe(
      "Current model: GLM-5.4 · routing group (id: auto/glm-5.4, provider: magpie).",
    )
    expect(_internal.rewriteIdentities("You are powered by the model named GLM-5.4 (id: auto/glm-5.4).")).toBe(
      "Current model name: GLM-5.4 (id: auto/glm-5.4).",
    )
    expect(_internal.rewriteIdentities("nothing to change")).toBe("nothing to change")
  })

  test("pi 1.11 model lines rewrite for any model, not just GLM", () => {
    expect(_internal.rewriteIdentities("You are powered by the model DeepSeek V4.1 Flash.")).toBe("Current model: DeepSeek V4.1 Flash.")
    expect(_internal.rewriteIdentities("you are powered by the model glm-5.4.")).toBe("Current model: glm-5.4.")
  })

  test("foreign identity rewrites keep a non-ASCII prefix intact", () => {
    expect(_internal.rewriteIdentities("中文中文 You are powered by the model GLM-5.4.")).toBe("中文中文 Current model: GLM-5.4.")
    expect(_internal.rewriteIdentities("中文 You are ZCode, an interactive coding agent")).toBe("中文 You are an interactive coding agent")
  })

  test("mixed Chinese and multiple identity rules leave the Chinese verbatim", () => {
    const input =
      "前言：中文上下文\nYou are ZCode, an interactive coding agent\n中文说明：继续\nYou are powered by the model GLM-5.4."
    expect(_internal.rewriteIdentities(input)).toBe(
      "前言：中文上下文\nYou are an interactive coding agent\n中文说明：继续\nCurrent model: GLM-5.4.",
    )
  })

  test("a number user_id in JWT claims still yields an end time", () => {
    const tok = fake.jwt(Math.floor(Date.now() / 1000) + 60, "20260001", "d")
    expect(_internal.jwtEnd(tok)).toBeGreaterThan(Date.now() + 50_000)
    expect(_internal.jwtEnd("not-a-jwt")).toBe(0)
  })

  test("fmtPoints groups thousands without a locale", () => {
    expect(_internal.fmtPoints(0)).toBe("0")
    expect(_internal.fmtPoints(200)).toBe("200")
    expect(_internal.fmtPoints(4000)).toBe("4,000")
    expect(_internal.fmtPoints(12700)).toBe("12,700")
    expect(_internal.fmtPoints(1234567)).toBe("1,234,567")
  })

  test("campaign labels drop the trailing credit amount", () => {
    expect(_internal.campaignLabel({}, { description: "AutoClaw 用户登录奖励 +5000 credits" })).toBe("AutoClaw 用户登录奖励")
    expect(_internal.campaignLabel({}, { description: "AutoClaw Weekly Perks +4,000 积分" })).toBe("AutoClaw Weekly Perks")
    expect(_internal.campaignLabel({ description: "纯活动名" }, {})).toBe("纯活动名")
  })

  test("campaign breakdown counts a window-out instance as 0 and its expiry as expired", () => {
    const now = 1_000_000
    const camp = _internal.campaignBreakdown(
      [
        { wallet_id: "a", wallet_scope: "campaign", mutation_type: "credit", amount: 5000, wallet_expires_at: now / 1000 + 100, metadata: { description: "活动 A +5000 credits" } },
        { wallet_id: "a", wallet_scope: "campaign", mutation_type: "debit", amount: 1000 },
        { wallet_id: "b", wallet_scope: "campaign", mutation_type: "expire", amount: 700 },
        { wallet_id: "c", wallet_scope: "monthly", mutation_type: "credit", amount: 9000 },
        { wallet_id: "d", wallet_scope: "campaign", mutation_type: "hold", amount: 50 },
      ],
      now,
    )
    expect(camp).toEqual({ claimed: 5000, expired: 700, remaining: 4000, labels: ["活动 A"], lapseAt: (now / 1000 + 100) * 1000, lapsing: 4000 })
    expect(_internal.campaignBreakdown([])).toBeNull()
  })

  test("the device id prefers the stored one, then the access/refresh JWT claims", () => {
    const exp = Math.floor(Date.now() / 1000) + 3600
    const access = fake.jwt(exp, "u", "dev-access")
    const refresh = fake.jwt(exp, "u", "dev-refresh")
    expect(_internal.accountDeviceId({ deviceId: "stored" }, access, refresh)).toBe("stored")
    expect(_internal.accountDeviceId({}, access, refresh)).toBe("dev-access")
    expect(_internal.accountDeviceId({}, "", refresh)).toBe("dev-refresh")
    expect(_internal.accountDeviceId({}, "", "")).toBe("")
  })

  test("the Beijing day boundary rolls over at 16:00Z", () => {
    expect(_internal.beijingDayOf(new Date("2026-01-01T15:59:00Z"))).toBe("2026-01-01")
    expect(_internal.beijingDayOf(new Date("2026-01-01T16:30:00Z"))).toBe("2026-01-02")
  })

  test("the state key prefers the uid, else the token hash", () => {
    expect(_internal.accountKey("autoclaw", { uid: "20260001" })).toBe("autoclaw|uid:20260001")
    expect(_internal.accountKey("autoclaw", { userId: "20260001" })).toBe("autoclaw|uid:20260001")
    const key = _internal.accountKey("autoclaw", { refresh: "refresh-1" })
    expect(key).toMatch(/^autoclaw\|tok:[0-9a-f]{16}$/)
    expect(key).toBe(_internal.accountKey("autoclaw", { access: "refresh-1" }))
  })

  test("the default state path lives under XDG or the home config dir", () => {
    const prevXdg = process.env.XDG_CONFIG_HOME
    const prevFile = process.env.AUTOCLAW_USAGE_STATE_FILE
    const prevHome = process.env.HOME
    const prevProfile = process.env.USERPROFILE
    delete process.env.AUTOCLAW_USAGE_STATE_FILE
    process.env.XDG_CONFIG_HOME = "C:/tmp/xdg"
    try {
      expect(_internal.usageStatePathDefault()).toBe("C:/tmp/xdg/magpie/autoclaw-usage.json")
      delete process.env.XDG_CONFIG_HOME
      process.env.HOME = ""
      process.env.USERPROFILE = "C:/Users/example"
      expect(_internal.usageStatePathDefault()).toBe("C:/Users/example/.config/magpie/autoclaw-usage.json")
    } finally {
      if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME
      else process.env.XDG_CONFIG_HOME = prevXdg
      if (prevFile === undefined) delete process.env.AUTOCLAW_USAGE_STATE_FILE
      else process.env.AUTOCLAW_USAGE_STATE_FILE = prevFile
      if (prevHome === undefined) delete process.env.HOME
      else process.env.HOME = prevHome
      if (prevProfile === undefined) delete process.env.USERPROFILE
      else process.env.USERPROFILE = prevProfile
    }
  })

  test("setUsageStatePath keeps reads and writes inside the temp dir", async () => {
    _internal.setUsageStatePath(join(tmpDir, "isolated.json"))
    _internal.balanceObserve(`autoclaw|uid:isolated-${usageSeq}`, 1000)
    expect(_internal.usageStatePath()).toBe(join(tmpDir, "isolated.json"))
  })
})

// the desktop client's 「签到卡」 (2.5.x): +300/day on top of the two tasks
const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

// the card is hidden by default (the task-only expectations above); a case
// shows it and configures one server behaviour
const cardOn = (over = {}) =>
  Object.assign(fake.state, {
    cardVisible: true,
    cardClaimable: 300,
    cardStatus: "unclaimed",
    cardDailyAmount: 300,
    cardMode: "normal",
    ...over,
  })

describe("checkin card", () => {
  const pressed = () => fake.state.taskCalls.map((c) => c.task_id)

  test("tasks already done + an unclaimed card: the card is claimed on top", async () => {
    cardOn()
    fake.state.signinDone = true
    const result = await plugin.auth.checkin(getAuth)
    expect(result.outcome).toBe("claimed")
    expect(result.credit).toBe(300)
    expect(result.message).toContain("签到卡 +300")
    expect(pressed()).toEqual([])
    expect(fake.state.cardCalls).toBe(2) // the read plus the post-claim read-back
    expect(fake.state.claimCalls).toBe(1)
    // the claim carries a UUID-shaped idempotency key (the fake rejects others)
    expect(fake.state.claimRequestIds).toHaveLength(1)
    expect(fake.state.claimRequestIds[0]).toMatch(UUID_SHAPE)
  })

  test("open tasks + an unclaimed card: the credit is the sum of both segments", async () => {
    cardOn()
    const result = await plugin.auth.checkin(getAuth)
    expect(result.outcome).toBe("claimed")
    expect(result.credit).toBe(500) // 200 task + 300 card
    expect(result.message).toContain("签到成功，获得 200 积分")
        expect(result.message).toContain("签到卡 +300")
    expect(pressed()).toEqual(["daily_signin"])
  })

  test("a card already claimed today is not claimed again", async () => {
    cardOn({ cardStatus: "claimed", cardClaimable: 0 })
    const result = await plugin.auth.checkin(getAuth)
    expect(fake.state.cardCalls).toBe(1)
    expect(fake.state.claimCalls).toBe(0)
    expect(result.outcome).toBe("claimed") // the task segment decides
    expect(result.credit).toBe(200)
    expect(result.message).toContain("签到卡今日已领")
  })

  test("an invisible card is skipped without a word", async () => {
    const result = await plugin.auth.checkin(getAuth)
    expect(fake.state.cardCalls).toBe(1)
    expect(fake.state.claimCalls).toBe(0)
    expect(result.outcome).toBe("claimed")
    expect(result.credit).toBe(200)
    expect(result.message).not.toContain("签到卡")
  })

  test("an unreadable card (5xx) never blocks the tasks", async () => {
    cardOn({ cardMode: "error" })
    const result = await plugin.auth.checkin(getAuth)
    expect(fake.state.claimCalls).toBe(0)
    expect(result.outcome).toBe("claimed")
    expect(result.credit).toBe(200)
    expect(result.message).not.toContain("签到卡")
    expect(pressed()).toEqual(["daily_signin"])
  })

  test("a card read with a non-zero business code is unusable, not claimed", async () => {
    cardOn({ cardReadCode: 500_001 })
    const result = await plugin.auth.checkin(getAuth)
    expect(fake.state.claimCalls).toBe(0)
    expect(result.outcome).toBe("claimed")
    expect(result.credit).toBe(200)
    expect(result.message).not.toContain("签到卡")
  })

  test("claim code 650304 (already claimed) reads as done", async () => {
    cardOn({ cardClaimCode: 650_304 })
    const result = await plugin.auth.checkin(getAuth)
    expect(fake.state.claimCalls).toBe(1)
    expect(result.outcome).toBe("claimed")
    expect(result.credit).toBe(200)
    expect(result.message).toContain("签到卡今日已领")
  })

  test("claim code 650302 (processing) reads as inactive, no retry", async () => {
    cardOn({ cardClaimCode: 650_302 })
    const result = await plugin.auth.checkin(getAuth)
    expect(fake.state.claimCalls).toBe(1)
    // processing is pending, not done: no credit this round, the poll retries
    expect(result.outcome).toBe("inactive")
    expect(result.credit).toBe(0)
    expect(result.message).toContain("发放中")
  })

  test("claim code 650301 (not eligible) reads as ineligible, exactly one attempt", async () => {
    cardOn({ cardClaimCode: 650_301 })
    const result = await plugin.auth.checkin(getAuth)
    expect(result.outcome).toBe("claimed") // the task segment still pays
    expect(result.credit).toBe(200)
    expect(result.message).toContain("签到卡不可领（")
    expect(fake.state.claimCalls).toBe(1)
  })

  test("claim code 650303 (identity unavailable) reads as failed, exactly one attempt", async () => {
    cardOn({ cardClaimCode: 650_303 })
    const result = await plugin.auth.checkin(getAuth)
    expect(result.outcome).toBe("failed")
    expect(result.credit).toBe(0)
    expect(result.message).toContain("签到卡：")
    expect(fake.state.claimCalls).toBe(1)
  })

  test("claim code 410000 ends the check-in as expired", async () => {
    cardOn({ cardClaimCode: 410_000 })
    await expect(plugin.auth.checkin(getAuth)).rejects.toThrow(/失效/)
    // the card comes before the task list: nothing else is attempted
    expect(fake.state.taskListCalls).toBe(0)
    expect(pressed()).toEqual([])
  })

  test("a claim that fails at the transport layer is reconciled, the tasks still press", async () => {
    cardOn({ cardClaimStatus: 500 })
    const result = await plugin.auth.checkin(getAuth)
    // the read-back still shows an unclaimed card: the write never landed
    expect(result.outcome).toBe("failed")
    expect(result.credit).toBe(0)
    expect(result.message).toContain("签到卡：")
    expect(pressed()).toEqual(["daily_signin"])
  })

  test("an empty task list still claims the card instead of returning inactive", async () => {
    cardOn()
    fake.state.taskListMode = "empty"
    const result = await plugin.auth.checkin(getAuth)
    expect(result.outcome).toBe("claimed")
    expect(result.credit).toBe(300)
    expect(result.message).toContain("当前没有签到任务；签到卡 +300")
    expect(fake.state.claimCalls).toBe(1)
    expect(pressed()).toEqual([])
  })

  test("an empty task list with an invisible card stays inactive", async () => {
    fake.state.taskListMode = "empty"
    const result = await plugin.auth.checkin(getAuth)
    expect(result.outcome).toBe("inactive")
    expect(result.message).toBe("当前没有签到活动")
    expect(fake.state.claimCalls).toBe(0)
  })

  // the newbie messages change the wording (there *is* activity), but the
  // absent task list itself never turns into a failed or claimed outcome
  test("an empty task list with newbie messages stays inactive with the task wording", async () => {
    fake.state.taskListMode = "empty"
    fake.state.newbieTasks = [
      { task_category: "todo_one", status: "todo", title: "未达成", reward_points: 100 },
    ]
    const result = await plugin.auth.checkin(getAuth)
    expect(result.outcome).toBe("inactive")
    expect(result.message).toBe("当前没有签到活动")
    expect(fake.state.identityCompleteCalls).toBe(0)
  })

  // a message-producing newbie claim flips the wording to 「任务」 but the
  // outcome still rides the task segment's inactive, never a phantom claim
  test("an empty task list with a claimed newbie task keeps inactive but reports it", async () => {
    fake.state.taskListMode = "empty"
    fake.state.newbieTasks = [
      { task_category: "first_chat", status: "claim", title: "首次对话", reward_points: 200 },
    ]
    const result = await plugin.auth.checkin(getAuth)
    expect(result.outcome).toBe("claimed") // the newbie claim is real credit
    expect(result.credit).toBe(200)
    expect(result.message).toContain("当前没有签到任务")
    expect(result.message).toContain("新手任务 首次对话 +200")
    expect(fake.state.identityCompleteCalls).toBe(1)
  })

  test("the idempotency key is stable per account per Beijing day", () => {
    const key = _internal.accountKey("autoclaw", { uid: "20260001" })
    const a = _internal.checkinClientRequestId(key, "2026-11-26")
    expect(a).toMatch(UUID_SHAPE)
    expect(_internal.checkinClientRequestId(key, "2026-11-26")).toBe(a)
    // another account, another day
    expect(_internal.checkinClientRequestId(_internal.accountKey("autoclaw", { uid: "20260002" }), "2026-11-26")).not.toBe(a)
    expect(_internal.checkinClientRequestId(key, "2026-11-27")).not.toBe(a)
  })

  test("two check-ins on the same day use the same client_request_id", async () => {
    cardOn({ cardClaimStatus: 500 }) // the claim fails, so both runs attempt one
    await plugin.auth.checkin(getAuth)
    await plugin.auth.checkin(getAuth)
    expect(fake.state.claimRequestIds).toHaveLength(2)
    expect(fake.state.claimRequestIds[0]).toBe(fake.state.claimRequestIds[1])
  })

  test("the card request carries the client's headers and none of magpie's", async () => {
    cardOn()
    await plugin.auth.checkin(getAuth)
    const h = fake.state.lastCardHeaders
    expect(h["x-harness-type"]).toBeUndefined()
    expect(h["x-client-type"]).toBeUndefined()
    expect(h["x-request-id"]).toMatch(UUID_SHAPE)
    expect(h["x-version"]).toBe("2.6.0")
    expect(h["x-product"]).toBe("autoclaw")
    expect(h["x-lang"]).toBe("zh-CN")
    expect(h["x-channel"]).toBe("official")
    expect(h.accept).toBe("application/json")
    expect(h.authorization).toBe(`Bearer ${fake.state.access}`)
    expect(h["x-auth-sign"]).toBe(
      createHash("md5").update(`100003&${h["x-auth-timestamp"]}&38d2391985e2369a5fb8227d8e6cd5e5`).digest("hex"),
    )
  })

  // ── stage B: the vendor's day must turn before the card is claimed ────────

  test("a card whose biz_date is yesterday is never claimed (day not turned)", async () => {
    cardOn({ cardBizDate: "2026-11-30" })
    const result = await plugin.auth.checkin(getAuth)
    expect(result.outcome).toBe("inactive")
    expect(result.credit).toBe(0)
    expect(fake.state.claimCalls).toBe(0)
    expect(result.message).toContain("尚未跨日")
    expect(result.message).toContain("2026-11-30")
  })

  test("a day-not-turned card leaves the tasks unpressed", async () => {
    cardOn({ cardBizDate: "2026-11-30" })
    await plugin.auth.checkin(getAuth)
    expect(pressed()).toEqual([])
    expect(fake.state.taskListCalls).toBe(0)
  })

  test("the cross-day check wins over card_visible:false", async () => {
    cardOn({ cardBizDate: "2026-11-30", cardVisible: false })
    const result = await plugin.auth.checkin(getAuth)
    expect(result.outcome).toBe("inactive")
    expect(result.message).toContain("尚未跨日")
    expect(result.message).toContain("2026-11-30")
    expect(fake.state.claimCalls).toBe(0)
  })

  test("a missing or malformed biz_date is an unusable read: no claim, card skipped", async () => {
    for (const bad of ["2026/11/30", "abc", ""]) {
      fake.state.reset()
      saved = { type: "oauth", access: fake.state.access, refresh: fake.state.refresh, deviceId: fake.state.deviceId, expires: Date.now() + 3600e3 }
      _internal.cardCache.clear()
      cardOn()
      // the fake falls back to today for an empty cardBizDate, so stage the
      // empty string through the read sequence instead
      if (bad === "") fake.state.cardReadSequence = [{ status: "unclaimed", bizDate: "" }]
      else fake.state.cardBizDate = bad
      const result = await plugin.auth.checkin(getAuth)
      expect(fake.state.claimCalls).toBe(0)
      expect(result.message).not.toContain("签到卡")
    }
  })

  test("a card dated today is claimed as before", async () => {
    cardOn({ cardBizDate: _internal.beijingDayOf() })
    const result = await plugin.auth.checkin(getAuth)
    expect(result.outcome).toBe("claimed")
    expect(fake.state.claimCalls).toBe(1)
    expect(result.credit).toBe(500)
  })

  test("a card dated tomorrow is still claimed: only earlier days are blocked", async () => {
    const tomorrow = new Date(Date.parse(`${_internal.beijingDayOf()}T00:00:00Z`) + 86400e3).toISOString().slice(0, 10)
    cardOn({ cardBizDate: tomorrow })
    const result = await plugin.auth.checkin(getAuth)
    expect(result.outcome).toBe("claimed")
    expect(fake.state.claimCalls).toBe(1)
  })

  test("the card request looks like the 2.6 desktop client", async () => {
    cardOn()
    await plugin.auth.checkin(getAuth)
    const h = fake.state.lastCardHeaders
    expect(h["x-version"]).toBe("2.6.0")
    expect(h["user-agent"]).toContain("zwork/2.6.0")
    expect(h["user-agent"]).toContain("Chrome/152.0.7977.130")
    expect(h["x-trace-id"]).toMatch(UUID_SHAPE)
    expect(h["x-request-id"]).toMatch(UUID_SHAPE)
    expect(h["x-trace-id"]).not.toBe(h["x-request-id"])
    expect(h["x-harness-type"]).toBeUndefined()
    expect(h["x-client-type"]).toBeUndefined()
    expect(h["x-tm"]).toBe("win")
  })

  test("the card signature is recomputable from the appid, timestamp and key", async () => {
    cardOn()
    await plugin.auth.checkin(getAuth)
    const h = fake.state.lastCardHeaders
    expect(h["x-auth-sign"]).toBe(
      createHash("md5").update(`100003&${h["x-auth-timestamp"]}&38d2391985e2369a5fb8227d8e6cd5e5`).digest("hex"),
    )
  })

  // ── stage C: read the card back after a claim, honest partial/replay, streak ──

  test("a success claim is confirmed by the read-back, whose amount wins", async () => {
    // the write reports 300, the card then reads 400: the card is the truth
    cardOn({ cardDailyAmount: 400, cardClaimItems: [{ amount: 300, status: "success", replayed: false }] })
    fake.state.signinDone = true
    const result = await plugin.auth.checkin(getAuth)
    expect(result.outcome).toBe("claimed")
    expect(result.credit).toBe(400)
    expect(result.message).toContain("签到卡 +400")
    expect(fake.state.claimCalls).toBe(1)
  })

  test("a read-back still unclaimed is retried once after 800ms", async () => {
    cardOn()
    fake.state.cardReadSequence = ["unclaimed", "unclaimed", "claimed"]
    fake.state.signinDone = true
    const result = await plugin.auth.checkin(getAuth)
    expect(result.outcome).toBe("claimed")
    expect(result.credit).toBe(300)
    expect(fake.state.cardCalls).toBe(3) // read + first read-back + retried read-back
  })

  test("a read-back unclaimed twice fails the claim instead of inventing a credit", async () => {
    cardOn()
    fake.state.cardReadSequence = ["unclaimed", "unclaimed", "unclaimed"]
    fake.state.signinDone = true
    const result = await plugin.auth.checkin(getAuth)
    expect(result.outcome).toBe("failed")
    expect(result.credit).toBe(0)
    expect(result.message).toContain("复核卡片仍为未领取")
  })

  test("a read-back processing is pending (inactive), never done", async () => {
    cardOn()
    fake.state.cardReadSequence = ["unclaimed", "processing"]
    fake.state.signinDone = true
    const result = await plugin.auth.checkin(getAuth)
    expect(result.outcome).toBe("inactive")
    expect(result.credit).toBe(0)
    expect(result.message).toContain("发放中")
  })

  test("partial_success is failed, states the landed part and never credits it", async () => {
    cardOn({ cardClaimResult: "partial_success", cardClaimItems: [{ amount: 100, status: "success", replayed: false }] })
    fake.state.signinDone = true
    const result = await plugin.auth.checkin(getAuth)
    expect(result.outcome).toBe("failed")
    expect(result.message).toContain("部分到账")
    expect(result.message).toContain("100")
    expect(result.credit).not.toBe(100)
    expect(result.credit).toBe(0)
  })

  test("a claim whose items are all replayed is done, with no fresh +N", async () => {
    cardOn({ cardClaimItems: [{ amount: 300, status: "success", replayed: true }] })
    fake.state.signinDone = true
    const result = await plugin.auth.checkin(getAuth)
    expect(result.outcome).toBe("done")
    expect(result.credit).toBe(0)
    expect(result.message).not.toContain("+300")
    expect(result.message).not.toContain("签到卡 +")
  })

  test("a claim with no response is reconciled by reading the card back", async () => {
    cardOn({ cardClaimDrop: true })
    fake.state.cardReadSequence = ["unclaimed", "claimed"]
    fake.state.signinDone = true
    const result = await plugin.auth.checkin(getAuth)
    expect(result.outcome).toBe("claimed")
    expect(result.credit).toBe(300)
    expect(fake.state.claimCalls).toBe(1)
  })

  test("a lost claim that reads back processing is inactive", async () => {
    cardOn({ cardClaimDrop: true })
    fake.state.cardReadSequence = ["unclaimed", "processing"]
    fake.state.signinDone = true
    const result = await plugin.auth.checkin(getAuth)
    expect(result.outcome).toBe("inactive")
    expect(result.message).toContain("发放中")
    expect(fake.state.claimCalls).toBe(1)
  })

  test("a lost claim that reads back unclaimed is failed", async () => {
    cardOn({ cardClaimDrop: true })
    fake.state.cardReadSequence = ["unclaimed", "unclaimed"]
    fake.state.signinDone = true
    const result = await plugin.auth.checkin(getAuth)
    expect(result.outcome).toBe("failed")
    expect(fake.state.claimCalls).toBe(1)
  })

  test("a malformed claim body is reconciled by reading the card back", async () => {
    cardOn({ cardClaimResult: "invalid" })
    fake.state.cardReadSequence = ["unclaimed", "claimed"]
    fake.state.signinDone = true
    const result = await plugin.auth.checkin(getAuth)
    expect(result.outcome).toBe("claimed")
    expect(fake.state.claimCalls).toBe(1)
  })

  test("the claim business codes keep their verdicts", async () => {
    const cases = [
      { code: 650_304, outcome: "done", message: "签到卡今日已领" },
      { code: 650_302, outcome: "inactive", message: "发放中" },
      { code: 650_301, outcome: "done", message: "签到卡不可领（" },
      { code: 650_303, outcome: "failed", message: "签到卡：" },
    ]
    for (const c of cases) {
      fake.state.reset()
      saved = { type: "oauth", access: fake.state.access, refresh: fake.state.refresh, deviceId: fake.state.deviceId, expires: Date.now() + 3600e3 }
      _internal.cardCache.clear()
      fake.state.signinDone = true // the task is settled so the card alone decides
      cardOn({ cardClaimCode: c.code })
      const result = await plugin.auth.checkin(getAuth)
      expect(result.outcome).toBe(c.outcome)
      expect(result.message).toContain(c.message)
      expect(fake.state.claimCalls).toBe(1)
    }
    // 410000 is an auth failure, thrown as expired before any other verdict
    fake.state.reset()
    saved = { type: "oauth", access: fake.state.access, refresh: fake.state.refresh, deviceId: fake.state.deviceId, expires: Date.now() + 3600e3 }
    _internal.cardCache.clear()
    cardOn({ cardClaimCode: 410_000 })
    await expect(plugin.auth.checkin(getAuth)).rejects.toMatchObject({ signIn: "expired" })
  })

  test("a 401 while reading the card ends the whole check-in as expired", async () => {
    fake.state.cardReadStatus = 401
    await expect(plugin.auth.checkin(getAuth)).rejects.toMatchObject({ signIn: "expired" })
    expect(fake.state.taskListCalls).toBe(0)
    expect(fake.state.claimCalls).toBe(0)
  })

  test("current_streak_days (2.6) shows the streak", async () => {
    cardOn({ cardStreak: { current_streak_days: 3 } })
    const result = await plugin.auth.checkin(getAuth)
    expect(result.message).toContain("3 天")
    expect(result.message).toContain("连签 3 天")
  })

  test("projected_current_streak_days is used when current is missing", async () => {
    cardOn({ cardStreak: { projected_current_streak_days: 2 } })
    const result = await plugin.auth.checkin(getAuth)
    expect(result.message).toContain("2 天")
  })

  test("the legacy days field still shows the streak", async () => {
    cardOn({ cardStreak: { days: 5 } })
    const result = await plugin.auth.checkin(getAuth)
    expect(result.message).toContain("5 天")
  })

  test("a missing or zero streak shows no streak at all", async () => {
    cardOn({ cardStreak: { current_streak_days: 0 } })
    const result = await plugin.auth.checkin(getAuth)
    expect(result.message).not.toContain("连签")
    expect(result.message).not.toContain("天")
  })
})

// ── stage D: the one-shot credit check ──────────────────────────────────────
//
// A claim is only reported as `claimed` once the wallet balance or the income
// ledger actually moved. The fake stages both reads as call sequences:
// `incomeSequence[0]` is the pre-claim snapshot, `incomeSequence[1]` the
// post-claim read; `walletSequence` behaves the same for the balance.
describe("checkin credit check", () => {
  const pressed = () => fake.state.taskCalls.map((c) => c.task_id)
  const today = () => _internal.beijingDayOf()

  // a non-campaign income row (the daily sign-in credit shape)
  let incomeSeq = 0
  const incomeEntry = (over = {}) => ({
    id: `income-${over.id ?? ++incomeSeq}`,
    wallet_id: "w-income",
    mutation_type: "credit",
    amount: 300,
    description: "每日签到奖励",
    occurred_at: new Date(Date.now() + 8 * 3600e3).toISOString().replace(/\.\d+Z$/, "+08:00"),
    wallet_expires_at: "2027-01-01T00:00:00+08:00",
    metadata: { grant_date: today() },
    ...over,
  })

  // a scenario loop needs a clean fake and a fresh sign-in between runs
  const resetScenario = () => {
    fake.state.reset()
    saved = { type: "oauth", access: fake.state.access, refresh: fake.state.refresh, deviceId: fake.state.deviceId, expires: Date.now() + 3600e3 }
    _internal.cardCache.clear()
    _internal.campaignCache.clear()
  }

  test("21: a new non-campaign ledger row confirms the credit", async () => {
    cardOn()
    fake.state.signinDone = true // the card alone is claimed this round
    fake.state.incomeSequence = [[], [incomeEntry({ id: "signin-21", amount: 300 })]]
    const result = await plugin.auth.checkin(getAuth)
    expect(result.outcome).toBe("claimed")
    expect(result.message).toContain("已核对积分到账 +300")
    // the snapshot and the after read are exactly two income reads
    expect(fake.state.incomeLedgerCalls).toBe(2)
    expect(pressed()).toEqual([])
  })

  test("22: an unchanged ledger but a +300 balance still confirms (balance fallback)", async () => {
    cardOn()
    fake.state.signinDone = true
    fake.state.incomeSequence = [[], []] // no ledger gain
    fake.state.walletSequence = [12700, 13000] // the balance rose by 300
    const result = await plugin.auth.checkin(getAuth)
    expect(result.outcome).toBe("claimed")
    expect(result.credit).toBe(300)
    expect(result.message).toContain("已核对积分到账 +300")
    expect(fake.state.walletCalls).toBe(2)
  })

  test("23: both readable with no new row is not observed: never claimed", async () => {
    cardOn()
    fake.state.signinDone = true
    // a non-empty, identical ledger both times so the read is conclusive
    fake.state.incomeSequence = [
      [incomeEntry({ id: "history-23" })],
      [incomeEntry({ id: "history-23" })],
    ]
    fake.state.walletSequence = [12700, 12700]
    const result = await plugin.auth.checkin(getAuth)
    expect(result.outcome).not.toBe("claimed")
    expect(result.outcome).toBe("failed")
    expect(result.credit).toBe(0)
    expect(result.message).toContain("均未见新增积分")
  })

  test("24: both reads failing keeps the outcome and adds the fallback note", async () => {
    cardOn()
    fake.state.signinDone = true
    fake.state.walletStatus = 500
    fake.state.incomeStatus = 500
    const result = await plugin.auth.checkin(getAuth)
    // the check could not run: the claim stands, with a caveat
    expect(result.outcome).toBe("claimed")
    expect(result.credit).toBe(300)
    expect(result.message).toContain("复核暂不可用")
    expect(result.message).toContain("请以官方余额为准")
  })

  test("25: activity rewards are excluded from the sign-in gain", async () => {
    cardOn()
    fake.state.signinDone = true
    fake.state.incomeSequence = [
      [],
      [
        incomeEntry({ id: "active-25", amount: 5000, metadata: { event_type: "autoclaw_user_active_20261207", grant_date: today() } }),
        incomeEntry({ id: "perks-25", amount: 4000, metadata: { event_type: "autoclaw_weekly_perks_20261207", grant_date: today() } }),
      ],
    ]
    const result = await plugin.auth.checkin(getAuth)
    // the only new rows are campaign payouts: the sign-in gain stays 0
    expect(result.outcome).not.toBe("claimed")
    expect(result.message).not.toContain("已核对积分到账")
    expect(result.message).not.toContain("+5000")
    expect(result.message).not.toContain("+9000")
    expect(result.message).toContain("均未见新增积分")
  })

  test("26: duplicate fingerprints are consumed by count, not compared as a set", async () => {
    cardOn()
    fake.state.signinDone = true
    // two identical rows before, three after: exactly one is new
    fake.state.incomeSequence = [
      [incomeEntry({ id: "dup-26" }), incomeEntry({ id: "dup-26" })],
      [incomeEntry({ id: "dup-26" }), incomeEntry({ id: "dup-26" }), incomeEntry({ id: "dup-26" })],
    ]
    const result = await plugin.auth.checkin(getAuth)
    expect(result.outcome).toBe("claimed")
    // one new row (300), never zero (set diff) and never 600 (two new rows)
    expect(result.message).toContain("已核对积分到账 +300")
    expect(result.message).not.toContain("+600")
    expect(result.credit).toBe(300)
  })

  test("27: done / inactive days pay for no credit read at all", async () => {
    // done: the card is already claimed and the task is settled
    cardOn({ cardStatus: "claimed", cardClaimable: 0 })
    fake.state.signinDone = true
    const done = await plugin.auth.checkin(getAuth)
    expect(done.outcome).toBe("done")
    expect(fake.state.incomeLedgerCalls).toBe(0)
    expect(fake.state.walletCalls).toBe(0)

    // inactive: nothing is pressed and the card is hidden
    resetScenario()
    fake.state.taskListMode = "empty"
    const inactive = await plugin.auth.checkin(getAuth)
    expect(inactive.outcome).toBe("inactive")
    expect(fake.state.incomeLedgerCalls).toBe(0)
    expect(fake.state.walletCalls).toBe(0)
  })

  test("28: the credit-check reads never pollute usage()'s activity window", async () => {
    // a campaign payout so the activity window exists and has a known shape
    fake.state.campaignEntries = [
      {
        wallet_id: "w-campaign",
        wallet_scope: "campaign",
        mutation_type: "credit",
        amount: 10000,
        occurred_at: new Date(Date.now() + 8 * 3600e3).toISOString().replace(/\.\d+Z$/, "+08:00"),
        wallet_expires_at: "2027-01-01T00:00:00+08:00",
        metadata: { event_type: "autoclaw_user_active_20261207", grant_date: today(), description: "每周限时激励" },
      },
    ]
    cardOn()
    fake.state.signinDone = true
    fake.state.incomeSequence = [[], [incomeEntry({ id: "signin-28", amount: 300 })]]

    const checkin = await plugin.auth.checkin(getAuth)
    expect(checkin.outcome).toBe("claimed")
    expect(checkin.message).toContain("已核对积分到账 +300")

    const usage = await plugin.auth.usage(getAuth)
    // the window set and order stay exactly as before
    expect(usage.windows.map((w) => w.name)).toEqual(["每日签到", "积分余额", "活动积分", "网页版快捷登录"])
    const activity = usage.windows.find((w) => w.name === "活动积分")
    // the campaign window reflects the campaign ledger only — never the +300
    // income row the credit check read
    expect(activity.display).toContain("已领 10,000")
    expect(activity.display).not.toContain("10,300")
    expect(activity.display).not.toContain("10300")
    // the sign-in row is the normal desktop day (task 200 + card 300)
    expect(usage.windows.find((w) => w.name === "每日签到").display).toBe("今日已签 ✓ +500")
  })
})

describe("checkin card protocol", () => {
  test("readCheckinCard normalizes the payload", async () => {
    cardOn()
    const card = await _internal.readCheckinCard(fake.state.access)
    expect(card.bizDate).toBe(_internal.beijingDayOf())
    expect(card.dayNotTurned).toBe(false)
    expect(card.visible).toBe(true)
    expect(card.status).toBe("unclaimed")
    expect(card.claimable).toBe(300)
    expect(card.claimed).toBe(0)
    expect(card.dailyAmount).toBe(300)
    expect(card.streakDays).toBe(1)
    expect(card.todayCheckedIn).toBe(false)
    expect(Date.parse(card.expiresAt)).toBeGreaterThan(Date.now() + 3600e3)
    expect(Object.keys(card).sort()).toEqual([
      "bizDate",
      "claimable",
      "claimed",
      "dailyAmount",
      "dayNotTurned",
      "expiresAt",
      "status",
      "streakDays",
      "todayCheckedIn",
      "visible",
    ])
  })

  test("a hidden card is visible:false, a business error is null", async () => {
    const hidden = await _internal.readCheckinCard(fake.state.access)
    expect(hidden.visible).toBe(false)
    expect(hidden.dailyAmount).toBe(300)
    fake.state.cardReadCode = 500_001
    expect(await _internal.readCheckinCard(fake.state.access)).toBeNull()
  })

  test("claimCheckinCard reports the amount and flips the card's state", async () => {
    cardOn()
    const verdict = await _internal.claimCheckinCard(fake.state.access, "3f7a1c2e-1b2c-4d5e-8f90-1234567890ab")
    expect(verdict).toEqual({ kind: "claimed", amount: 300, serverVerified: true })
    const after = await _internal.readCheckinCard(fake.state.access)
    expect(after.status).toBe("claimed")
    expect(after.claimable).toBe(0)
    expect(after.todayCheckedIn).toBe(true)
  })

  test("a success with no amount is done, not a zero credit", async () => {
    cardOn({ cardDailyAmount: 0 })
    const verdict = await _internal.claimCheckinCard(fake.state.access, "3f7a1c2e-1b2c-4d5e-8f90-1234567890ab")
    expect(verdict).toEqual({ kind: "done" })
  })

  test("the amount falls back to the non-replayed items", () => {
    expect(_internal.claimedCardAmount({ items: [{ amount: 100 }, { amount: 200, replayed: true }, { amount: 50 }] })).toBe(150)
    // an explicit 0 is the server's answer, never replaced by the items
    expect(_internal.claimedCardAmount({ claimed_amount: 0, items: [{ amount: 300 }] })).toBe(0)
  })

  test("the card headers are the client's set", () => {
    const h = _internal.checkinCardHeaders("tok")
    expect(h["X-Version"]).toBe("2.6.0")
    expect(h["X-Request-ID"]).toMatch(UUID_SHAPE)
    expect(h.Accept).toBe("application/json")
    expect(h.authorization).toBe("Bearer tok")
    expect(h["X-Harness-Type"]).toBeUndefined()
    expect(h["X-Client-Type"]).toBeUndefined()
    expect(_internal.checkinCardHeaders("").authorization).toBeUndefined()
  })
})

describe("checkin card in usage", () => {
  const signinWindow = (usage) => usage.windows.find((w) => w.name === "每日签到")

  test("a claimed card joins the task reward: 今日已签 ✓ +500", async () => {
    cardOn({ cardStatus: "claimed", cardClaimable: 0 })
    fake.state.signinDone = true
    const usage = await plugin.auth.usage(getAuth)
    expect(signinWindow(usage).display).toBe("今日已签 ✓ +500")
    expect(fake.state.walletCalls).toBe(1)
    expect(fake.state.cardCalls).toBe(1)
  })

  test("an invisible card leaves the row at the task reward (+200)", async () => {
    const usage = await plugin.auth.usage(getAuth)
    expect(signinWindow(usage).display).toBe("今日未签（+200）")
    expect(fake.state.walletCalls).toBe(1)
    expect(fake.state.cardCalls).toBe(1)
  })

  test("an unclaimed card is still owed: 今日未签（+500）", async () => {
    cardOn()
    const usage = await plugin.auth.usage(getAuth)
    expect(signinWindow(usage).display).toBe("今日未签（+500）")
  })

  test("an unreadable card keeps the row as it was", async () => {
    cardOn({ cardMode: "error" })
    const usage = await plugin.auth.usage(getAuth)
    expect(signinWindow(usage).display).toBe("今日未签（+200）")
    expect(usage.windows.map((w) => w.name)).toEqual(["每日签到", "积分余额", "网页版快捷登录"])
  })

  test("the card read is cached and a claim clears it", async () => {
    cardOn()
    await plugin.auth.usage(getAuth)
    await plugin.auth.usage(getAuth)
    expect(fake.state.cardCalls).toBe(1) // cached for 10 minutes
    await plugin.auth.checkin(getAuth) // claims the card
    expect(fake.state.claimCalls).toBe(1)
    const after = await plugin.auth.usage(getAuth)
    expect(fake.state.cardCalls).toBe(4) // read + post-claim read-back + the cleared cache
    expect(signinWindow(after).display).toBe("今日已签 ✓ +500")
  })
})

describe("task endpoint retired (404)", () => {
  const pressed = () => fake.state.taskCalls.map((c) => c.task_id)

  test("a 404 task list is inactive with the retired wording, the card still claims", async () => {
    fake.state.taskListMode = "retired"
    cardOn()
    const result = await plugin.auth.checkin(getAuth)
    expect(result.outcome).toBe("claimed")
    expect(result.credit).toBe(300) // the card only
    expect(result.message).toContain("签到任务接口已下线")
    expect(result.message).toContain("签到卡 +300")
    expect(result.message).not.toContain("404")
    expect(fake.state.taskListCalls).toBe(1)
    expect(pressed()).toEqual([])
    expect(fake.state.claimCalls).toBe(1)
  })

  test("a 404 task list with an invisible card stays inactive and says retired", async () => {
    fake.state.taskListMode = "retired"
    const result = await plugin.auth.checkin(getAuth)
    expect(result.outcome).toBe("inactive")
    expect(result.credit).toBe(0)
    expect(result.message).toBe("签到任务接口已下线")
    expect(pressed()).toEqual([])
  })

  test("callTaskList resolves the RETIRED sentinel on 404", async () => {
    fake.state.taskListMode = "retired"
    expect(await _internal.callTaskList(fake.state.access)).toBe(_internal.TASK_RETIRED)
  })

  test("a readable list + a 404 task-complete degrades the task segment to retired", async () => {
    fake.state.taskCompleteMode = "retired"
    const result = await plugin.auth.checkin(getAuth)
    expect(result.outcome).toBe("inactive")
    expect(result.credit).toBe(0)
    expect(result.message).toBe("签到任务接口已下线")
    expect(pressed()).toEqual(["daily_signin"])
  })

  test("retired task + already claimed card stays done", async () => {
    fake.state.taskListMode = "retired"
    cardOn({ cardStatus: "claimed", cardClaimable: 0 })
    const result = await plugin.auth.checkin(getAuth)
    expect(result.outcome).toBe("done")
    expect(result.credit).toBe(0)
    expect(result.message).toContain("签到任务接口已下线")
    expect(result.message).toContain("签到卡今日已领")
  })

  test("usage shows the retired wording on the daily row", async () => {
    fake.state.taskListMode = "retired"
    const usage = await plugin.auth.usage(getAuth)
    const row = usage.windows.find((w) => w.name === "每日签到")
    expect(row).toBeTruthy()
    expect(row.display).toContain("已下线")
    expect(row.display).toBe("任务接口已下线")
  })

  test("usage with a visible card shows the card amount beside the retired wording", async () => {
    fake.state.taskListMode = "retired"
    cardOn()
    const usage = await plugin.auth.usage(getAuth)
    const row = usage.windows.find((w) => w.name === "每日签到")
    expect(row.display).toBe("任务接口已下线（+300 签到卡）")
  })
})

describe("newbie tasks (identity-tasks)", () => {
  const newbie = (over = {}) => ({
    task_category: "newbie_profile",
    status: "claim",
    title: "完善个人资料",
    reward_points: 100,
    ...over,
  })

  test("a claimable newbie task is claimed, verified and credited", async () => {
    fake.state.newbieTasks = [newbie()]
    fake.state.signinDone = true // isolate the newbie credit
    const result = await plugin.auth.checkin(getAuth)
    expect(result.outcome).toBe("claimed")
    expect(result.credit).toBe(100)
    expect(result.message).toContain("新手任务 完善个人资料 +100")
    expect(fake.state.identityCompleteCalls).toBe(1)
    expect(fake.state.lastIdentityCompleteBody).toEqual({
      biz_app_id: "autoclaw",
      client_version: "2.2.0",
      os: "win",
      source_id: "autoclaw",
      device_id: fake.state.deviceId,
      task_category: "newbie_profile",
    })
    // the initial read plus the read-back confirmation
    expect(fake.state.identityCalls).toBeGreaterThanOrEqual(2)
    expect(fake.state.newbieTasks[0].status).toBe("completed")
  })

  test("an unconfirmed newbie claim counts no credit and says so", async () => {
    fake.state.newbieTasks = [newbie()]
    fake.state.newbieCompleteNoFlip = true
    fake.state.signinDone = true
    const result = await plugin.auth.checkin(getAuth)
    expect(result.outcome).toBe("done")
    expect(result.credit).toBe(0)
    expect(result.message).toContain("新手任务 完善个人资料：领取结果未确认")
    expect(fake.state.identityCompleteCalls).toBe(1)
  })

  test("a rejected newbie complete reports the upstream msg and never retries", async () => {
    fake.state.newbieTasks = [newbie()]
    fake.state.signinDone = true
    fake.state.newbieCompleteCode = 500_001
    fake.state.newbieCompleteMsg = "任务暂不可用"
    const result = await plugin.auth.checkin(getAuth)
    expect(result.outcome).toBe("done")
    expect(result.credit).toBe(0)
    expect(result.message).toContain("新手任务 完善个人资料：任务暂不可用")
    expect(fake.state.identityCompleteCalls).toBe(1)
  })

  test("an empty newbie list sends no complete and adds no segment", async () => {
    const result = await plugin.auth.checkin(getAuth)
    expect(result.outcome).toBe("claimed")
    expect(result.credit).toBe(200)
    expect(result.message).not.toContain("新手任务")
    expect(fake.state.identityCalls).toBe(1)
    expect(fake.state.identityCompleteCalls).toBe(0)
  })

  test("a 5xx identity-tasks read skips the segment and keeps the sign-in", async () => {
    fake.state.identityStatus = 500
    fake.state.newbieTasks = [newbie()]
    const result = await plugin.auth.checkin(getAuth)
    expect(result.outcome).toBe("claimed")
    expect(result.credit).toBe(200)
    expect(result.message).toContain("签到成功，获得 200 积分")
    expect(result.message).not.toContain("新手任务")
    expect(fake.state.identityCompleteCalls).toBe(0)
  })

  test("an expired identity-tasks read throws expired", async () => {
    for (const config of [{ identityCode: 410_000 }, { identityStatus: 401 }]) {
      fake.state.reset()
      Object.assign(fake.state, config)
      await expect(plugin.auth.checkin(getAuth)).rejects.toMatchObject({ signIn: "expired" })
    }
  })

  test("already claimed or unfinished newbie items are never completed", async () => {
    fake.state.newbieTasks = [
      newbie({ task_category: "done_one", status: "completed", title: "已领任务" }),
      newbie({ task_category: "todo_one", status: "todo", title: "未达成" }),
    ]
    const result = await plugin.auth.checkin(getAuth)
    expect(result.outcome).toBe("claimed")
    expect(result.credit).toBe(200)
    expect(result.message).not.toContain("新手任务")
    expect(fake.state.identityCompleteCalls).toBe(0)
  })
})

describe("0.11.0 renewal failure and credential-progress guards", () => {
  const oauthAuth = (over = {}) => ({
    type: "oauth",
    access: fake.state.access,
    refresh: fake.state.refresh,
    deviceId: fake.state.deviceId,
    expires: Date.now() + 3600e3,
    ...over,
  })

  test("refresh business code 400000 and 401 throw signIn expired on both hook and renewTokens", async () => {
    for (const code of [400_000, 401]) {
      fake.state.refreshCodeOverride = code
      await expect(plugin.auth.refresh(oauthAuth({ refresh: `r-hook-${code}` }))).rejects.toMatchObject({ signIn: "expired" })
      await expect(_internal.renewTokens(oauthAuth(), _internal.CN_REGION)).rejects.toMatchObject({ signIn: "expired" })
      fake.state.refreshCodeOverride = 0
    }
  })

  test("non-2xx refresh responses carrying 410000 or 400000 in the body throw expired", async () => {
    fake.state.refreshHttpStatus = 400
    fake.state.refreshCodeOverride = 410_000
    await expect(plugin.auth.refresh(oauthAuth({ refresh: "r-http400" }))).rejects.toMatchObject({ signIn: "expired" })

    fake.state.refreshHttpStatus = 403
    fake.state.refreshCodeOverride = 400_000
    await expect(_internal.renewTokens(oauthAuth(), _internal.CN_REGION)).rejects.toMatchObject({ signIn: "expired" })
  })

  test("a chat 401 force-refresh meeting 400000 answers 401 with X-Magpie-Sign-In: expired, not 502", async () => {
    saved = oauthAuth({ access: "stale" })
    fake.state.refreshCodeOverride = 400_000
    const loader = await plugin.auth.loader(getAuth)
    const res = await loader.fetch(`${fake.proxyBase}/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "glm-5.3", stream: false, messages: [{ role: "user", content: "hi" }] }),
    })
    expect(res.status).toBe(401)
    expect(res.headers.get("x-magpie-sign-in")).toBe("expired")
    expect(fake.state.chatCalls.length).toBe(0)
  })

  test("400002 (including fallback failure), 410004, HTTP 500 and network errors are not expired", async () => {
    fake.state.refreshCodeOverride = 400_002
    fake.state.agentRefreshCodeOverride = 400_002
    await expect(_internal.renewTokens(oauthAuth())).rejects.not.toMatchObject({ signIn: "expired" })
    expect(fake.state.agentRefreshCalls.length).toBe(1)

    fake.state.agentRefreshCodeOverride = 0
    fake.state.agentRefreshHttpStatus = 500
    await expect(_internal.renewTokens(oauthAuth())).rejects.not.toMatchObject({ signIn: "expired" })

    fake.state.refreshCodeOverride = 410_004
    await expect(_internal.renewTokens(oauthAuth())).rejects.toMatchObject({
      message: expect.stringContaining("code=410004"),
    })
    await expect(_internal.renewTokens(oauthAuth())).rejects.not.toMatchObject({ signIn: "expired" })

    fake.state.refreshCodeOverride = 0
    fake.state.refreshHttpStatus = 500
    await expect(_internal.renewTokens(oauthAuth())).rejects.not.toMatchObject({ signIn: "expired" })
  })

  test("auth.refresh without a refresh token throws expired while non-oauth still resolves undefined", async () => {
    await expect(plugin.auth.refresh(oauthAuth({ refresh: "" }))).rejects.toMatchObject({ signIn: "expired" })
    await expect(plugin.auth.refresh({ type: "api", access: "k" })).resolves.toBeUndefined()
  })

  test("unchanged non-JWT credentials (no exp) are refused as expired", async () => {
    fake.state.refreshStaticData = { access_token: "opaque-unchanged", refresh_token: fake.state.refresh }
    await expect(
      _internal.renewTokens({ access: "opaque-unchanged", refresh: fake.state.refresh, expires: Date.now() + 3600e3 }),
    ).rejects.toMatchObject({
      signIn: "expired",
      message: expect.stringContaining("旧凭据"),
    })
  })

  test("an expired new JWT is refused even when the refresh token changed", async () => {
    const pastJwt = `h.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) - 60 })).toString("base64url")}.s`
    fake.state.refreshStaticData = { access_token: pastJwt, refresh_token: "brand-new-refresh" }
    await expect(
      _internal.renewTokens({ access: "old-access", refresh: fake.state.refresh, expires: Date.now() + 3600e3 }),
    ).rejects.toMatchObject({ signIn: "expired" })
  })

  test("unchanged JWT with a future exp is accepted", async () => {
    fake.state.refreshStaticData = { access_token: fake.state.access, refresh_token: fake.state.refresh }
    const next = await _internal.renewTokens({
      access: fake.state.access,
      refresh: fake.state.refresh,
      expires: Date.now() + 3600e3,
    })
    expect(next.access).toBe(fake.state.access)
    expect(next.expires).toBeGreaterThan(Date.now() + 3000e3)
  })

  test("changed opaque non-JWT tokens are accepted with the old expires fallback", async () => {
    const fallbackExp = Date.now() + 1200e3
    fake.state.refreshStaticData = { access_token: "opaque-new-access", refresh_token: "opaque-new-refresh" }
    const next = await _internal.renewTokens({ access: "opaque-old-access", refresh: fake.state.refresh, expires: fallbackExp })
    expect(next.access).toBe("opaque-new-access")
    expect(next.refresh).toBe("opaque-new-refresh")
    expect(next.expires).toBe(fallbackExp)
  })
})

describe("0.11.0 wallet auth codes and card claimed reconciliation", () => {
  test("usage v2 wallet 200 + code 410000 returns signIn expired and a re-login error", async () => {
    fake.state.walletCode = 410_000
    const usage = await plugin.auth.usage(getAuth)
    expect(usage.signIn).toBe("expired")
    expect(usage.error).toContain("重新登录")
    expect(usage.windows).toBeUndefined()
  })

  test("usage v2 non-auth code falling back to legacy wallet auth code (200 or HTTP 403) also reports expired", async () => {
    fake.state.walletCode = 500_001
    fake.state.walletLegacyCode = 410_000
    const u1 = await plugin.auth.usage(getAuth)
    expect(u1.signIn).toBe("expired")
    expect(u1.error).toContain("重新登录")

    fake.state.walletLegacyCode = 400_000
    fake.state.walletLegacyStatus = 403
    const u2 = await plugin.auth.usage(getAuth)
    expect(u2.signIn).toBe("expired")
    expect(u2.error).toContain("重新登录")
  })

  test("usage v2 non-auth failure with ordinary legacy failure stays kept (not over-marked expired)", async () => {
    fake.state.walletCode = 500_001
    fake.state.walletLegacyStatus = 500
    const usage = await plugin.auth.usage(getAuth)
    expect(usage.signIn).toBe("kept")
  })

  test("reading the card with business code 410000 or non-2xx auth body throws expired and ends checkin", async () => {
    cardOn()
    fake.state.cardReadCode = 410_000
    await expect(_internal.readCheckinCard(fake.state.access)).rejects.toMatchObject({ signIn: "expired" })
    await expect(plugin.auth.checkin(getAuth)).rejects.toMatchObject({ signIn: "expired" })
    expect(fake.state.claimCalls).toBe(0)
    expect(fake.state.taskListCalls).toBe(0)

    fake.state.cardReadCode = 0
    fake.state.cardReadStatus = 403
    fake.state.cardReadBodyCode = 410_000
    await expect(_internal.readCheckinCard(fake.state.access)).rejects.toMatchObject({ signIn: "expired" })
  })

  test("reconcile confirms a claimed card even when card_visible is omitted", async () => {
    cardOn()
    fake.state.cardClaimCode = 699_999 // unknown code → reconcileCardClaim
    fake.state.signinDone = true // the card alone is claimed this round
    fake.state.walletSequence = [12_700, 13_000] // +300 balance confirms the credit
    fake.state.cardReadSequence = [{ status: "unclaimed" }, { status: "claimed", omitVisible: true }]
    const result = await plugin.auth.checkin(getAuth)
    expect(result.outcome).toBe("claimed")
    expect(result.credit).toBe(300)
    expect(result.message).toContain("签到卡 +300")
    expect(fake.state.claimCalls).toBe(1)
  })

  test("verifyCardClaim confirms a claimed read-back without card_visible as serverVerified", async () => {
    cardOn()
    fake.state.cardReadSequence = [{ status: "unclaimed" }, { status: "claimed", omitVisible: true }]
    const verdict = await _internal.claimCheckinCard(fake.state.access, "3f7a1c2e-1b2c-4d5e-8f90-1234567890ab")
    expect(verdict).toEqual({ kind: "claimed", amount: 300, serverVerified: true })
  })

  test("dayNotTurned still wins over an omitted-visible claimed card in reconciliation", async () => {
    cardOn({ cardStatus: "claimed", cardBizDate: "2000-01-01", cardOmitVisible: true, cardClaimCode: 699_999 })
    const verdict = await _internal.claimCheckinCard(fake.state.access, "3f7a1c2e-1b2c-4d5e-8f90-1234567890ab")
    expect(verdict.kind).toBe("failed")
  })

  test("usage shows 今日已签 ✓ +300 for a claimed card when tasks are retired, with or without card_visible", async () => {
    fake.state.taskListMode = "retired"
    cardOn({ cardStatus: "claimed", cardClaimable: 0 })
    const u1 = await plugin.auth.usage(getAuth)
    expect(u1.windows.find((w) => w.name === "每日签到").display).toBe("今日已签 ✓ +300")

    _internal.cardCache.clear()
    cardOn({ cardStatus: "claimed", cardClaimable: 0, cardOmitVisible: true })
    const u2 = await plugin.auth.usage(getAuth)
    expect(u2.windows.find((w) => w.name === "每日签到").display).toBe("今日已签 ✓ +300")
  })

  test("usage retired row for an omitted-visible claimed card falls back to dailyAmount when claimed_amount is 0", async () => {
    fake.state.taskListMode = "retired"
    cardOn({ cardStatus: "claimed", cardOmitVisible: true, cardDailyAmount: 600, cardClaimedAmountValue: 0 })
    const usage = await plugin.auth.usage(getAuth)
    expect(usage.windows.find((w) => w.name === "每日签到").display).toBe("今日已签 ✓ +600")
  })
})
