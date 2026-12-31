import { describe, test, expect, beforeAll, afterAll, beforeEach } from "bun:test"
import { rmSync, mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AutoClawIntlAuthPlugin, _internal, CN_REGION, INTL_REGION } from "./index.mjs"
import { fakeAutoClaw } from "./fake.mjs"

// the 国际版 instance against the fake's second deployment (its own state and
// port). The 国内版 fake runs alongside so the two shapes can be compared in
// the same case: no network, no real token, and usage state stays in this
// run's temp dir (never ~/.config/magpie).

let fake
let plugin
let saved = {}
let tmpDir
let usageSeq = 0
const client = { auth: { set: async ({ body }) => (saved = body) } }
const getAuth = async () => saved

beforeAll(async () => {
  fake = fakeAutoClaw()
  tmpDir = mkdtempSync(join(tmpdir(), "autoclaw-intl-test-"))
  // each region points at its own fake deployment
  process.env.AUTOCLAW_USERAPI_BASE_URL = fake.base
  process.env.AUTOCLAW_UPSTREAM_BASE_URL = fake.proxyBase
  process.env.AUTOCLAW_INTL_USERAPI_BASE_URL = fake.intlBase
  process.env.AUTOCLAW_INTL_UPSTREAM_BASE_URL = fake.intlProxyBase
  // the user-info fallback host: a closed loopback port, so a failed login
  // event never reaches the real vendor
  process.env.AUTOCLAW_INTL_USERINFO_ALT_BASE_URL = "http://127.0.0.1:1"
  // constructing a 国内版 instance probes the agent2api import: point it at a
  // missing file so the real ~/.agent2api is never opened
  process.env.AGENT2API_DB = join(tmpDir, "no-agent2api.db")
})

afterAll(() => {
  fake.server.stop(true)
  fake.intlServer.stop(true)
  rmSync(tmpDir, { recursive: true, force: true })
  delete process.env.AUTOCLAW_USERAPI_BASE_URL
  delete process.env.AUTOCLAW_UPSTREAM_BASE_URL
  delete process.env.AUTOCLAW_INTL_USERAPI_BASE_URL
  delete process.env.AUTOCLAW_INTL_UPSTREAM_BASE_URL
  delete process.env.AUTOCLAW_INTL_USERINFO_ALT_BASE_URL
  delete process.env.AGENT2API_DB
})

beforeEach(async () => {
  fake.state.reset()
  fake.intlState.reset()
  saved = {
    type: "oauth",
    access: fake.intlState.access,
    refresh: fake.intlState.refresh,
    deviceId: fake.intlState.deviceId,
    expires: Date.now() + 3600e3,
    accountId: "intl-1001",
    name: "Intl User",
    source: "oauth",
  }
  plugin = await AutoClawIntlAuthPlugin({ client })
  _internal.setUsageStatePath(join(tmpDir, `usage-${++usageSeq}.json`))
  _internal.campaignCache.clear()
  _internal.cardCache.clear()
})

describe("region wiring", () => {
  test("the 国际版 instance is its own provider", async () => {
    expect(plugin.auth.provider).toBe("autoclaw-intl")
    const cn = await _internal.AutoClawAuthPlugin({ client })
    expect(cn.auth.provider).toBe("autoclaw")
  })

  test("the region flags say: no subscription read, no web entry", () => {
    expect(_internal.INTL_REGION.subscribePath).toBeNull()
    expect(_internal.INTL_REGION.supportsWebEntry).toBe(false)
    expect(_internal.INTL_REGION.modelSet).toBe("intl")
    // the 国内版 keeps its own values
    expect(_internal.CN_REGION.subscribePath).toBe("/agentpay/v1/assistant/subscribe-info")
    expect(_internal.CN_REGION.supportsWebEntry).toBe(true)
    expect(_internal.CN_REGION.modelSet).toBe("cn")
  })

  test("config advertises the 国际版 api and its static catalog", async () => {
    const config = {}
    await plugin.config(config)
    const intl = config.provider["autoclaw-intl"]
    expect(intl.name).toBe("AutoClaw 国际版")
    expect(intl.api).toBe(fake.intlProxyBase)
    // the fallback table is region-bound: the 国际版 ships glm-5.4
    expect(Object.keys(intl.models)).toEqual(["glm-5.3", "glm-5.3-flash", "glm-5.4"])
    expect(intl.models["glm-5.4"]).toEqual({
      name: "GLM-5.4",
      reasoning: true,
      tool_call: true,
      limit: { context: 1048576, output: 131072 },
    })
    // the 国内版 fallback is untouched
    const cn = {}
    await _internal.AutoClawAuthPlugin({ client }).then((p) => p.config(cn))
    expect(Object.keys(cn.provider.autoclaw.models)).toEqual(["glm-5.3", "glm-5.3-flash"])
  })
})

describe("task list", () => {
  test("the 国际版's bare array is the task list", async () => {
    const tasks = await _internal.callTaskList(fake.intlState.access, _internal.INTL_REGION)
    expect(Array.isArray(tasks)).toBe(true)
    expect(tasks.map((t) => t.task_id)).toEqual([
      "daily_signin",
      "daily_inspiration_center",
      "invite_friends",
      "upgrade_pc_app",
    ])
    expect(tasks[0].reward_points).toBe(400)
    expect(fake.intlState.taskListCalls).toBe(1)
    // the 国内版 deployment was not touched
    expect(fake.state.taskListCalls).toBe(0)
  })

  test("the 国内版 envelope still parses to the same list", async () => {
    const tasks = await _internal.callTaskList(fake.state.access, _internal.CN_REGION)
    expect(tasks.map((t) => t.task_id)).toEqual(["daily_signin", "daily_inspiration_center"])
    expect(tasks[0].reward_points).toBe(200)
  })

  test("the 国际版's 400/day task still reaches the usage row", async () => {
    const usage = await plugin.auth.usage(getAuth)
    const row = usage.windows.find((w) => w.name === "每日签到")
    expect(row.display).toBe("今日未签（+400）")
  })
})

describe("usage", () => {
  test("windows: check-in and balance only — no web entry, plan from the region", async () => {
    const usage = await plugin.auth.usage(getAuth)
    expect(usage.plan).toBe("AutoClaw 国际版")
    expect(usage.signIn).toBe("kept")
    expect(usage.windows.map((w) => w.name)).toEqual(["每日签到", "积分余额"])
    expect(usage.windows.find((w) => w.name === "网页版快捷登录")).toBeUndefined()
    // the plan never comes from a subscription read (the 国际版 has no route)
    expect(fake.intlState.subscribeCalls).toBe(0)
  })

  test("a 'None' account name shows the vendor-userId fallback", async () => {
    saved = {
      ...saved,
      name: "None",
      accountId: "None",
      vendor: "zai",
      userId: ["1", "3", "3", "e", "8", "b", "7", "4"].join(""),
    }
    const usage = await plugin.auth.usage(getAuth)
    expect(usage.user).toBe("zai-133e8b74")
  })

  test("the wallet window is the same v2 shape with a Chinese label", async () => {
    const usage = await plugin.auth.usage(getAuth)
    expect(usage.windows.find((w) => w.name === "积分余额")).toEqual({ name: "积分余额", balance: 10700, unit: "积分" })
    expect(usage.balance).toBe("10,700 积分")
    // a second visible wallet adds its own Chinese label verbatim
    fake.intlState.walletTotal = 11000
    fake.intlState.walletRows = [
      { public_wallet_type: "reward", display_name: "奖励积分", balance: 10700, display: true, priority: 10 },
      { public_wallet_type: "daily", display_name: "每日积分", balance: 300, display: true, priority: 20 },
    ]
    const split = await plugin.auth.usage(getAuth)
    expect(split.balance).toBe("11,000 积分（奖励积分 10,700 · 每日积分 300）")
  })
})

describe("checkin", () => {
  test("claims the card and the 400/day task, then confirms the credit", async () => {
    fake.intlState.cardVisible = true
    fake.intlState.cardClaimable = 300
    // the income ledger seen before the writes (empty) and after (the 700)
    fake.intlState.incomeSequence = [
      [],
      [
        {
          wallet_id: "w-checkin",
          mutation_type: "credit",
          amount: 700,
          occurred_at: new Date().toISOString(),
          metadata: { description: "每日签到" },
        },
      ],
    ]
    const result = await plugin.auth.checkin(getAuth)
    expect(result.outcome).toBe("claimed")
    expect(result.credit).toBe(700) // 400 task + 300 card
    expect(result.message).toBe("签到成功，获得 400 积分；签到卡 +300 · 连签 1 天；已核对积分到账 +700")
    expect(fake.intlState.claimCalls).toBe(1)
    expect(fake.intlState.claimRequestIds[0]).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    )
    // only the sign-in task is pressed (the inspiration center stays retired)
    expect(fake.intlState.taskCalls.map((c) => c.task_id)).toEqual(["daily_signin"])
    // the card was read once and read back after the claim
    expect(fake.intlState.cardCalls).toBeGreaterThanOrEqual(2)
    expect(fake.intlState.subscribeCalls).toBe(0)
  })

  test("the login event's activity payout is confirmed on the 国际版", async () => {
    fake.intlState.creditOnUserInfo = { amount: 10000, description: "每周限时激励" }
    fake.intlState.cardVisible = true
    const result = await plugin.auth.checkin(getAuth)
    expect(result.outcome).toBe("claimed")
    // 400 task + 300 card; the activity reward is reported, never added to credit
    expect(result.credit).toBe(700)
    expect(result.message).toContain("活动奖励已到账 +10,000（每周限时激励）")
    expect(fake.intlState.userInfoCalls.length).toBe(1)
  })

  test("an already claimed day reports done without writing", async () => {
    fake.intlState.cardVisible = true
    fake.intlState.cardStatus = "claimed"
    fake.intlState.signinDone = true
    const result = await plugin.auth.checkin(getAuth)
    expect(result.outcome).toBe("done")
    expect(result.message).toContain("今天已签到")
    expect(result.message).toContain("签到卡今日已领")
    expect(fake.intlState.claimCalls).toBe(0)
    expect(fake.intlState.taskCalls).toEqual([])
  })

  test("without a visible card the task alone is claimed", async () => {
    const result = await plugin.auth.checkin(getAuth)
    expect(result.outcome).toBe("claimed")
    expect(result.credit).toBe(400)
    expect(result.message).toContain("签到成功，获得 400 积分")
    expect(result.message).not.toContain("签到卡")
    expect(fake.intlState.claimCalls).toBe(0)
    expect(fake.intlState.subscribeCalls).toBe(0)
  })

  test("a card whose server day has not turned claims and presses nothing", async () => {
    fake.intlState.cardVisible = true
    fake.intlState.cardBizDate = _internal.beijingDayOf(new Date(Date.now() - 86400e3))
    const result = await plugin.auth.checkin(getAuth)
    expect(result.outcome).toBe("inactive")
    expect(result.message).toContain("官方签到尚未跨日")
    expect(fake.intlState.claimCalls).toBe(0)
    expect(fake.intlState.taskCalls).toEqual([])
    expect(fake.intlState.taskListCalls).toBe(0)
  })

  test("a failing task list leaves the check-in row out without failing usage", async () => {
    fake.intlState.taskListMode = "error"
    const usage = await plugin.auth.usage(getAuth)
    expect(usage.signIn).toBe("kept")
    expect(usage.windows.map((w) => w.name)).toEqual(["积分余额"])
  })

  test("a retired task route degrades the task segment while the card still claims", async () => {
    fake.intlState.taskListMode = "retired"
    fake.intlState.cardVisible = true
    fake.intlState.cardClaimable = 300
    const result = await plugin.auth.checkin(getAuth)
    expect(result.outcome).toBe("claimed")
    expect(result.credit).toBe(300)
    expect(result.message).toContain("签到任务接口已下线")
    expect(result.message).toContain("签到卡 +300")
    expect(fake.intlState.taskCalls).toEqual([])
  })

  test("claims a newbie task on the 国际版 host", async () => {
    fake.intlState.newbieTasks = [
      { task_category: "intl_newbie", status: "claim", title: "完善资料", reward_points: 200 },
    ]
    fake.intlState.signinDone = true
    const result = await plugin.auth.checkin(getAuth)
    expect(result.outcome).toBe("claimed")
    expect(result.credit).toBe(200)
    expect(result.message).toContain("新手任务 完善资料 +200")
    expect(fake.intlState.identityCompleteCalls).toBe(1)
    expect(fake.state.identityCompleteCalls).toBe(0)
  })

  test("a near-expiry token renews against the 国际版 host", async () => {
    saved = {
      type: "oauth",
      access: "stale-token",
      refresh: fake.intlState.refresh,
      deviceId: fake.intlState.deviceId,
      expires: Date.now() + 30_000,
    }
    const usage = await plugin.auth.usage(getAuth)
    expect(fake.intlState.refreshCalls.length).toBe(1)
    expect(saved.access).toBe(fake.intlState.access)
    expect(usage.plan).toBe("AutoClaw 国际版")
  })
})

describe("models", () => {
  test("the catalog comes from the 国际版 host with six models", async () => {
    const p = { models: {} }
    const list = await plugin.provider.models(p, { auth: saved })
    expect(Object.keys(list)).toEqual([
      "auto",
      "auto-fast",
      "glm-5.4",
      "glm-5.3",
      "glm-5.3-flash",
      "glm-5.3-flashx-legal",
    ])
    expect(list["glm-5.4"]).toEqual({
      name: "GLM-5.4",
      reasoning: true,
      tool_call: true,
      limit: { context: 1048576, output: 131072 },
      rate: "低",
      modalities: { input: ["text", "image"], output: ["text"] },
    })
    expect(fake.intlState.catalogCalls).toBe(1)
    expect(fake.state.catalogCalls).toBe(0)
  })

  test("a chat routed by name reaches the 国际版 proxy with the glm-5.4 route", async () => {
    const hooks = await plugin.auth.loader(getAuth)
    expect(hooks.baseURL).toBe(fake.intlProxyBase)
    const res = await hooks.fetch("http://127.0.0.1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "glm-5.4", messages: [{ role: "user", content: "hi" }], max_tokens: 100 }),
    })
    expect(res.ok).toBe(true)
    const answer = await res.json()
    expect(answer.choices[0].message.content).toBe("你好（glm-5.4）")
    // route resolution used the 国际版 static table; the body got the small
    // max_tokens lifted to the proxy's floor
    expect(fake.intlState.lastProxyHeaders["x-request-model"]).toBe("zai_glm-5.4")
    expect(fake.intlState.chatCalls[0].max_tokens).toBe(10000)
    expect(fake.intlState.chatCalls[0].model).toBe("glm-5.4")
  })
})

describe("subscription", () => {
  test("the 国际版 never reads subscription info", async () => {
    await plugin.auth.usage(getAuth)
    await plugin.auth.checkin(getAuth)
    expect(fake.intlState.subscribeCalls).toBe(0)
    // and the 国内版 deployment's route is untouched by these cases
    expect(fake.state.subscribeCalls).toBe(0)
  })
})

describe("intl account isolation and the UA guard", () => {
  test("the account key is prefixed with the intl provider id, never the CN one", () => {
    const auth = { uid: "898347" }
    expect(_internal.accountKey("autoclaw-intl", auth)).toBe("autoclaw-intl|uid:898347")
    expect(_internal.accountKey("autoclaw", auth)).toBe("autoclaw|uid:898347")
    expect(_internal.accountKey("autoclaw-intl", auth)).not.toBe(_internal.accountKey("autoclaw", auth))
  })

  test("account-domain headers carry a client User-Agent, never Bun's own", () => {
    for (const region of [CN_REGION, INTL_REGION]) {
      const h = _internal.userapiHeaders("", region)
      expect(h["User-Agent"]).toMatch(/^AutoClaw\//)
      expect(h["User-Agent"]).not.toMatch(/^Bun\//)
    }
    const p = _internal.proxyHeaders("tok", "zai_auto", INTL_REGION)
    expect(p["User-Agent"]).toMatch(/^AutoClaw\//)
  })
})

describe("0.11.0 intl spot checks for upstream auth-code protections", () => {
  test("intl refresh code 400000 throws expired on the intl host only", async () => {
    fake.intlState.refreshCodeOverride = 400_000
    await expect(
      plugin.auth.refresh({ type: "oauth", access: fake.intlState.access, refresh: "intl-r-1" }),
    ).rejects.toMatchObject({ signIn: "expired" })
    expect(fake.intlState.refreshCalls.length).toBe(1)
    expect(fake.state.refreshCalls.length).toBe(0)
  })

  test("intl auth.refresh without refresh token throws expired", async () => {
    await expect(plugin.auth.refresh({ type: "oauth", access: fake.intlState.access, refresh: "" })).rejects.toMatchObject({
      signIn: "expired",
    })
  })

  test("intl non-2xx refresh with body 400000 throws expired", async () => {
    fake.intlState.refreshHttpStatus = 403
    fake.intlState.refreshCodeOverride = 400_000
    await expect(
      plugin.auth.refresh({ type: "oauth", access: fake.intlState.access, refresh: "intl-r-2" }),
    ).rejects.toMatchObject({ signIn: "expired" })
  })

  test("intl usage wallet 200 + 410000 returns signIn expired on the intl host", async () => {
    fake.intlState.walletCode = 410_000
    const usage = await plugin.auth.usage(getAuth)
    expect(usage.signIn).toBe("expired")
    expect(usage.error).toContain("重新登录")
    expect(fake.intlState.walletCalls).toBe(1)
    expect(fake.state.walletCalls).toBe(0)
  })
})
