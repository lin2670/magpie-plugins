// magpie-workbuddy-tools — WorkBuddy's networked deep search and page reading,
// as tools magpie offers every agent (its MCP server /mcp/magpie/tools).
//
//   deep search: POST <site>/agenttool/v1/agentic_search, body {query,
//                search_mode: 2, stream: true, biz_via: "public"}; an SSE
//                stream whose `done` event carries `synthesis.content`, the
//                agent loop's final answer (multi-round websearch + reads +
//                synthesis, 10-60s)
//   page read:   POST <site>/agenttool/v1/webfetch, body {url, format, prompt,
//                timeout, max_length}; plain JSON {title, content} (0.3-2s)
//
// Sign-in is magpie's own: the accounts it already holds for the official
// workbuddy / workbuddy-ai plugins in plugin-auth.json. The file is only read,
// never written — renewing a token is workbuddy-auth's job. A billing meter
// (POST /billing/meter/get-user-resource-summary) snapshot before and after
// each search asserts the agenttool calls cost no credits.
//
// The arguments are JSON Schema, so the package needs no zod and no other
// dependency. magpie calls every exported function of a plugin as one of its
// own factories, so only the plugin is exported; tests reach the rest through
// `_internal`.

import { randomBytes } from "node:crypto"
import { appendFile, mkdir, readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"

// Each site: the key prefix of its accounts, the domain plugin-auth.json files
// them under, and the env var a test points at a fake of its own.
const SITES = {
  workbuddy: { key: "workbuddy", domain: "www.workbuddy.cn", env: "WORKBUDDY_TOOLS_CN_BASE", base: "https://www.workbuddy.cn", app: "5.12.3" },
  "workbuddy-ai": { key: "workbuddy-ai", domain: "www.workbuddy.ai", env: "WORKBUDDY_TOOLS_AI_BASE", base: "https://www.workbuddy.ai", app: "5.12.4" },
}

// Hourly searches per account. A deep search is ~5 upstream requests, and a
// few hundred in half an hour once tripped 403/11140 on an account, so the
// default stays well under it. WORKBUDDY_TOOLS_HOURLY overrides it
// (WORKBUDDY_SEARCH_HOURLY is read as its older name).
const HOURLY = () => positive(process.env.WORKBUDDY_TOOLS_HOURLY ?? process.env.WORKBUDDY_SEARCH_HOURLY, 6)
const HOUR_MS = 3600 * 1000
const FETCH_CONCURRENCY = 2
const MAX_SEARCH_SECONDS = 300
const MAX_FETCH_SECONDS = 120
const MAX_PROGRESS = 5
// answers measured 3.5K-21K chars; an agent turn only quotes a few lines, so
// the default cap keeps the head (the upstream leads with its conclusion) and
// names the full length when it cuts
const DEFAULT_ANSWER_CHARS = 6000
const MAX_ANSWER_CHARS = 100000
const DEFAULT_FETCH_PROMPT = "提取并返回该网页的主要正文内容"
const DEFAULT_FETCH_MAX = 50000
const MAX_FETCH_LENGTH = 100000
const DEFAULT_WEB_SEARCH_URL = "http://127.0.0.1:3425/mcp/magpie/web-search"
const MAX_WEB_SEARCH_SECONDS = 120
const NO_ACCOUNT = "没有已登录的 WorkBuddy 账号。在 magpie 里登录：magpie plugin login workbuddy"
const LIMIT = (minutes) => `该站点全部账号本轮已用尽，${minutes} 分钟后重置`
const RISK = "该账号疑似被风控限制（整号级），建议去官方 App 检查"

function positive(v, fallback) {
  const n = Number.parseInt(String(v ?? "").trim(), 10)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

// redact hides a sign-in in an upstream message. A token never belongs in a
// tool's answer, an exception's text included.
function redact(text) {
  return String(text ?? "").replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer <token>")
}

// cut keeps an error short: an upstream page or a stack is not something the
// agent can act on.
function cut(text, n = 300) {
  const s = redact(text).replace(/\s+/g, " ").trim()
  return s.length > n ? s.slice(0, n) + "…" : s
}

// abortSaid is a cancelled call said plainly: a timeout or the caller's
// ctx.abort otherwise reads as a DOMException's text.
function abortSaid(e) {
  if (e?.name === "TimeoutError") return "请求超时"
  if (e?.name === "AbortError") return "请求已取消"
  return undefined
}

// failed is the one shape every tool's failure takes: never a throw.
const failed = (e) => `执行失败：${cut(abortSaid(e) ?? e?.message ?? e)}`

// ---- the account store --------------------------------------------------------

// readStore reads plugin-auth.json (the OpenCode auth.json shape): a map of
// account keys to { type, access, refresh, expires, uid, domain, … }.
async function readStore(dir) {
  const file = join(dir, "plugin-auth.json")
  let raw
  try {
    raw = await readFile(file, "utf8")
  } catch (e) {
    if (e?.code === "ENOENT") throw new Error(NO_ACCOUNT)
    throw new Error(`读取 plugin-auth.json 失败：${e?.message ?? e}`)
  }
  let store
  try {
    store = JSON.parse(raw)
  } catch {
    throw new Error("plugin-auth.json 不是合法 JSON")
  }
  if (!store || typeof store !== "object" || Array.isArray(store)) throw new Error("plugin-auth.json 格式不对")
  return store
}

function belongs(key, site) {
  return typeof key === "string" && (key === site.key || (key.startsWith(site.key + "#") && key.length > site.key.length + 1))
}

// usable is the accounts of site whose sign-in has not ended: a token, and an
// `expires` (ms) still ahead. A domain naming a different build is skipped.
// The order is the one magpie's host picks a default account in — the bare id
// first, the rest by key — never the order the file happens to hold.
function usable(store, site, now = Date.now()) {
  const out = []
  for (const [key, a] of Object.entries(store)) {
    if (!belongs(key, site)) continue
    if (!a || typeof a !== "object" || !a.access) continue
    if (typeof a.domain === "string" && a.domain.trim() && a.domain.trim().toLowerCase() !== site.domain) continue
    if (typeof a.expires === "number" && a.expires > 0 && a.expires <= now) continue
    out.push({ key, auth: a })
  }
  return out.sort((x, y) => (x.key === site.key ? -1 : y.key === site.key ? 1 : x.key < y.key ? -1 : x.key > y.key ? 1 : 0))
}

// siteOf is the `site` argument, defaulting to the China build.
function siteOf(name) {
  const id = name === undefined || name === null || name === "" ? "workbuddy" : String(name).trim().toLowerCase()
  const site = SITES[id]
  if (!site) throw new Error(`未知站点：${id}（可用：${Object.keys(SITES).join(", ")}）`)
  return site
}

// totalCredits reads TotalCredits from a resource summary, whatever wrapper
// it comes in ({data: {...}}, {data: {Summary}}, or the object itself).
function totalCredits(json) {
  let found = null
  const walk = (v, depth = 0) => {
    if (found !== null || !v || typeof v !== "object" || depth > 4) return
    if (v.TotalCredits !== undefined && v.TotalCredits !== null && v.TotalCredits !== "") {
      const n = Number(v.TotalCredits)
      if (Number.isFinite(n)) found = n
    }
    for (const x of Object.values(v)) walk(x, depth + 1)
  }
  walk(json)
  return found
}

// ---- the HTTP side ------------------------------------------------------------

function baseOf(site) {
  const env = process.env[site.env]
  return typeof env === "string" && env.trim() ? env.trim().replace(/\/+$/, "") : site.base
}

const hex = (n = 16) => randomBytes(n).toString("hex")

// agentic_search carries only the sign-in: the client sends nothing else.
function searchHeaders(auth) {
  return {
    "Content-Type": "application/json",
    Authorization: "Bearer " + auth.access,
    "X-Conversation-Request-ID": hex(),
  }
}

// webfetch's fingerprint, as the desktop CLI sends it (fetchContentViaApi):
// the client's names and version, the account's uid, and fresh ids.
function fetchHeaders(auth) {
  return {
    Accept: "application/json, text/plain, */*",
    "Content-Type": "application/json;charset=UTF-8",
    "X-Requested-With": "XMLHttpRequest",
    "User-Agent": "CodeBuddy/1.0.0",
    Authorization: "Bearer " + auth.access,
    "X-User-Id": auth.uid ?? "",
    "X-Wb-Uid": auth.uid ?? "",
    "X-Agent-Intent": "craft",
    "X-Agent-Runtime": "cli",
    "X-Product": "",
    "X-IDE-Type": "workbuddy-desktop",
    "X-IDE-Name": "WorkBuddy",
    "X-IDE-Version": "1.0.0",
    "X-Conversation-ID": hex(),
    "X-Conversation-Request-ID": hex(),
    "X-Conversation-Message-ID": hex(),
  }
}

// meterHeaders is what workbuddy-auth's meterAsked sends its billing call.
function meterHeaders(site, auth) {
  const out = {
    "Content-Type": "application/json",
    Accept: "application/json",
    "User-Agent": "WorkBuddy/" + site.app,
    Authorization: "Bearer " + auth.access,
    "X-User-Id": auth.uid ?? "",
    "X-Product": "SaaS",
    "X-IDE-Type": "WorkBuddy",
  }
  if (typeof auth.domain === "string" && auth.domain.trim()) out["X-Domain"] = auth.domain.trim()
  if (typeof auth.enterpriseId === "string" && auth.enterpriseId.trim()) {
    out["X-Enterprise-Id"] = auth.enterpriseId.trim()
    out["X-Tenant-Id"] = auth.enterpriseId.trim()
  }
  return out
}

// refusal reads an upstream error body once: {status, code, msg, body}. A 403
// whose code is 11140, or whose body says PermissionDenied, is the
// account-wide risk-control block, said as such and never retried.
async function refusal(res) {
  const body = await res.text().catch(() => "")
  let env = null
  try {
    env = JSON.parse(body)
  } catch {}
  // the message and the code, in whichever wrapper the reply comes
  const msg = env ? String(env.msg ?? env.message ?? env.data?.msg ?? env.data?.message ?? env.error?.message ?? "") : body.trim().slice(0, 120)
  const code = env ? Number.parseInt(String(env.code ?? env.data?.code ?? env.error?.code ?? ""), 10) || 0 : 0
  return { status: res.status, code, msg, body }
}

const riskBlocked = (r) => r.status === 403 && (r.code === 11140 || /11140|PermissionDenied/i.test(r.body))

// httpError is a refused call said plainly, the risk-control hint included
// when that is what a 403 means.
function httpError(r, what) {
  const said = r.msg || (r.code ? `错误码 ${r.code}` : "无消息")
  const risk = riskBlocked(r) ? `；${RISK}` : ""
  return `${what}失败：HTTP ${r.status} ${said}${risk}`
}

// ---- SSE (agentic_search) -----------------------------------------------------
//
// Line by line: `event:` names the event, `data:` lines are joined (several
// per event), an empty line ends it. A data block that isn't JSON is skipped,
// never thrown: one bad frame must not lose the answer.

// sseFrame consumes one finished event. `tool_result` frames are the progress
// summary (at most MAX_PROGRESS); a `done` frame's synthesis.content is the
// answer itself, and its sources the domains the answer drew on.
function sseFrame(state, name, data) {
  if (!data) return
  let json
  try {
    json = JSON.parse(data)
  } catch {
    return
  }
  if (!json || typeof json !== "object") return
  if (name === "tool_result" && state.progress.length < MAX_PROGRESS) {
    const tool = String(json.tool ?? json.name ?? json.tool_name ?? "tool")
    const status = json.status ? " " + String(json.status) : ""
    const count = json.items_count ?? json.itemsCount
    state.progress.push(count === undefined ? tool + status : `${tool}${status} (${count} 条)`)
  }
  if (name === "done") {
    const content = json?.synthesis?.content
    if (typeof content === "string" && content.trim()) state.answer = content.trim()
    // sources: a plain host, a URL, or {url|link|domain|source}
    for (const s of Array.isArray(json.sources) ? json.sources : []) {
      const at = typeof s === "string" ? s : String(s?.url ?? s?.link ?? s?.domain ?? s?.source ?? "")
      if (at) state.sources.push(at)
    }
  }
}

// domainsOf counts the source hosts, largest first: "example.com×2, openai.com".
function domainsOf(sources) {
  const counts = new Map()
  for (const s of sources) {
    let host
    try {
      host = new URL(/^[a-z]+:\/\//i.test(s) ? s : "https://" + s).hostname
    } catch {
      continue
    }
    if (!host) continue
    counts.set(host, (counts.get(host) ?? 0) + 1)
  }
  return [...counts.entries()]
    .sort((x, y) => y[1] - x[1])
    .map(([host, n]) => (n > 1 ? `${host}×${n}` : host))
    .join(", ")
}

// readSSE drains a response body's stream through sseFrame and answers
// {answer, progress, sources}: answer null when the stream ended without one.
async function readSSE(body) {
  const state = { answer: null, progress: [], sources: [] }
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  let name = ""
  let data = []
  const line = (l) => {
    if (l === "") {
      if (data.length) sseFrame(state, name || "message", data.join("\n"))
      name = ""
      data = []
    } else if (l.startsWith("event:")) name = l.slice(6).trim()
    else if (l.startsWith("data:")) data.push(l.slice(5).replace(/^ /, ""))
  }
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    let i
    while ((i = buffer.indexOf("\n")) >= 0) {
      line(buffer.slice(0, i).replace(/\r$/, ""))
      buffer = buffer.slice(i + 1)
    }
  }
  buffer += decoder.decode()
  for (const l of buffer.split("\n")) line(l.replace(/\r$/, ""))
  line("")
  return state
}

// ---- the selector -------------------------------------------------------------
//
// One selector per plugin instance. Last-used times and throttle windows live
// in memory only: a magpie restart begins a new hour and a new rotation, which
// is what a long-running agent wants — the upstream limit is per account, and
// no state file is written for it.

function createSelector({ dir, fetchImpl = globalThis.fetch, now = Date.now } = {}) {
  const lastUsed = new Map()
  const searches = new Map()
  const slots = new Map()

  // configDir resolves magpie's config dir: the directory magpie hands the
  // plugin, MAGPIE_CONFIG_DIR, XDG_CONFIG_HOME, then the platform default.
  function configDir() {
    if (typeof dir === "string" && dir.trim()) return dir
    if (process.env.MAGPIE_CONFIG_DIR) return process.env.MAGPIE_CONFIG_DIR
    if (process.env.XDG_CONFIG_HOME) return join(process.env.XDG_CONFIG_HOME, "magpie")
    return join(String(process.env.HOME ?? "").trim() || homedir(), ".config", "magpie")
  }

  // throttle refuses a search past the hourly bound. The window slides: a
  // stamp is dropped an hour after it was taken. Only the accounts still under
  // the bound are offered, refused all at once when none is.
  function throttle(pool) {
    const t = now()
    const perAccount = HOURLY()
    const ready = []
    const waits = []
    for (const c of pool) {
      const kept = (searches.get(c.key) ?? []).filter((s) => t - s < HOUR_MS)
      searches.set(c.key, kept)
      if (kept.length < perAccount) ready.push(c)
      else waits.push(kept[0] + HOUR_MS - t)
    }
    if (ready.length) return { ready }
    return { message: LIMIT(Math.max(1, Math.ceil(Math.min(...waits) / 60000))) }
  }

  // slot is the per-account fetch concurrency gate: FETCH_CONCURRENCY reads at
  // a time on an account, a later one waiting for a place. A place is handed
  // over rather than freed — the ending read passes its own entry to the next
  // waiter — so the queue never holds more than the reads actually running.
  async function slot(key, fn) {
    let mine
    const q = slots.get(key) ?? []
    if (q.length < FETCH_CONCURRENCY) slots.set(key, [...q, (mine = { waiters: [] })])
    else mine = await new Promise((take) => q[0].waiters.push(take))
    try {
      return await fn()
    } finally {
      const take = mine.waiters.shift()
      if (take) take(mine)
      else slots.set(key, (slots.get(key) ?? []).filter((x) => x !== mine))
    }
  }

  // choose is an attempt's account: the least recently used among those not
  // already tried, the bare id first on a tie (usable's order). A named
  // account is checked by withAccounts and is the only one it offers.
  function choose(pool, avoid = new Set()) {
    return pool.filter((c) => !avoid.has(c.key)).sort((x, y) => (lastUsed.get(x.key) ?? 0) - (lastUsed.get(y.key) ?? 0))[0]
  }

  const touch = (key) => lastUsed.set(key, now())

  // withAccounts runs fn(candidate) against an account and moves to the next
  // one on a 401/403, re-reading the store first: workbuddy-auth may have
  // renewed a token meanwhile. It answers {refused} for a throttle refusal,
  // else fn's own result plus {key, auth}.
  async function withAccounts(site, { account, throttleFirst = false }, fn) {
    const named = account !== undefined && account !== null && String(account).trim() !== ""
    const key = named ? String(account).trim() : ""
    const avoid = new Set()
    const store = await readStore(configDir())
    let pool = usable(store, site)
    if (!pool.length && !named) throw new Error(NO_ACCOUNT)
    // a named account must belong to the site, and be one of its usable ones:
    // gone is not the same as expired
    const available = pool.map((c) => c.key).join(", ") || "无"
    if (named && !belongs(key, site)) throw new Error(`账号 ${key} 不属于站点 ${site.key}（可用：${available}）`)
    if (named && !pool.some((c) => c.key === key)) {
      const why = Object.hasOwn(store, key) ? "不存在或已过期" : "不存在"
      throw new Error(`账号 ${key} ${why}（可用：${available}）`)
    }
    if (throttleFirst) {
      // a named account's own hour is the one counted and refused
      const gate = throttle(named ? pool.filter((c) => c.key === key) : pool)
      if (!gate.ready) return { refused: gate.message }
      if (!named) pool = gate.ready
    }
    const tried = []
    for (let attempt = 0; attempt < 2; attempt++) {
      const c = choose(named ? pool.filter((x) => x.key === key) : pool, avoid)
      if (!c) break
      tried.push(c.key)
      const r = await fn(c)
      if (!r?.retry) return { ...r, key: c.key, auth: c.auth }
      avoid.add(c.key)
      // the second attempt is on a store read again: a renewal may have landed
      if (attempt === 0) {
        const fresh = usable(await readStore(configDir()), site)
        if (fresh.length) pool = fresh
      }
    }
    return { refused: named ? `账号 ${key} 已被拒绝（401/403）` : `全部账号已被拒绝（401/403）：${tried.join(", ")}` }
  }

  // searchUsed stamps a successful search on its account: the throttle's unit
  // is a search, not the ~5 upstream requests inside one.
  const searchUsed = (key) => searches.set(key, [...(searches.get(key) ?? []), now()])

  // creditsSnapshot asks the billing meter for the account's TotalCredits and
  // appends {at, site, account, credits} to <config>/workbuddy-tools-credits.jsonl.
  // Any failure appends credits: null instead, and never fails the tool.
  async function creditsSnapshot(site, key, auth) {
    let value = null
    try {
      const res = await fetchImpl(baseOf(site) + "/billing/meter/get-user-resource-summary", {
        method: "POST",
        headers: meterHeaders(site, auth),
        body: "{}",
        signal: AbortSignal.timeout(10000),
      })
      const raw = await res.text()
      if (res.ok) value = totalCredits(JSON.parse(raw))
    } catch {
      value = null
    }
    const row = JSON.stringify({ at: new Date(now()).toISOString(), site: site.key, account: key, credits: value })
    try {
      await mkdir(configDir(), { recursive: true })
      await appendFile(join(configDir(), "workbuddy-tools-credits.jsonl"), row + "\n", "utf8")
    } catch {
      // a snapshot is a courtesy: a read-only or full disk doesn't fail a search
    }
    return value
  }

  return { fetchImpl, configDir, choose, touch, withAccounts, searchUsed, slot, creditsSnapshot }
}

// ---- the tools ----------------------------------------------------------------

// anchorDate pins relative time words (今日/今天/本月/今年… and English today/
// this month…) to the machine's real date. The upstream anchors them badly
// (2026-12 measured: a query of just 今日AI热点 mixed last December's dense
// coverage in without a year on it), so the plugin stamps the full date into
// the query itself instead of trusting the caller. Only stamped when the query
// carries a relative word and no full date of its own (yyyy-m-d / yyyy/m/d);
// 北京时间 is the natural frame for these CN-site queries.
const RELATIVE_TIME =
  /(今天|今日|本日|昨日|昨天|前天|本周|本周一|本月|当月|今年|本年度|上半年|下半年|最近|最新|目前|当前|现在|today|yesterday|this week|this month|this year|latest|recent|currently)/i
const ABSOLUTE_DATE = /\d{4}\s*[-年/]\s*\d{1,2}\s*[-月/]\s*\d{1,2}/
function anchorDate(query, now = Date.now()) {
  if (!RELATIVE_TIME.test(query) || ABSOLUTE_DATE.test(query)) return query
  // 北京时间（UTC+8），与 .cn 站点读者一致：直接移 8 小时再取 y-m-d
  const bj = new Date(now + 8 * 3600 * 1000)
  const y = bj.getUTCFullYear()
  const m = bj.getUTCMonth() + 1
  const d = bj.getUTCDate()
  const date = `${y}年${m}月${d}日`
  return `[当前时间：${date}] ${query}`
}

function searchTool(sel) {
  return {
    description:
      "联网深度搜索（WorkBuddy agent 循环：多轮 websearch + 读页 + 综合）。适合要准确时效答案的问题；" +
      "耗时 10-60 秒，非快速检索。返回综合答案正文。" +
      // 上游对「今天/今日/最近」的时间锚定不可靠（2026-12 实测：query 只写「今日AI热点」时，
      // 一年前同月日的密集报道被混编进答案且不标年份）。调用方必须把完整日期写进 query。
      "查新闻/热点/版本号等时效信息时，务必把完整日期（含年份）写进 query，例如「2026-12-11 的 AI 热点」；" +
      "只写「今日/最近」会把一年前同月日的旧闻混进结果。",
    args: {
      type: "object",
      properties: {
        query: { type: "string", description: "要搜索的问题" },
        site: { type: "string", enum: ["workbuddy", "workbuddy-ai"], description: "站点（默认 workbuddy 国内站）" },
        account: { type: "string", description: "指定账号键，如 workbuddy#xxxxx（默认最少最近使用）" },
        timeout_seconds: { type: "integer", description: "超时秒数（默认 120，上限 300）" },
        search_mode: {
          type: "integer",
          description: "搜索档位（默认 2）。同一 agent 循环的强度档：2 起步最省，3/4 检索更宽（耗时与轮次不一定少，2026-12 实测）；1/0 无效。一般不用填",
        },
        max_chars: {
          type: "integer",
          description: `答案字符数上限（默认 ${DEFAULT_ANSWER_CHARS}，上限 ${MAX_ANSWER_CHARS}）。超长时保留开头的结论部分并注明原文长度；需要完整长文时调大`,
        },
      },
      required: ["query"],
    },
    async execute(args = {}, ctx = {}) {
      const started = Date.now()
      try {
        const query = typeof args.query === "string" ? args.query.trim() : ""
        if (!query) return "执行失败：query 不能为空"
        const site = siteOf(args.site)
        const seconds = Math.min(MAX_SEARCH_SECONDS, positive(args.timeout_seconds, 120))
        const maxChars = Math.min(MAX_ANSWER_CHARS, positive(args.max_chars, DEFAULT_ANSWER_CHARS))
        const signal = AbortSignal.any([AbortSignal.timeout(seconds * 1000), ...(ctx?.abort ? [ctx.abort] : [])])
        return await searchOnce(sel, site, anchorDate(query, started), {
          account: args.account,
          searchMode: Number.isInteger(args.search_mode) && args.search_mode >= 0 ? args.search_mode : 2,
          maxChars,
          signal,
          started,
          fetchImpl: sel.fetchImpl,
        })
      } catch (e) {
        return failed(e)
      }
    },
  }
}

async function searchOnce(sel, site, query, { account, searchMode = 2, maxChars = DEFAULT_ANSWER_CHARS, signal, started, fetchImpl }) {
  // a meter snapshot before the search on the account picked first, and one
  // after on whichever account answered: agenttool is free, and the two claim
  // it with a number
  const before = new Map()
  const out = await sel.withAccounts(site, { account, throttleFirst: true }, async (c) => {
    if (!before.has(c.key)) before.set(c.key, await sel.creditsSnapshot(site, c.key, c.auth))
    sel.touch(c.key)
    const res = await fetchImpl(baseOf(site) + "/agenttool/v1/agentic_search", {
      method: "POST",
      headers: searchHeaders(c.auth),
      body: JSON.stringify({ query, search_mode: searchMode, stream: true, biz_via: "public" }),
      signal,
    })
    // the account took the upstream hit whatever comes back: the throttle
    // counts the search, not its outcome
    sel.searchUsed(c.key)
    if (res.status === 401) {
      await res.body?.cancel().catch(() => {})
      return { retry: true }
    }
    if (res.status === 403) {
      const r = await refusal(res)
      // the account-wide block is not another account's fault: said, not retried
      if (riskBlocked(r)) return { failure: httpError(r, "深度搜索") }
      // an ordinary 403: the next account gets one turn
      return { retry: true }
    }
    if (!res.ok || !res.body) return { failure: httpError(await refusal(res), "深度搜索") }
    const state = await readSSE(res.body)
    if (!state.answer) return { failure: "未返回结果（可能超时或问题无结果）" }
    return { answer: state.answer, progress: state.progress, sources: state.sources }
  })
  if (out.failure) return `执行失败：${cut(out.failure)}`
  if (out.refused) return `执行失败：${cut(out.refused)}`

  // the meter reads after the answer: the same account the search ran on
  const start = before.get(out.key) ?? null
  const after = await sel.creditsSnapshot(site, out.key, out.auth).catch(() => null)
  const delta = typeof start === "number" && typeof after === "number" ? after - start : null
  const credits = delta === null ? "" : delta === 0 ? "；credits 变化 0" : `；credits 变化 ${delta > 0 ? "+" : ""}${delta}`
  const domains = domainsOf(out.sources)
  const progress = out.progress.length ? `；进度 ${out.progress.join(" / ")}` : ""
  const ms = Date.now() - started
  const sources = domains ? `来源 ${domains}；` : ""
  // answers run 3.5K-21K chars (measured): a whole one can eat an agent turn's
  // context. The head carries the direct answer (the upstream writes its
  // conclusion first), so an answer past max_chars is cut and says so with the
  // full length. The CLI can raise the cap; the agent path gets the default.
  const full = out.answer
  const answer = full.length > maxChars ? full.slice(0, maxChars) + `\n\n…（已截断，原文 ${full.length} 字符；magpie tool workbuddy-tools_workbuddy_search --max_chars ${MAX_ANSWER_CHARS} 可取全文）` : full
  return `${answer}\n\n---\n${sources}站点 ${site.key}；耗时 ${(ms / 1000).toFixed(1)} 秒；账号 ${out.key}${credits}${progress}`
}

function fetchTool(sel) {
  return {
    description: "读取一个 http(s) 网页返回清洗后的 Markdown 正文（WorkBuddy 服务端抓取，国内直连、无本机证书问题）。",
    args: {
      type: "object",
      properties: {
        url: { type: "string", description: "要读取的网页地址（http/https）" },
        prompt: { type: "string", description: `抓取意图（默认「${DEFAULT_FETCH_PROMPT}」）` },
        site: { type: "string", enum: ["workbuddy", "workbuddy-ai"], description: "站点（默认 workbuddy 国内站）" },
        account: { type: "string", description: "指定账号键，如 workbuddy#xxxxx（默认最少最近使用）" },
        max_length: { type: "integer", description: `正文上限字符数（默认 ${DEFAULT_FETCH_MAX}，上限 ${MAX_FETCH_LENGTH}）` },
        timeout_seconds: { type: "integer", description: "超时秒数（默认 30，上限 120）" },
      },
      required: ["url"],
    },
    async execute(args = {}, ctx = {}) {
      try {
        const url = typeof args.url === "string" ? args.url.trim() : ""
        if (!url) return "执行失败：url 不能为空"
        let parsed
        try {
          parsed = new URL(url)
        } catch {
          return `执行失败：url 不是合法地址：${cut(url, 120)}`
        }
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "执行失败：url 须为 http/https"
        const site = siteOf(args.site)
        const seconds = Math.min(MAX_FETCH_SECONDS, positive(args.timeout_seconds, 30))
        const prompt = typeof args.prompt === "string" && args.prompt.trim() ? args.prompt.trim() : DEFAULT_FETCH_PROMPT
        const maxLength = Math.min(MAX_FETCH_LENGTH, positive(args.max_length, DEFAULT_FETCH_MAX))
        const signal = AbortSignal.any([AbortSignal.timeout(seconds * 1000), ...(ctx?.abort ? [ctx.abort] : [])])
        return await fetchOnce(sel, site, url, { prompt, maxLength, seconds, signal, account: args.account, fetchImpl: sel.fetchImpl })
      } catch (e) {
        return failed(e)
      }
    },
  }
}

async function fetchOnce(sel, site, url, { prompt, maxLength, seconds, signal, account, fetchImpl }) {
  const out = await sel.withAccounts(site, { account }, (c) =>
    // the per-account concurrency gate is held for the read itself
    sel.slot(c.key, async () => {
      sel.touch(c.key)
      const res = await fetchImpl(baseOf(site) + "/agenttool/v1/webfetch", {
        method: "POST",
        headers: fetchHeaders(c.auth),
        body: JSON.stringify({ url, format: "markdown", prompt, timeout: Math.min(30, seconds), max_length: maxLength }),
        signal,
      })
      if (res.status === 401) {
        await res.body?.cancel().catch(() => {})
        return { retry: true }
      }
      if (res.status === 403) {
        const r = await refusal(res)
        // the account-wide block is not another account's fault: said, not retried
        if (riskBlocked(r)) return { failure: httpError(r, "网页读取") }
        // an ordinary 403 is a site refusing this read: another account may not
        return { retry: true }
      }
      if (!res.ok) return { failure: httpError(await refusal(res), "网页读取") }
      const raw = await res.text()
      let json
      try {
        json = JSON.parse(raw)
      } catch {
        return { failure: `网页读取失败：上游返回的不是 JSON（${cut(raw, 80)}）` }
      }
      const env = json?.data && typeof json.data === "object" ? json.data : json
      if (env?.code !== undefined && Number(env.code) !== 0 && !env.content) {
        return { failure: `网页读取失败：${env.msg ?? env.message ?? "错误码 " + env.code}` }
      }
      const content = typeof env?.content === "string" ? env.content.trim() : ""
      if (!content) return { failure: "网页读取失败：上游未返回正文" }
      const title = typeof env?.title === "string" ? env.title.trim() : ""
      return { title, content }
    }),
  )
  if (out.failure) return `执行失败：${cut(out.failure.replace(/^执行失败：/, ""))}`
  if (out.refused) return `执行失败：${cut(out.refused)}`
  return out.title ? `# ${out.title}\n\n${out.content}` : out.content
}

// searchWeb calls the web_search tool on Magpie's own web-search MCP server.
// It is deliberately a thin bridge: the search API, provider selection and
// result formatting stay owned by Magpie's host, while this tool gives agents
// one WorkBuddy namespaced entry point for quick, structured web results.
function searchWebTool(options = {}) {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const endpoint = options.webSearchUrl ?? process.env.WORKBUDDY_TOOLS_WEB_SEARCH_URL ?? DEFAULT_WEB_SEARCH_URL
  let nextId = 0
  return {
    description:
      "常规网页搜索：调用 Magpie 宿主 web_search，返回带标题、URL 和摘要的结果列表；速度快，适合技术资料、文档和科研信息初筛。需要多轮读页与综合答案时改用 workbuddy_search。",
    args: {
      type: "object",
      properties: {
        query: { type: "string", description: "要搜索的问题" },
        count: { type: "integer", minimum: 1, maximum: 20, description: "结果数量，1-20，默认 6" },
        allowed_domains: { type: "array", items: { type: "string" }, description: "只返回这些域名" },
        blocked_domains: { type: "array", items: { type: "string" }, description: "排除这些域名" },
        recency_days: { type: "integer", minimum: 1, description: "只返回最近 N 天的页面" },
        images: { type: "boolean", description: "搜索图片而不是网页" },
        search_context_size: { type: "string", enum: ["low", "medium", "high"], description: "每个页面返回的上下文量" },
      },
      required: ["query"],
    },
    async execute(args = {}, ctx = {}) {
      try {
        const query = typeof args.query === "string" ? args.query.trim() : ""
        if (!query) return "执行失败：query 不能为空"
        const input = { query }
        if (args.count !== undefined && args.count !== null) {
          if (!Number.isInteger(args.count) || args.count < 1 || args.count > 20) return "执行失败：count 须为 1-20 的整数"
          input.count = args.count
        }
        for (const key of ["allowed_domains", "blocked_domains"]) {
          if (args[key] !== undefined && args[key] !== null) {
            if (!Array.isArray(args[key]) || args[key].some((v) => typeof v !== "string" || !v.trim()))
              return `执行失败：${key} 须为非空字符串数组`
            input[key] = args[key].map((v) => v.trim())
          }
        }
        if (args.recency_days !== undefined && args.recency_days !== null) {
          if (!Number.isInteger(args.recency_days) || args.recency_days < 1) return "执行失败：recency_days 须为正整数"
          input.recency_days = args.recency_days
        }
        if (args.images !== undefined && args.images !== null) {
          if (typeof args.images !== "boolean") return "执行失败：images 须为布尔值"
          input.images = args.images
        }
        if (args.search_context_size !== undefined && args.search_context_size !== null) {
          if (!["low", "medium", "high"].includes(args.search_context_size))
            return "执行失败：search_context_size 须为 low、medium 或 high"
          input.search_context_size = args.search_context_size
        }
        const timeout = Math.min(
          MAX_WEB_SEARCH_SECONDS,
          positive(args.timeout_seconds, MAX_WEB_SEARCH_SECONDS),
        )
        const signal = AbortSignal.any([AbortSignal.timeout(timeout * 1000), ...(ctx?.abort ? [ctx.abort] : [])])
        ctx?.abort?.throwIfAborted?.()
        const id = ++nextId
        const res = await fetchImpl(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id,
            method: "tools/call",
            params: { name: "web_search", arguments: input },
          }),
          signal,
        })
        const raw = await res.text()
        if (!res.ok) return `执行失败：Magpie web_search 失败：HTTP ${res.status} ${cut(raw)}`
        let frame
        try {
          frame = JSON.parse(raw)
        } catch {
          return `执行失败：Magpie web_search 返回的不是 JSON：${cut(raw)}`
        }
        if (frame?.error) return `执行失败：Magpie web_search 失败：${cut(frame.error.message ?? JSON.stringify(frame.error))}`
        const result = frame?.result
        if (!result || result.isError) {
          const text = result?.content?.map((p) => p.text ?? "").join("\n")
          return `执行失败：Magpie web_search 失败：${cut(text || "未返回搜索结果")}`
        }
        return Array.isArray(result.content)
          ? result.content.filter((part) => part?.type === "text").map((part) => part.text ?? "").join("\n")
          : ""
      } catch (e) {
        return failed(e)
      }
    },
  }
}

// ---- the plugin ---------------------------------------------------------------

// dirFrom is magpie's config dir as the plugin input carries it: the spec's
// `config` (a path, or an object naming a directory), an OpenCode-style
// `directory`, or nothing (the selector resolves the default then).
function dirFrom(input, options = {}) {
  const config = input?.config
  const dir =
    options.dir ??
    (typeof config === "string" ? config : undefined) ??
    config?.directory ??
    config?.dir ??
    input?.directory ??
    input?.configDir
  return typeof dir === "string" && dir.trim() ? dir.trim() : undefined
}

// WorkBuddyToolsPlugin is the plugin magpie runs: a tool hook only — no
// provider, no auth, no config. `options` exists for the tests (a config dir
// and a fetch of their own); magpie calls it with the plugin input alone.
export const WorkBuddyToolsPlugin = async (input = {}, options = {}) => {
  const sel = createSelector({ dir: dirFrom(input, options), fetchImpl: options.fetch ?? globalThis.fetch })
  return {
    tool: {
      workbuddy_search: searchTool(sel),
      workbuddy_fetch: fetchTool(sel),
      workbuddy_search_web: searchWebTool({ fetchImpl: options.webSearchFetch ?? options.fetch, webSearchUrl: options.webSearchUrl }),
    },
  }
}

// _internal is where these are handed to a test: magpie's host calls every
// exported function of a plugin as one of its own factories, so the helpers
// must not be exports of the plugin.
export const _internal = {
  SITES,
  HOURLY,
  NO_ACCOUNT,
  DEFAULT_FETCH_PROMPT,
  DEFAULT_WEB_SEARCH_URL,
  anchorDate,
  createSelector,
  dirFrom,
  readStore,
  usable,
  belongs,
  siteOf,
  totalCredits,
  sseFrame,
  readSSE,
  domainsOf,
  redact,
  cut,
  abortSaid,
  baseOf,
  searchHeaders,
  fetchHeaders,
  searchWebTool,
  meterHeaders,
  refusal,
  riskBlocked,
  httpError,
}
