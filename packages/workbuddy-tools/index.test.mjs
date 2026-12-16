import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { WorkBuddyToolsPlugin, _internal } from "./index.mjs"
import { fakeWorkBuddy } from "./fake.mjs"

// every test runs against fake.mjs (a local Bun.serve) and a plugin-auth.json
// the test writes in a fresh temp dir: no network, and magpie's own config
// dir under the real home is never read or written.

const { NO_ACCOUNT } = _internal
let fake
let dir
const savedEnv = { ...process.env }

// The bases are fixed for the run (the fake's port); a .env in the repo must
// not point them elsewhere.
const BASES = () => {
  process.env.WORKBUDDY_TOOLS_CN_BASE = fake.url
  process.env.WORKBUDDY_TOOLS_AI_BASE = fake.url
}

// account is one plugin-auth.json entry: a fake token, an id, a site's domain
// and an end far ahead (or in the past, for the expired ones).
const account = (name, domain, patch = {}) => ({
  type: "oauth",
  access: `access-${name}`,
  refresh: `refresh-${name}`,
  expires: Date.now() + 3600e3,
  accountId: name,
  uid: `uid-${name}`,
  domain,
  tokenType: "Bearer",
  ...patch,
})

const cn = (name, patch) => account(name, "www.workbuddy.cn", patch)
const ai = (name, patch) => account(name, "www.workbuddy.ai", patch)

async function writeAuth(store) {
  const file = join(dir, "plugin-auth.json")
  if (store === null) await rm(file, { force: true })
  else await writeFile(file, JSON.stringify(store), "utf8")
}

const pluginWith = async (options = {}) => WorkBuddyToolsPlugin({}, { dir, ...options })

const row = async (file) => (await readFile(file, "utf8")).trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))

beforeAll(() => {
  fake = fakeWorkBuddy()
  BASES()
})

afterAll(() => {
  fake.server.stop(true)
})

beforeEach(async () => {
  fake.state.reset()
  dir = await mkdtemp(join(tmpdir(), "workbuddy-tools-"))
  process.env.WORKBUDDY_TOOLS_HOURLY = "6"
  await writeAuth({
    workbuddy: cn("charlie"),
    "workbuddy#alpha": cn("alpha"),
    "workbuddy#bravo": cn("bravo"),
  })
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
  for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k]
  Object.assign(process.env, savedEnv)
  BASES()
})

describe("the plugin", () => {
  test("a plugin function answering a tool hook only", async () => {
    const plugin = await pluginWith()
    expect(typeof WorkBuddyToolsPlugin).toBe("function")
    expect(Object.keys(plugin)).toEqual(["tool"])
    expect(Object.keys(plugin.tool).sort()).toEqual(["workbuddy_fetch", "workbuddy_search", "workbuddy_search_web"])
  })

  test("the arguments are JSON Schema, no zod", async () => {
    const { tool } = await pluginWith()
    expect(tool.workbuddy_search.args).toEqual({
      type: "object",
      properties: {
        query: { type: "string", description: "要搜索的问题" },
        site: { type: "string", enum: ["workbuddy", "workbuddy-ai"], description: "站点（默认 workbuddy 国内站）" },
        account: { type: "string", description: "指定账号键，如 workbuddy#xxxxx（默认最少最近使用）" },
        timeout_seconds: { type: "integer", description: "超时秒数（默认 120，上限 300）" },
        search_mode: {
          type: "integer",
          description:
            "搜索档位（默认 2）。同一 agent 循环的强度档：2 起步最省，3/4 检索更宽（耗时与轮次不一定少，2026-12 实测）；1/0 无效。一般不用填",
        },
        max_chars: {
          type: "integer",
          description: "答案字符数上限（默认 6000，上限 100000）。超长时保留开头的结论部分并注明原文长度；需要完整长文时调大",
        },
      },
      required: ["query"],
    })
    expect(tool.workbuddy_fetch.args.required).toEqual(["url"])
    expect(tool.workbuddy_fetch.args.properties.url.type).toBe("string")
    expect(tool.workbuddy_search_web.args.required).toEqual(["query"])
    expect(tool.workbuddy_search_web.args.properties.count.maximum).toBe(20)
  })
})

describe("workbuddy_search_web", () => {
  test("bridges the host web_search MCP tool and returns its text", async () => {
    let seen
    const fakeFetch = async (url, init) => {
      seen = { url, body: JSON.parse(init.body) }
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "1. Result — https://example.com" }] } }))
    }
    const { tool } = await pluginWith({ webSearchFetch: fakeFetch })
    const out = await tool.workbuddy_search_web.execute({
      query: "openai codex",
      count: 3,
      allowed_domains: ["github.com"],
      recency_days: 7,
      search_context_size: "high",
    })
    expect(out).toBe("1. Result — https://example.com")
    expect(seen.url).toBe(_internal.DEFAULT_WEB_SEARCH_URL)
    expect(seen.body.params.name).toBe("web_search")
    expect(seen.body.params.arguments).toMatchObject({
      query: "openai codex",
      count: 3,
      allowed_domains: ["github.com"],
      recency_days: 7,
      search_context_size: "high",
    })
  })

  test("rejects malformed arguments without calling the host", async () => {
    let calls = 0
    const { tool } = await pluginWith({ webSearchFetch: async () => { calls++; return new Response("{}") } })
    expect(await tool.workbuddy_search_web.execute({ query: "" })).toBe("执行失败：query 不能为空")
    expect(await tool.workbuddy_search_web.execute({ query: "x", count: 21 })).toContain("count")
    expect(await tool.workbuddy_search_web.execute({ query: "x", search_context_size: "huge" })).toContain("search_context_size")
    expect(calls).toBe(0)
  })

  test("turns an MCP error into a concise failure message", async () => {
    const { tool } = await pluginWith({
      webSearchFetch: async () => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { message: "search provider unavailable" } })),
    })
    expect(await tool.workbuddy_search_web.execute({ query: "x" })).toBe("执行失败：Magpie web_search 失败：search provider unavailable")
  })
})

describe("workbuddy_search", () => {
  test("the whole agent loop: synthesis answer, progress and account in the metadata", async () => {
    const { tool } = await pluginWith()
    const out = await tool.workbuddy_search.execute({ query: "上海天气" })

    // the answer body, then the metadata line
    expect(out).toContain("关于「上海天气」的综合答案。")
    expect(out).toContain("站点 workbuddy")
    expect(out).toContain("账号 workbuddy") // the bare id is first, on a first use
    expect(out).toContain("credits 变化 0")
    expect(out).toContain("进度 web_search success (8 条) / web_fetch success (1 条)")
    expect(out).toContain("来源 example.com×2, openai.com；")
    expect(out).toMatch(/耗时 \d+\.\d 秒/)
    expect(out.startsWith("执行失败")).toBe(false)

    // the request: the desktop client's body, the bare id's token, the one header
    expect(fake.state.searchBody).toEqual({ query: "上海天气", search_mode: 2, stream: true, biz_via: "public" })
    expect(fake.state.calls.search).toHaveLength(1)
    expect(fake.state.calls.search[0].access).toBe("access-charlie")
    expect(fake.state.calls.search[0].headers["content-type"]).toBe("application/json")
    expect(fake.state.calls.search[0].headers["x-conversation-request-id"]).toMatch(/^[0-9a-f]{32}$/)
  })

  test("a relative-time query is stamped with the real date before it goes upstream", async () => {
    const { tool } = await pluginWith()
    const rel = await tool.workbuddy_search.execute({ query: "上海今天天气" })
    expect(rel).toContain("关于「")
    const now = new Date(Date.now() + 8 * 3600 * 1000)
    const stamped = `[当前时间：${now.getUTCFullYear()}年${now.getUTCMonth() + 1}月${now.getUTCDate()}日] 上海今天天气`
    expect(fake.state.searchBody).toEqual({ query: stamped, search_mode: 2, stream: true, biz_via: "public" })
  })

  test("an answer past max_chars is cut with its full length named, max_chars rides the body", async () => {
    const { tool } = await pluginWith()
    const out = await tool.workbuddy_search.execute({ query: "上海天气", max_chars: 5 })
    expect(out).toContain("…（已截断，原文")
    expect(out).toMatch(/原文 \d+ 字符/)
    expect(out).toContain("站点 workbuddy") // the metadata line survives the cut
    expect(fake.state.searchBody).toEqual({
      query: "上海天气",
      search_mode: 2,
      stream: true,
      biz_via: "public",
    })
    // an answer within the cap goes through whole
    const whole = await tool.workbuddy_search.execute({ query: "上海天气" })
    expect(whole).not.toContain("已截断")
  })

  test("a bad JSON frame is skipped, the answer still arrives", async () => {
    fake.state.searchMode = "garbage"
    const { tool } = await pluginWith()
    const out = await tool.workbuddy_search.execute({ query: "garbage frame" })
    expect(out).toContain("关于「garbage frame」的综合答案。")
  })

  test("a stream that ends without done is an error message, never a throw", async () => {
    fake.state.searchMode = "truncate"
    const { tool } = await pluginWith()
    const out = await tool.workbuddy_search.execute({ query: "half" })
    expect(out).toMatch(/^执行失败：/)
    expect(out).toContain("未返回结果")
  })

  test("no query is a message", async () => {
    const { tool } = await pluginWith()
    expect(await tool.workbuddy_search.execute({})).toBe("执行失败：query 不能为空")
  })

  test("an unknown site is a message", async () => {
    const { tool } = await pluginWith()
    expect(await tool.workbuddy_search.execute({ query: "x", site: "workbuddy-eu" })).toContain("执行失败：未知站点")
  })

  test("a 401 on the first account: the store re-read, the next account answers", async () => {
    // the bare id's token is refused, the first key by name's accepted
    const real = globalThis.fetch
    const p = await pluginWith({
      fetch: async (url, init) =>
        init?.method === "POST" && String(url).endsWith("/agenttool/v1/agentic_search") && init.headers.Authorization === "Bearer access-charlie"
          ? new Response(JSON.stringify({ code: 401, msg: "token expired" }), { status: 401 })
          : real(url, init),
    })
    const out = await p.tool.workbuddy_search.execute({ query: "retry" })
    expect(out).toContain("关于「retry」的综合答案。")
    expect(out).toContain("账号 workbuddy#alpha")
    expect(fake.state.calls.search.map((c) => c.access)).toEqual(["access-alpha"])
  })

  test("an ordinary 403 on one account retries on the next; 11140 is said, not retried", async () => {
    // the first account's search is refused with an ordinary 403 (not 11140)
    const real = globalThis.fetch
    const p = await pluginWith({
      fetch: async (url, init) =>
        String(url).endsWith("/agenttool/v1/agentic_search") && init.headers.Authorization === "Bearer access-charlie"
          ? new Response(JSON.stringify({ code: 11133, msg: "Invalid request parameters" }), { status: 403 })
          : real(url, init),
    })
    const out = await p.tool.workbuddy_search.execute({ query: "retry 403" })
    expect(out).toContain("关于「retry 403」的综合答案。")
    expect(out).toContain("账号 workbuddy#alpha")
    expect(fake.state.calls.search.map((c) => c.access)).toEqual(["access-alpha"])
  })

  test("the hourly bound: the seventh search says the site is spent, the sixth went through", async () => {
    process.env.WORKBUDDY_TOOLS_HOURLY = "2"
    const { tool } = await pluginWith()
    await writeAuth({ workbuddy: cn("charlie") }) // one account, so the bound is about to fill
    expect(await tool.workbuddy_search.execute({ query: "1" })).not.toMatch(/^执行失败/)
    expect(await tool.workbuddy_search.execute({ query: "2" })).not.toMatch(/^执行失败/)
    const third = await tool.workbuddy_search.execute({ query: "3" })
    expect(third).toBe("执行失败：该站点全部账号本轮已用尽，60 分钟后重置")
    expect(fake.state.calls.search).toHaveLength(2)
  })

  test("the bound is spread over accounts: each is searched once before any is twice", async () => {
    process.env.WORKBUDDY_TOOLS_HOURLY = "1"
    await writeAuth({ "workbuddy#a": cn("a"), "workbuddy#b": cn("b") })
    const { tool } = await pluginWith()
    expect(await tool.workbuddy_search.execute({ query: "1" })).toContain("账号 workbuddy#a")
    expect(await tool.workbuddy_search.execute({ query: "2" })).toContain("账号 workbuddy#b")
    expect(await tool.workbuddy_search.execute({ query: "3" })).toBe("执行失败：该站点全部账号本轮已用尽，60 分钟后重置")
    expect(fake.state.calls.search.map((c) => c.access)).toEqual(["access-a", "access-b"])
  })
})

describe("workbuddy_fetch", () => {
  test("a page read: title and body, the desktop CLI's fingerprint", async () => {
    const { tool } = await pluginWith()
    const out = await tool.workbuddy_fetch.execute({ url: "https://example.com/page" })
    expect(out).toBe("# Fetched by access-charlie\n\n正文 of https://example.com/page")

    expect(fake.state.fetchBody).toEqual({
      url: "https://example.com/page",
      format: "markdown",
      prompt: "提取并返回该网页的主要正文内容",
      timeout: 30,
      max_length: 50000,
    })
    const h = fake.state.calls.fetch[0].headers
    expect(h.authorization).toBe("Bearer access-charlie")
    expect(h["x-wb-uid"]).toBe("uid-charlie")
    expect(h["x-user-id"]).toBe("uid-charlie")
    expect(h["x-ide-type"]).toBe("workbuddy-desktop")
    expect(h["x-ide-name"]).toBe("WorkBuddy")
    expect(h["x-agent-runtime"]).toBe("cli")
    expect(h["user-agent"]).toBe("CodeBuddy/1.0.0")
    expect(h["x-conversation-id"]).toMatch(/^[0-9a-f]{32}$/)
  })

  test("a 401 on the first account: the store re-read, the next account answers", async () => {
    fake.state.fetchFor = { "access-charlie": 401 }
    const { tool } = await pluginWith()
    const out = await tool.workbuddy_fetch.execute({ url: "https://example.com" })
    expect(out).toBe("# Fetched by access-alpha\n\n正文 of https://example.com")
    expect(fake.state.calls.fetch.map((c) => c.access)).toEqual(["access-charlie", "access-alpha"])
  })

  test("every account refused is a message listing the ones tried", async () => {
    fake.state.fetchStatus = 401
    const { tool } = await pluginWith()
    const out = await tool.workbuddy_fetch.execute({ url: "https://example.com" })
    // the two least recently used: the bare id, then the first key by name
    expect(out).toBe("执行失败：全部账号已被拒绝（401/403）：workbuddy, workbuddy#alpha")
    expect(fake.state.calls.fetch).toHaveLength(2)
  })

  test("a url that isn't http(s) is a message", async () => {
    const { tool } = await pluginWith()
    expect(await tool.workbuddy_fetch.execute({ url: "ftp://example.com" })).toBe("执行失败：url 须为 http/https")
    expect(await tool.workbuddy_fetch.execute({ url: "not a url" })).toContain("执行失败：url 不是合法地址")
    expect(await tool.workbuddy_fetch.execute({})).toBe("执行失败：url 不能为空")
  })

  test("a site's own 403 is another account's read, not a throw", async () => {
    fake.state.fetchFor = { "access-charlie": 403 }
    const { tool } = await pluginWith()
    const out = await tool.workbuddy_fetch.execute({ url: "https://example.com" })
    expect(out).toContain("Fetched by access-alpha")
  })

  test("two reads at a time on an account, the third waits for one to finish", async () => {
    await writeAuth({ workbuddy: cn("charlie") }) // one account: every read queues on it
    const sel = _internal.createSelector({ dir })
    let live = 0
    let peak = 0
    const read = () =>
      sel.slot("workbuddy", async () => {
        live += 1
        peak = Math.max(peak, live)
        await new Promise((r) => setTimeout(r, 20))
        live -= 1
      })
    await Promise.all([read(), read(), read()])
    expect(peak).toBe(2)
    expect(live).toBe(0)
    // the gate is released completely: a second round is as parallel as the first
    peak = 0
    await Promise.all([read(), read(), read(), read()])
    expect(peak).toBe(2)
  })
})

describe("accounts", () => {
  test("a named account's own hour is the one that runs out", async () => {
    process.env.WORKBUDDY_TOOLS_HOURLY = "1"
    const { tool } = await pluginWith()
    expect(await tool.workbuddy_search.execute({ query: "1", account: "workbuddy#bravo" })).toContain("账号 workbuddy#bravo")
    expect(await tool.workbuddy_search.execute({ query: "2", account: "workbuddy#bravo" })).toBe(
      "执行失败：该站点全部账号本轮已用尽，60 分钟后重置",
    )
    // another account is untouched
    expect(await tool.workbuddy_search.execute({ query: "3", account: "workbuddy#alpha" })).toContain("账号 workbuddy#alpha")
  })

  test("an expired token is never picked", async () => {
    await writeAuth({ workbuddy: cn("old", { expires: Date.now() - 1000 }), "workbuddy#ok": cn("ok") })
    const { tool } = await pluginWith()
    const out = await tool.workbuddy_fetch.execute({ url: "https://example.com" })
    expect(out).toContain("Fetched by access-ok")
    expect(fake.state.calls.fetch.map((c) => c.access)).toEqual(["access-ok"])
  })

  test("an all-expired store is the sign-in prompt", async () => {
    await writeAuth({ workbuddy: cn("old", { expires: 1 }) })
    const { tool } = await pluginWith()
    expect(await tool.workbuddy_search.execute({ query: "x" })).toBe(`执行失败：${NO_ACCOUNT}`)
    expect(fake.state.calls.search).toHaveLength(0)
  })

  test("a named account that isn't there lists the ones that are", async () => {
    const { tool } = await pluginWith()
    expect(await tool.workbuddy_search.execute({ query: "x", account: "workbuddy#nope" })).toBe(
      "执行失败：账号 workbuddy#nope 不存在（可用：workbuddy, workbuddy#alpha, workbuddy#bravo）",
    )
  })

  test("a named account of the other site is refused with the reason", async () => {
    await writeAuth({ "workbuddy#alpha": cn("alpha"), "workbuddy-ai": ai("a") })
    const { tool } = await pluginWith()
    const out = await tool.workbuddy_search.execute({ query: "x", account: "workbuddy-ai" })
    expect(out).toBe("执行失败：账号 workbuddy-ai 不属于站点 workbuddy（可用：workbuddy#alpha）")
  })

  test("a named account is the one used", async () => {
    const { tool } = await pluginWith()
    const out = await tool.workbuddy_search.execute({ query: "x", account: "workbuddy#bravo" })
    expect(out).toContain("账号 workbuddy#bravo")
    expect(fake.state.calls.search[0].access).toBe("access-bravo")
  })

  test("workbuddy-ai reads its own site, at the AI base", async () => {
    await writeAuth({ workbuddy: cn("charlie"), "workbuddy-ai": ai("a") })
    const { tool } = await pluginWith()
    const out = await tool.workbuddy_fetch.execute({ url: "https://example.com", site: "workbuddy-ai" })
    expect(out).toContain("Fetched by access-a")
    expect(out).toContain("正文 of https://example.com")
    expect(fake.state.calls.fetch).toHaveLength(1)
  })

  test("least recently used: two fetches go to different accounts", async () => {
    await writeAuth({ "workbuddy#a": cn("a"), "workbuddy#b": cn("b") })
    const { tool } = await pluginWith()
    await tool.workbuddy_fetch.execute({ url: "https://example.com/1" })
    await tool.workbuddy_fetch.execute({ url: "https://example.com/2" })
    expect(fake.state.calls.fetch.map((c) => c.access)).toEqual(["access-a", "access-b"])
  })

  test("a 403 with code 11140 is said as risk control, with the hint to check the account", async () => {
    // the real answer to a blocked account: 403, code 11140, PermissionDenied
    const real = () => new Response(JSON.stringify({ code: 11140, msg: "PermissionDenied", data: null }), { status: 403 })
    const p2 = await pluginWith({ fetch: async () => real() })
    const out = await p2.tool.workbuddy_search.execute({ query: "x" })
    expect(out).toContain("HTTP 403")
    expect(out).toContain("风控")
    expect(out).toContain("建议去官方 App 检查")
    expect(out.startsWith("执行失败")).toBe(true)
    expect(out.match(/风控/g)).toHaveLength(1)

    // an ordinary 403 is not the account-wide block: every account gets one
    // turn, then the refusal is said plainly
    const p3 = await pluginWith({ fetch: async () => new Response("{\"code\":11133,\"msg\":\"Invalid request parameters\"}", { status: 403 }) })
    const plain = await p3.tool.workbuddy_search.execute({ query: "x" })
    expect(plain).toBe("执行失败：全部账号已被拒绝（401/403）：workbuddy, workbuddy#alpha")
    expect(plain).not.toContain("风控")
  })
})

describe("the credits snapshot", () => {
  test("a search writes two lines, before and after, with Δ=0", async () => {
    const { tool } = await pluginWith()
    await tool.workbuddy_search.execute({ query: "credits" })
    const file = join(dir, "workbuddy-tools-credits.jsonl")
    const lines = await row(file)
    expect(lines).toHaveLength(2)
    expect(lines[0]).toMatchObject({ site: "workbuddy", account: "workbuddy", credits: 100 })
    expect(lines[1]).toMatchObject({ site: "workbuddy", account: "workbuddy", credits: 100 })
    expect(Date.parse(lines[0].at)).toBeLessThanOrEqual(Date.parse(lines[1].at))
    expect(fake.state.calls.meter).toHaveLength(2)
    expect(fake.state.calls.meter[0].headers.authorization).toBe("Bearer access-charlie")
    expect(fake.state.calls.meter[0].headers["x-domain"]).toBe("www.workbuddy.cn")
    expect(fake.state.calls.meter[0].headers["user-agent"]).toBe("WorkBuddy/5.12.3")
  })

  test("a credit change is not blocked, only said", async () => {
    // the meter moves between the two reads: 100 before, 103 after
    const real = globalThis.fetch
    let n = 0
    const p = await pluginWith({
      fetch: async (url, init) => {
        if (String(url).includes("/billing/meter/")) {
          n += 1
          return new Response(JSON.stringify({ code: 0, data: { TotalCredits: n === 1 ? 100 : 103 } }), { status: 200 })
        }
        return real(url, init)
      },
    })
    const out = await p.tool.workbuddy_search.execute({ query: "credits" })
    expect(out).toContain("关于「credits」的综合答案。")
    expect(out).toContain("credits 变化 +3")
    expect(n).toBe(2)
  })

  test("a failing meter is a null line and never fails the search", async () => {
    fake.state.meterFails = true
    const { tool } = await pluginWith()
    const out = await tool.workbuddy_search.execute({ query: "meter down" })
    expect(out).toContain("关于「meter down」的综合答案。")
    const lines = await row(join(dir, "workbuddy-tools-credits.jsonl"))
    expect(lines).toHaveLength(2)
    expect(lines.map((l) => l.credits)).toEqual([null, null])
  })
})

describe("no store", () => {
  test("a missing plugin-auth.json says sign in", async () => {
    await writeAuth(null)
    const { tool } = await pluginWith()
    expect(await tool.workbuddy_search.execute({ query: "x" })).toBe(`执行失败：${NO_ACCOUNT}`)
    expect(await tool.workbuddy_fetch.execute({ url: "https://example.com" })).toBe(`执行失败：${NO_ACCOUNT}`)
  })

  test("an empty store too", async () => {
    await writeAuth({})
    const { tool } = await pluginWith()
    expect(await tool.workbuddy_fetch.execute({ url: "https://example.com" })).toBe(`执行失败：${NO_ACCOUNT}`)
  })

  test("the sign-in prompt names the command", () => {
    expect(NO_ACCOUNT).toContain("magpie plugin login workbuddy")
  })
})

describe("internals", () => {
  test("a relative-time query gets the real date stamped in", () => {
    const at = Date.UTC(2026, 11, 11, 4, 0, 0) // 2026-12-11 04:00 UTC = 北京时间 12:00
    expect(_internal.anchorDate("今日AI热点", at)).toBe("[当前时间：2026年12月11日] 今日AI热点")
    expect(_internal.anchorDate("本月大模型发布", at)).toBe("[当前时间：2026年12月11日] 本月大模型发布")
    expect(_internal.anchorDate("latest Bun release", at)).toBe("[当前时间：2026年12月11日] latest Bun release")
  })

  test("a query with its own full date, or no relative word, is left alone", () => {
    const at = Date.UTC(2026, 11, 11, 4, 0, 0)
    expect(_internal.anchorDate("2026年12月11日 AI 热点", at)).toBe("2026年12月11日 AI 热点")
    expect(_internal.anchorDate("2026-12-11 AI 热点", at)).toBe("2026-12-11 AI 热点")
    expect(_internal.anchorDate("Bun 是什么", at)).toBe("Bun 是什么")
    expect(_internal.anchorDate("", at)).toBe("")
  })

  test("WORKBUDDY_SEARCH_HOURLY is read as the bound's older name", () => {
    const saved = process.env.WORKBUDDY_TOOLS_HOURLY
    delete process.env.WORKBUDDY_TOOLS_HOURLY
    process.env.WORKBUDDY_SEARCH_HOURLY = "3"
    try {
      expect(_internal.HOURLY()).toBe(3)
    } finally {
      delete process.env.WORKBUDDY_SEARCH_HOURLY
      if (saved !== undefined) process.env.WORKBUDDY_TOOLS_HOURLY = saved
    }
  })

  test("the plugin reads the config dir from its input", () => {
    expect(_internal.dirFrom({ config: "/tmp/cfg" })).toBe("/tmp/cfg")
    expect(_internal.dirFrom({ config: { directory: "/tmp/cfg2" } })).toBe("/tmp/cfg2")
    expect(_internal.dirFrom({ directory: "/tmp/cfg3" })).toBe("/tmp/cfg3")
    expect(_internal.dirFrom({}, { dir: "/tmp/cfg4" })).toBe("/tmp/cfg4")
    expect(_internal.dirFrom({})).toBeUndefined()
  })

  test("a Bearer token in an upstream message is redacted", () => {
    expect(_internal.redact("refused: Authorization: Bearer ab.cd-12_x")).toBe("refused: Authorization: Bearer <token>")
    expect(_internal.cut("x".repeat(400), 10)).toBe("xxxxxxxxxx…")
  })

  test("an already-aborted caller stops the call with a message, not a throw", async () => {
    const { tool } = await pluginWith()
    const ctx = { abort: AbortSignal.abort() }
    expect(await tool.workbuddy_search.execute({ query: "x" }, ctx)).toBe("执行失败：请求已取消")
    expect(await tool.workbuddy_fetch.execute({ url: "https://example.com" }, ctx)).toBe("执行失败：请求已取消")
    expect(_internal.abortSaid({ name: "TimeoutError" })).toBe("请求超时")
  })

  test("usable: the bare id first, then by key, expired ones out", () => {
    const store = {
      "workbuddy#b": cn("b"),
      workbuddy: cn("a"),
      "workbuddy#a": cn("a", { expires: 1 }),
      "workbuddy-ai": ai("ai"),
      "workbuddy#c": cn("c", { domain: "www.workbuddy.ai" }),
    }
    expect(_internal.usable(store, _internal.SITES.workbuddy).map((c) => c.key)).toEqual(["workbuddy", "workbuddy#b"])
    expect(_internal.usable(store, _internal.SITES["workbuddy-ai"]).map((c) => c.key)).toEqual(["workbuddy-ai"])
  })

  test("TotalCredits is found in a nested summary", () => {
    expect(_internal.totalCredits({ code: 0, data: { Summary: { TotalCredits: 42 } } })).toBe(42)
    expect(_internal.totalCredits({ TotalCredits: "7.5" })).toBe(7.5)
    expect(_internal.totalCredits({})).toBeNull()
  })

  test("the source domains are counted, largest first", () => {
    expect(_internal.domainsOf(["a.com", "a.com", "https://b.org/x", "c.net", "c.net", "c.net"])).toBe("c.net×3, a.com×2, b.org")
    expect(_internal.domainsOf([])).toBe("")
  })

  test("the bases follow the env", () => {
    process.env.WORKBUDDY_TOOLS_CN_BASE = "http://cn.test/"
    expect(_internal.baseOf(_internal.SITES.workbuddy)).toBe("http://cn.test")
  })
})
