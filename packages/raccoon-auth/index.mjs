// magpie-raccoon-auth — the 小浣熊 (Raccoon) provider plugin for magpie.
//
// Signs in with a Raccoon (商汤小浣熊, xiaohuanxiong.com) account, forwards
// chat completions to its OpenAI-compatible gateway, lists its models, reads
// its points balance, and presses its daily point grant (the desktop login
// credits). Every request shape is ported from aimod-cc/agent2api (MIT),
// providers/raccoon, rewritten for magpie's plugin API.

import { createDecipheriv, createHash, randomUUID } from "node:crypto"
import os from "node:os"

// agent2apiAccounts reads the accounts agent2api (aimod-cc) keeps on this
// machine, to import a sign-in from it: nothing is written there. Returns
// null off the Bun host (no import to offer), [] when agent2api has no data,
// else the enabled rows that carry a usable access token.
//
// Rows are sealed as `enc1:<base64(nonce||ciphertext+tag)>` (AES-256-GCM) with
// a 32-byte key kept OUTSIDE the database in `account.key` (agent2api
// core/crypto.rs, SecretScope::Accounts). Two record shapes coexist: older rows
// carry accessToken/refreshToken at the top, newer ones nest the token under
// pluginSecret and the profile under pluginPublic.
function decryptAgent2apiRow(data, key) {
  const text = String(data ?? "")
  if (!text.startsWith("enc1:")) return JSON.parse(text)
  if (!key) throw new Error("agent2api account.key is missing")
  const blob = Buffer.from(text.slice(5), "base64")
  const decipher = createDecipheriv("aes-256-gcm", key, blob.subarray(0, 12))
  decipher.setAuthTag(blob.subarray(blob.length - 16))
  const plain = Buffer.concat([decipher.update(blob.subarray(12, blob.length - 16)), decipher.final()])
  return JSON.parse(plain.toString("utf8"))
}

// one decrypted record → the shape the import method consumes
function agent2apiCredential(record) {
  const secret = record?.pluginSecret && typeof record.pluginSecret === "object" ? record.pluginSecret : {}
  const pub = record?.pluginPublic && typeof record.pluginPublic === "object" ? record.pluginPublic : {}
  const access = stripBearer(secret.accessToken ?? record?.accessToken ?? "")
  if (!access) return null
  const name = String(pub.name ?? secret.name ?? record?.name ?? "").trim()
  const userId = String(pub.userId ?? secret.userId ?? record?.userId ?? record?.uid ?? "").trim()
  return {
    id: String(record?.id ?? userId),
    name,
    userId,
    accessToken: access,
    refreshToken: String(secret.refreshToken ?? record?.refreshToken ?? "").trim(),
    expiresAt: toInt(pub.expiresAt) ?? toInt(secret.expiresAt) ?? toInt(record?.expiresAt) ?? jwtEnd(access),
  }
}

async function agent2apiAccounts(providerId) {
  let Database
  try {
    ;({ Database } = await import("bun:sqlite"))
  } catch {
    return null // not on the Bun host: no import to offer
  }
  const path = await import("node:path")
  const fs = await import("node:fs")
  const dbPath = process.env.AGENT2API_DB || path.join(os.homedir(), ".agent2api", "agent2api.db")
  if (!fs.existsSync(dbPath)) return []
  const keyPath = process.env.AGENT2API_KEY || path.join(path.dirname(dbPath), "account.key")
  let key = null
  try {
    key = fs.readFileSync(keyPath)
  } catch {}
  let db
  try {
    db = new Database(dbPath, { readonly: true })
    const rows = db.query("SELECT data FROM accounts WHERE provider = ? AND enabled = 1").all(providerId)
    const out = []
    for (const row of rows) {
      try {
        const credential = agent2apiCredential(decryptAgent2apiRow(row.data, key))
        if (credential) out.push(credential)
      } catch {
        // one unreadable row must not hide the readable ones
      }
    }
    return out
  } catch {
    return []
  } finally {
    try {
      db?.close()
    } catch {}
  }
}

const ID = "raccoon"
const NAME = "小浣熊 Raccoon"

// how long before its end a token is renewed when its JWT carries no usable
// iat/exp span to size a rolling renewal from (agent2api's window)
const REFRESH_LEAD = 5 * 60_000

// The vendor hands back ONE JWT and that same string is both the access and
// the refresh token (identical bytes, same jti and exp — checked against live
// tokens 2026-11-14). A renewal therefore only works while the JWT is still
// valid: there is no long-lived refresh token to fall back on, and once exp
// passes POST /refresh answers 401 `authorization_verify_error` for good.
// Renewing in the last five minutes only (the old behaviour) let any account
// that sat idle for a few hours die silently — RaccoonNatalie's 30-day token
// lapsed at 21:24 after its last request at 15:57, and the account stayed
// signed out until a manual web sign-in. Long-lived tokens are now rolled
// early instead: once a sixth of the life is spent (5 of 30 days) the next
// use renews it and the window slides forward, so daily use never meets the
// expiry cliff.
const LONG_TOKEN_LIFE_MS = 7 * 86_400_000
const ROLL_AFTER_FRACTION = 1 / 6

// the three sites, each overridable through the same env vars agent2api reads
const env = (name, fallback) => {
  const v = process.env[name]?.trim()
  return v ? v.replace(/\/+$/, "") : fallback
}
const llmBase = () => env("RACCOON_LLM_BASE_URL", "https://xiaohuanxiong.com/api/web/llm/v2")
const mainOrigin = () => env("RACCOON_MAIN_SITE_URL", "https://xiaohuanxiong.com")
const authBase = () => env("RACCOON_AUTH_API_BASE", `${mainOrigin()}/api/web/auth/v1`)

// ── device binding ─────────────────────────────────────────────────────────
// A web session starts out `session_without_bound_device` (trusted=false,
// needs_bind=true). The browser binds it to the machine right after sign-in;
// until it is bound, model calls from it are the "abnormal call" shape. The
// bind is a ONE-SHOT contract: upstream assigns its own device record on the
// first call, and calling it again with a derived id answers
// `device_session_mismatch`, after which bind and heartbeat both stay 400 for
// good — a permanent account lock (Coding2API activity.session_needs_bind).
// Hence `deviceBound` is persisted and never re-attempted.
const EP_USER_INFO = "/api/web/auth/v1/user_info"
const EP_BIND_DEVICE = "/api/web/auth/v1/devices_current_bind"
// how long a non-bound account waits before the session state is read again
const DEVICE_RECHECK_MS = 30 * 60e3
// a failed bind waits this long before the next attempt. The guard only
// exists to stop a tight loop: each attempt re-reads the session state first
// and never binds one upstream already reports as bound.
const DEVICE_RETRY_MS = 30 * 60e3

// `trusted_device` out of a user_info reply; null when it carries none
function trustedDeviceOf(payload) {
  const d = payload?.data ?? payload
  const td = d?.trusted_device
  return td && typeof td === "object" ? td : null
}

// the bind body — every field and enum is an upstream contract (Coding2API
// bind_device_body, reverse-engineered from the vendor's own param errors):
// client_device_id_source wants the SOURCE enum "web", not a device id, and
// push_permission only accepts "denied".
function bindBody(deviceId) {
  return {
    application: "web",
    client_device_id: deviceId,
    client_device_id_source: "web",
    client_platform: "web",
    client_version: clientVersion(),
    device_name: "MacBook Pro",
    os: "macOS",
    os_version: "15.5",
    push_permission: "denied",
  }
}

// ── the client identity the gateway fingerprints ───────────────────────────
// The token this plugin holds is minted by the DESKTOP sign-in (the authorize
// page is opened with login_source=desktop and appname=办公小浣熊客户端) and is
// IAM-issued (`iss` ends in /iam). Requests therefore have to present the
// desktop client, not a browser: the web identity tried before (a Chrome
// version, x-client-device-id, Origin/Referer) is self-contradictory on a
// desktop-minted session, and 200109 "非官方客户端" kept firing.
//
// Every value below is ported from agent2api's provider crate
// (ProvidersPlugin/Agent2Providers, providers/raccoon/client_identity.rs and
// conversation.rs), which reverse-engineered them from the official
// 办公小浣熊客户端 v1.1.5. Two headers matter most:
//   * X-Client-Channel: official — declares the caller an official client
//   * X-RACCOON-Session-ID / X-RACCOON-Turn-ID — the per-conversation ids the
//     official desktop client sends on every completion; without them the call
//     looks like a bare API script no matter what else is set.
const SDK_VERSION = "2.8.0"
const PYTHON_VERSION = "3.12.13"
const DESKTOP_CLIENT_NAME = "@raccoon/office-desktop"
// the official client bumps this; agent2api exposes it as an override for the
// same reason — a mismatch should not need a rebuild
const DESKTOP_CLIENT_VERSION = env("RACCOON_DESKTOP_VERSION", "v1.1.5")
const OFFICIAL_UA = `AsyncOpenAI/Python ${SDK_VERSION}`

// the web identity is still what the (one-shot) device bind speaks
const WEB_CLIENT = { platform: "web", version: "156.0.0.0", language: "zh" }
const clientVersion = () => env("RACCOON_CLIENT_VERSION", WEB_CLIENT.version)

const osName = () =>
  process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos" : "linux"
const archName = () =>
  ({ x64: "x64", ia32: "x86", arm64: "arm64", arm: "arm" })[process.arch] ?? "unknown"
// Python's platform.machine() returns AMD64 on Windows x64, and the SDK
// reports Windows as "other:amd64"
const stainlessOs = () =>
  ({ win32: "Windows", darwin: "MacOS", linux: "Linux" })[process.platform] ?? "Unknown"
const stainlessArch = () =>
  process.platform === "win32" && process.arch === "x64" ? "other:amd64" : archName()
const osVersion = () => os.release()

// the conversation ids: a UUID per conversation (stable while it is active)
// and a fresh UUID per turn, exactly how the desktop client numbers them
const SESSION_TTL_MS = 2 * 3600e3
const SESSION_CAP = 256
const sessions = new Map()
function conversationIds(uid, body) {
  let firstUser = ""
  try {
    const messages = Array.isArray(body?.messages) ? body.messages : []
    const first = messages.find((m) => m && m.role === "user")
    if (first) firstUser = JSON.stringify(first)
  } catch {}
  const key = `${uid}|${firstUser}`
  const now = Date.now()
  let entry = sessions.get(key)
  if (!entry || now - entry.at > SESSION_TTL_MS) {
    if (sessions.size >= SESSION_CAP) sessions.delete(sessions.keys().next().value)
    entry = { id: randomUUID(), at: now }
  } else entry.at = now
  sessions.set(key, entry)
  return { session: entry.id, turn: randomUUID() }
}

// the desktop client's headers. Chat, the points endpoints and the catalog all
// go through this, so the fingerprint is one consistent identity.
function clientHeaders(token, accept = "application/json") {
  return {
    Authorization: `Bearer ${stripBearer(token)}`,
    Accept: accept,
    "User-Agent": OFFICIAL_UA,
    "X-Stainless-Lang": "python",
    "X-Stainless-Package-Version": SDK_VERSION,
    "X-Stainless-OS": stainlessOs(),
    "X-Stainless-Arch": stainlessArch(),
    "X-Stainless-Runtime": "CPython",
    "X-Stainless-Runtime-Version": PYTHON_VERSION,
    "X-Stainless-Async": "async:asyncio",
    "X-Stainless-Retry-Count": "0",
    "X-Stainless-Read-Timeout": "600.0",
    "X-Client-Name": DESKTOP_CLIENT_NAME,
    "X-Client-Platform": `desktop-${osName()}-${archName()}`,
    "X-Client-Version": DESKTOP_CLIENT_VERSION,
    "X-Client-Channel": "official",
    "X-Client-OS-Version": osVersion(),
  }
}

// the account endpoints (user_info / bind) use the lighter office identity
function accountHeaders(token, accept = "application/json") {
  return {
    Authorization: `Bearer ${stripBearer(token)}`,
    Accept: accept,
    "User-Agent": OFFICIAL_UA,
    "X-Client-Name": "raccoon-work",
    "X-Client-Platform": `desktop-${osName()}`,
    "X-Client-Version": DESKTOP_CLIENT_VERSION,
  }
}

// ── account-level risk control (200108 / 200109) ───────────────────────────
// Both answer HTTP 429 with `"type":"rate_limit_error"`, but they are NOT
// rate limits: the whole account is flagged, and lowering concurrency, backing
// off, switching models or changing IPs all fail — every retry counts as one
// more "abnormal call" and extends the ban (Coding2API measured a 200109
// account that re-hit twice after a 30-minute model-level cooldown expired).
// So a hit parks the account: no upstream traffic until the window passes.
const RISK_CONTROL_CODES = new Set([200108, 200109])
// the vendor's two phrasings; matching loosely on "异常调用" would turn any
// ordinary 400 into an account-wide ban
const RISK_CONTROL_PHRASES = ["存在异常调用", "检测到异常调用", "非官方客户端"]
// 200109 says "几小时" with no Retry-After, so the floor is 4h; 200108's bans
// were all inside 24h (n=36, median 388min), so 12h
const RISK_CONTROL_COOLDOWN_MS = { 200108: 12 * 3600e3, 200109: 4 * 3600e3 }
// Park state is keyed by ACCOUNT, never shared across the process: a ban on
// Aiden used to silence Andrew and Natalie too, because one module-level
// "restricted" flag answered every account. The key must also be stable across
// processes (a later process adopts the park from the account record), so the
// account's own id wins, then its user id, then the token's `sub`, and only as
// a last resort the access token's hash.
const parkStates = new Map() // accountKey → { until, code }
const slowStates = new Map() // accountKey → slowUntil (ms)

function accountKey(auth, token = "") {
  const a = auth && typeof auth === "object" ? auth : null
  const accountId = String(a?.accountId ?? "").trim()
  if (accountId) return `account:${accountId}`
  const userId = String(a?.userId ?? "").trim()
  if (userId) return `user:${userId}`
  const sub = jwtSub(a?.access ?? token)
  if (sub) return `sub:${sub}`
  // no identity claim at all: the opaque token still names one account
  return `token:${createHash("sha256").update(stripBearer(a?.access ?? token)).digest("hex").slice(0, 16)}`
}

// a body's business code, as the vendor writes it ({"code":200109} or
// {"error":{"code":"200109"}}); -1 when it carries none
function businessCode(text) {
  const m = /"code"\s*:\s*"?(-?\d+)"?/.exec(String(text ?? ""))
  return m ? Number(m[1]) : -1
}

// the risk-control code a reply carries, 0 when it carries none. The phrase
// fallback only applies on the statuses the vendor actually uses for it, so a
// 5xx page mentioning "非官方客户端" cannot ban a healthy account. `phrases`
// is off for 2xx bodies whose content is caller data (a completion or a bill
// list can legitimately contain those words).
function riskControl(text, status, phrases = true) {
  const code = businessCode(text)
  if (RISK_CONTROL_CODES.has(code)) return code
  if (!phrases) return 0
  if (status != null && status !== 200 && status !== 403 && status !== 429) return 0
  return RISK_CONTROL_PHRASES.some((p) => String(text ?? "").includes(p)) ? 200109 : 0
}

// The park is persisted on the account too (restrictedUntil / restrictedCode):
// magpie runs the CLI as a fresh process per command, so an in-memory flag
// would be forgotten between invocations and every command would probe the
// banned account again — exactly the retry storm that escalates a 429.
let parkPersister = null
// the slow-start window is written back the same way (see adoptPark)
let slowPersister = null

// parkAccount(code, auth) parks ONE account and, when an auth snapshot is at
// hand, writes the window back so the next process honours it too
function parkAccount(code, auth, token = "") {
  const until = Date.now() + (RISK_CONTROL_COOLDOWN_MS[code] ?? RISK_CONTROL_COOLDOWN_MS[200109])
  const key = accountKey(auth, token)
  parkStates.set(key, { until, code })
  // a new ban supersedes whatever slow-start window was open: its own window
  // opens a fresh one when it expires
  slowStates.delete(key)
  if (parkPersister && auth?.type === "oauth") parkPersister(auth, until, code).catch(() => {})
}

// A ban that just expired is not a clean slate: the vendor watched a freshly
// unbanned account and a burst right after the window is what re-flags it. The
// record still carrying `restrictedUntil` is the marker that the cooldown just
// ended, so adoptPark swaps it for a `slowUntil` window, during which every
// throttle threshold is divided by four.
const SLOW_START_FACTOR = 4
const DEFAULT_SLOW_START_MS = 4 * 3600e3
// a park older than this is history, not a fresh unban: it must not arm the
// slow-start window (see adoptPark)
const SLOW_START_ARM_MS = 24 * 3600e3

const positiveEnv = (name, fallback) => {
  const n = toInt(process.env[name])
  return n != null && n > 0 ? n : fallback
}

function slowStartMs() {
  return positiveEnv("RACCOON_SLOW_START_MS", DEFAULT_SLOW_START_MS)
}

function enterSlowStart(a, key, now) {
  const until = now + slowStartMs()
  slowStates.set(key, until)
  if (!slowPersister || a?.type !== "oauth") return
  const next = { ...a, slowUntil: until }
  delete next.restrictedUntil
  delete next.restrictedCode
  slowPersister(next).catch(() => {})
}

// adopt a park the account already carries (set by an earlier process)
function adoptPark(a) {
  if (!a || typeof a !== "object") return false
  const key = accountKey(a)
  const now = Date.now()
  // a park set earlier in this process needs no record to be adopted; once it
  // expires the slow-start window opens here too (the record path below does
  // the same for a park an earlier process left behind)
  const state = parkStates.get(key)
  if (state) {
    if (state.until > now) return true
    parkStates.delete(key)
    if (!(slowStates.get(key) > now)) enterSlowStart(a, key, now)
    return false
  }
  const until = typeof a.restrictedUntil === "number" ? a.restrictedUntil : 0
  if (until > now) {
    parkStates.set(key, { until, code: toInt(a.restrictedCode) ?? 200109 })
    return true
  }
  if (until > 0) {
    // the ban is over but the record still says so: open the slow-start window
    // once (a second adopt in the same process must not rewrite it). Only a
    // ban that ended RECENTLY arms it — records carry the field long after the
    // fact (RaccoonNatalie still held a 2026-12-02 value on 2026-12-07), and a
    // stale one must not throttle a healthy account for four hours.
    const freshly = now - until <= SLOW_START_ARM_MS
    if (freshly && !(slowStates.get(key) > now)) enterSlowStart(a, key, now)
    return false
  }
  const slowUntil = toInt(a.slowUntil) ?? 0
  if (slowUntil > now) slowStates.set(key, slowUntil)
  return false
}

// the active park of one account; works both from the in-process map and
// straight off a record a later process has not adopted yet
function parkedWindow(auth, token = "") {
  const now = Date.now()
  const key = accountKey(auth, token)
  const state = parkStates.get(key)
  if (state && state.until > now) return state
  const persisted = typeof auth?.restrictedUntil === "number" ? auth.restrictedUntil : 0
  if (persisted > now) return { until: persisted, code: toInt(auth.restrictedCode) ?? 200109 }
  return null
}

function riskMessage(auth = null, token = "") {
  const win = parkedWindow(auth, token)
  const until = win?.until ?? Date.now() + RISK_CONTROL_COOLDOWN_MS[200109]
  const code = win?.code ?? 200109
  const left = Math.max(1, Math.ceil((until - Date.now()) / 60e3))
  const span = left >= 60 ? `${Math.ceil(left / 60)} 小时` : `${left} 分钟`
  return (
    `小浣熊账号被上游风控限制（${code}：检测到异常调用或非官方客户端访问），` +
    `预计 ${span} 后自动解除。期间不重试——重试会被记成新的异常调用并延长封禁。`
  )
}

// ── local throttle (per-account rate + prompt-token budgets) ────────────────
// Measured 2026-12-07: RaccoonAiden hit 200109 after 208 requests in 33 min
// (196 in a 30-min window, 68 in 5 min). Historical safe values are ≤48 per
// 5 min and ≤146 per 30 min; token volume was NOT a factor (1.85M prompt
// tokens in one minute and 364 requests in a day both stayed safe). The gates
// below sit under those numbers and are checked BEFORE anything leaves the
// process: a local 429 is cheaper than one more abnormal call. They apply to
// model calls only — points, catalog and sign-in endpoints are read-only and
// must keep working while chat is throttled.
const DEFAULT_MAX_PER_5MIN = 40
const DEFAULT_MAX_PER_30MIN = 120
// prompt tokens are estimated from the body (ceil(chars/3)), never from usage:
// waiting for an exact number would mean sending the request first.
// Raised 2026-12-18: the 1-minute budget was the gate that actually rejected
// traffic (283 of 323 local 429s since 12-08) while the pulse that actually
// preceded 200109 was request density, not token volume (1.85M/min on 12-03
// stayed safe). Daily was also nearly hit at 20M (per account 15-18M on 12-17).
// Raised again 2026-12-19 (40M → 120M): all four accounts filled 40M by 10:05
// with zero upstream 429/200109, while 12-18 ran 42-51M per account safely.
const DEFAULT_TPM_1MIN = 3_000_000
const DEFAULT_TPM_5MIN = 8_000_000
const DEFAULT_TPM_DAILY = 120_000_000

const RATE_WINDOW_5MIN_MS = 5 * 60e3
const RATE_WINDOW_30MIN_MS = 30 * 60e3
const TPM_WINDOW_1MIN_MS = 60e3
const TPM_WINDOW_5MIN_MS = 5 * 60e3
const TPM_WINDOW_DAILY_MS = 24 * 3600e3

const chatCalls = new Map() // accountKey → ascending admission timestamps
const chatTokens = new Map() // accountKey → ascending { at, tokens }

// the effective thresholds of one account; a slow-start window divides every
// one of them by four (RaccoonAiden's post-ban fragility)
function throttleLimits(key, now = Date.now()) {
  const slow = (slowStates.get(key) ?? 0) > now
  const quarter = (n) => (slow ? Math.max(1, Math.floor(n / SLOW_START_FACTOR)) : n)
  return {
    per5: quarter(positiveEnv("RACCOON_MAX_PER_5MIN", DEFAULT_MAX_PER_5MIN)),
    per30: quarter(positiveEnv("RACCOON_MAX_PER_30MIN", DEFAULT_MAX_PER_30MIN)),
    tpm1: quarter(positiveEnv("RACCOON_TPM_1MIN", DEFAULT_TPM_1MIN)),
    tpm5: quarter(positiveEnv("RACCOON_TPM_5MIN", DEFAULT_TPM_5MIN)),
    tpmDaily: quarter(positiveEnv("RACCOON_TPM_DAILY", DEFAULT_TPM_DAILY)),
  }
}

const estimateTokens = (raw) => Math.ceil(String(raw ?? "").length / 3)

// drop entries that already left the window; timestamps are pushed in order,
// so only the head can be stale
function pruneBefore(list, cutoff, at = (x) => x) {
  while (list.length && at(list[0]) <= cutoff) list.shift()
  return list
}

function rateDenied(label, shown, limit, oldest, span, now) {
  const wait = Math.max(1, Math.ceil((span - (now - oldest)) / 1000))
  return {
    ok: false,
    message: `小浣熊本地节流：${label}内已调用 ${shown} 次（上限 ${limit}），请约 ${wait} 秒后重试`,
  }
}

// how long until enough of the window's prompts expire for this one to fit;
// dropping only the oldest row is not enough when the request is large. A
// request larger than the whole limit can only run on an empty window (see
// admitChat), so it waits for the newest row to age out — the old code
// answered "1 second" for that case and the retry was rejected forever.
function waitForBudget(rows, span, used, estimate, limit, now) {
  const inWindow = rows.filter((row) => now - row.at < span)
  if (estimate > limit) {
    const newest = inWindow.length ? inWindow[inWindow.length - 1].at : now
    return Math.max(1, Math.ceil((span - (now - newest)) / 1000))
  }
  let freed = 0
  for (const row of inWindow) {
    freed += row.tokens
    if (used - freed + estimate <= limit) return Math.max(1, Math.ceil((span - (now - row.at)) / 1000))
  }
  return 1
}

// admitChat checks one model call against both budgets of its own account.
// "Rejected" means nothing was sent AND nothing was recorded: a retry after a
// local 429 must not spend the budget the 429 was protecting.
function admitChat(auth, raw, token = "", now = Date.now()) {
  const key = accountKey(auth, token)
  const limits = throttleLimits(key, now)

  const calls = pruneBefore(chatCalls.get(key) ?? [], now - RATE_WINDOW_30MIN_MS)
  chatCalls.set(key, calls)
  const in5 = calls.filter((t) => now - t < RATE_WINDOW_5MIN_MS)
  if (in5.length >= limits.per5) return rateDenied("5 分钟", in5.length + 1, limits.per5, in5[0], RATE_WINDOW_5MIN_MS, now)
  if (calls.length >= limits.per30) return rateDenied("30 分钟", calls.length + 1, limits.per30, calls[0], RATE_WINDOW_30MIN_MS, now)

  const estimate = estimateTokens(raw)
  const tokens = pruneBefore(chatTokens.get(key) ?? [], now - TPM_WINDOW_DAILY_MS, (row) => row.at)
  chatTokens.set(key, tokens)
  const sum = (span) => tokens.reduce((n, row) => (now - row.at < span ? n + row.tokens : n), 0)
  const budgets = [
    { label: "1 分钟", span: TPM_WINDOW_1MIN_MS, used: sum(TPM_WINDOW_1MIN_MS), limit: limits.tpm1 },
    { label: "5 分钟", span: TPM_WINDOW_5MIN_MS, used: sum(TPM_WINDOW_5MIN_MS), limit: limits.tpm5 },
    { label: "24 小时", span: TPM_WINDOW_DAILY_MS, used: sum(TPM_WINDOW_DAILY_MS), limit: limits.tpmDaily },
  ]
  for (const b of budgets) {
    if (b.used + estimate <= b.limit) continue
    // A single prompt larger than the whole window is admitted when the window
    // is otherwise empty: otherwise it could never fit and every retry was
    // rejected forever (93 such calls since 2026-12-08). It then consumes the
    // window alone, so the next request waits for it to age out.
    if (b.used === 0) continue
    const wait = waitForBudget(tokens, b.span, b.used, estimate, b.limit, now)
    return {
      ok: false,
      message:
        `小浣熊本地节流：${b.label} token 预算不足（已用 ${b.used}，本次约 ${estimate}，上限 ${b.limit}），` +
        `请约 ${wait} 秒后重试`,
    }
  }

  // admitted: only now does the request count towards either window
  calls.push(now)
  tokens.push({ at: now, tokens: estimate })
  return { ok: true, estimate }
}

// test hooks: simulate elapsed time and read back what was recorded
function ageChatWindows(ms) {
  for (const list of chatCalls.values()) for (let i = 0; i < list.length; i++) list[i] -= ms
  for (const rows of chatTokens.values()) for (const row of rows) row.at -= ms
}

const throttleSnapshot = (auth, token = "") => {
  const key = accountKey(auth, token)
  return {
    calls: [...(chatCalls.get(key) ?? [])],
    tokens: (chatTokens.get(key) ?? []).map((row) => ({ ...row })),
  }
}

// ── concurrency gate ───────────────────────────────────────────────────────
// The vendor answers the sixth simultaneous model call with
// `429 user_model_rate_limited` (an account×model window that takes a median
// 25min to clear). Bursts of those are what a long 429 history looks like, and
// the escalation path to the account-level 200108/200109. Two in flight by
// default, overridable with RACCOON_MAX_CONCURRENCY.
const DEFAULT_MAX_CONCURRENCY = 2
const maxConcurrency = () => {
  const n = toInt(process.env.RACCOON_MAX_CONCURRENCY)
  return n != null && n > 0 ? n : DEFAULT_MAX_CONCURRENCY
}

// a permit is held until the reply has been read to the end (a stream is in
// flight for as long as it keeps sending), not just until the headers arrive
function makeGate() {
  let active = 0
  const queue = []
  const drain = () => {
    while (active < maxConcurrency() && queue.length) {
      active++
      queue.shift()()
    }
  }
  return {
    async acquire() {
      if (active >= maxConcurrency()) await new Promise((resolve) => queue.push(resolve))
      else active++
      let released = false
      // a caller that never reads (or cancels) the body must not hold the
      // gate forever: the permit is force-freed after a generous ceiling
      const guard = setTimeout(() => release(), PERMIT_CEILING_MS)
      guard.unref?.()
      const release = () => {
        if (released) return
        released = true
        clearTimeout(guard)
        active--
        drain()
      }
      return release
    },
    reset() {
      active = 0
      queue.length = 0
    },
  }
}
const chatGate = makeGate()
// ceiling on how long one in-flight call may hold its permit
const PERMIT_CEILING_MS = 10 * 60e3

// ── small helpers ──────────────────────────────────────────────────────────

const stripBearer = (token) => String(token ?? "").replace(/^Bearer\s+/i, "").trim()

function jwtPayload(token) {
  try {
    return JSON.parse(Buffer.from(String(token).split(".")[1], "base64url").toString("utf8"))
  } catch {
    return null
  }
}

// IAM-issued tokens cannot be renewed. Measured 2026-12-02: POST
// /api/web/auth/v1/refresh with an IAM token answers HTTP 200 / code 0 but
// hands back THE SAME JWT — same jti, same exp — so it extends nothing. (The
// earlier 429s on this endpoint were the account-wide risk control, not a
// renewal failure.) agent2api reaches the same conclusion the hard way:
// credentials.renewable() requires !iam(accessToken). An IAM token therefore
// lives out its 30 days; after that only a fresh sign-in helps — phone+password
// via POST /api/iam/v1/auth/login/password/phone, the web authorize page, or the
// official desktop client's own ~/.box-agent/config/auth.json.
function isIamToken(token) {
  const payload = jwtPayload(token)
  return typeof payload?.iss === "string" && payload.iss.endsWith("/iam")
}

// a JWT's end, as magpie keeps it (ms); 0 when it carries no exp
function jwtEnd(token) {
  const payload = jwtPayload(token)
  return typeof payload?.exp === "number" ? payload.exp * 1000 : 0
}

// the account uid the device id derives from (the vendor puts it in `sub`)
function jwtSub(token) {
  const payload = jwtPayload(token)
  return String(payload?.sub ?? payload?.uid ?? "").trim()
}

const toInt = (v) => {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : NaN
  return Number.isFinite(n) ? Math.floor(n) : null
}

// a JWT's lifetime in ms (exp − iat); 0 when either claim is missing
function jwtLife(token) {
  const payload = jwtPayload(token)
  const exp = typeof payload?.exp === "number" ? payload.exp : 0
  const iat = typeof payload?.iat === "number" ? payload.iat : 0
  return exp > iat ? (exp - iat) * 1000 : 0
}

// how much of a token's life may still be left before the next use renews it:
// a long-lived JWT is rolled once its first sixth is spent (5 of 30 days,
// see LONG_TOKEN_LIFE_MS), anything shorter keeps the near-expiry lead
function renewWindow(token) {
  const life = jwtLife(token)
  return life >= LONG_TOKEN_LIFE_MS ? Math.floor(life * (1 - ROLL_AFTER_FRACTION)) : REFRESH_LEAD
}

// the vendor's day runs on Beijing time (agent2api core::beijing)
const beijingToday = () => new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10)
const beijingMidnight = () => Math.floor((Date.now() + 8 * 3600e3) / 86400e3) * 86400e3 + 86400e3 - 8 * 3600e3

// the day's credits as setting_info states them (daily_point_claim, the field
// client 1.3.0 reads to open its claim popup): "claimable" (they wait to be
// claimed by hand), "claimed", or "" when the account's credits are not
// claimed by hand or the answer names neither (the bills then decide, as
// before 2026-12-09)
const dailyClaimOf = (info) => {
  const c = info?.daily_point_claim
  if (!c || typeof c !== "object" || c.enabled !== true) return ""
  return c.status === "claimable" || c.status === "claimed" ? c.status : ""
}

// A device id derived from the account uid, stable for the life of the
// account: a random one reads upstream as "same account, a new device every
// time", which is itself a risk signal (Coding2API credential.derive_device_id).
// The shape copies the vendor's own (dev<hex>-<uuid>) and stays ≤ 64 chars —
// devices_current_bind answers 500 on anything longer, and the failed bind
// leaves the session stuck unbound forever.
function deriveDeviceId(uid) {
  const seed = `raccoon-device:${uid || "anonymous"}`
  const hex = createHash("sha256").update(seed).digest("hex") // 64 hex chars
  const head = hex.slice(0, 16)
  const tail = hex.slice(16, 48) // 32 chars → 8-4-4-4-12
  return (
    `dev${head}-${tail.slice(0, 8)}-${tail.slice(8, 12)}-${tail.slice(12, 16)}-` +
    `${tail.slice(16, 20)}-${tail.slice(20, 32)}`
  )
}

// the device id to declare for a token: derived from its uid, so every call
// from this account names the same device without anything being persisted.
// Used to seed a new account's deviceId; once set it is kept as-is, because a
// renewal hands back a different token and deriving from THAT would change the
// device out from under the binding.
const deviceIdOf = (token) => deriveDeviceId(jwtSub(token))

class SignedOut extends Error {}
const expired = (message) => Object.assign(new Error(message), { signIn: "expired" })
// a parked account is not a broken sign-in: the answer is 429 (retry later),
// not 401 (sign in again)
const parked = (message) => Object.assign(new Error(message), { parked: true })
const errorResponse = (status, message) =>
  new Response(JSON.stringify({ error: { message } }), { status, headers: { "content-type": "application/json" } })

async function bodyText(input, init) {
  const b = init.body ?? (input instanceof Request ? await input.clone().text() : undefined)
  return typeof b === "string" ? b : new TextDecoder().decode(b)
}

// one GET on the points domain, unwrapping {code, message, data} the way
// agent2api's request_json does (code != 0 is a failure; data null falls back
// to the payload itself). Every call carries the web client's device headers:
// the points endpoints are fingerprinted by the same device as the model call.
async function getJSON(url, token, timeoutMs, extraHeaders, deviceId = "", auth = null) {
  if (parkedWindow(auth, token)) throw new Error(riskMessage(auth, token))
  const res = await fetch(url, {
    headers: { ...clientHeaders(token, "application/json"), ...extraHeaders },
    signal: AbortSignal.timeout(timeoutMs),
  })
  const text = await res.text().catch(() => "")
  if (res.status === 401) throw expired("小浣熊登录态已过期，请重新登录")
  // 200108/200109 arrive as 429 + rate_limit_error but ban the account, so
  // they are checked before the generic !ok branch (a plain 429 stays a 429)
  const code = riskControl(text, res.status, !res.ok)
  if (code) {
    parkAccount(code, auth, token)
    throw new Error(riskMessage(auth, token))
  }
  if (!res.ok) throw new Error(`小浣熊接口返回 HTTP ${res.status}`)
  let payload = null
  try {
    payload = JSON.parse(text)
  } catch {}
  if (!payload || typeof payload !== "object") throw new Error("小浣熊接口返回了无法解析的内容")
  if (typeof payload.code === "number" && payload.code !== 0)
    throw new Error(String(payload.message || `小浣熊接口返回异常 code=${payload.code}`))
  return payload.data ?? payload
}

// one renewal of the token pair: POST {authBase}/refresh with the refresh
// token. The reply's data.access_token (any Bearer prefix stripped) is the
// new access token, and an empty data.refresh_token keeps the old one
// (agent2api call_refresh_api). A 429 starts a cooldown: the rate-limited
// refresh endpoint is left alone until it passes (agent2api cools the
// account; here a single shared flag is enough since renewals serialize).
let refreshCooldownUntil = 0
const REFRESH_COOLDOWN_MS = 10 * 60e3
async function renewToken(refreshToken) {
  if (!refreshToken) throw expired("小浣熊登录态已过期且没有 refreshToken，请重新登录")
  if (Date.now() < refreshCooldownUntil)
    throw Object.assign(
      new Error(`小浣熊刷新被限流，冷却中（${Math.ceil((refreshCooldownUntil - Date.now()) / 60e3)} 分钟后重试）`),
      { rateLimited: true },
    )
  const res = await fetch(`${authBase()}/refresh`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ refresh_token: refreshToken }),
    signal: AbortSignal.timeout(30_000),
  })
  if (res.status === 429) {
    refreshCooldownUntil = Date.now() + REFRESH_COOLDOWN_MS
    throw Object.assign(new Error("小浣熊刷新被限流（HTTP 429），10 分钟内不再尝试刷新"), { rateLimited: true })
  }
  const payload = await res.json().catch(() => null)
  if (res.status === 401) throw expired("小浣熊登录态已过期，请重新登录")
  if (!res.ok) throw new Error(`小浣熊刷新失败（HTTP ${res.status}）: ${payload?.message || "无错误说明"}`)
  const data = payload?.data
  const access = stripBearer(data?.access_token)
  if (!access) throw new Error(`小浣熊 token 刷新失败 code=${payload?.code ?? "null"} msg=${payload?.message ?? ""}`)
  return {
    access,
    refresh: String(data?.refresh_token ?? "").trim() || refreshToken,
    expires: jwtEnd(access) || Date.now() + 3600e3,
  }
}

// ── the web sign-in (the official /code/authorize page) ───────────────────
// The vendor's desktop login: open the authorize page, the user signs in, and
// the page builds `office-raccoon://auth/callback?code=…&state=…` in memory and
// hands it to the OS via location.assign — with the official client installed
// that deep-link opens the client; without it the navigation silently fails and
// NOTHING is left in the address bar (verified against the live page's JS,
// 2026-10: the SPA never navigates to a visible callback URL). So the plugin
// cannot expect the pasted callback to come from the address bar; the workable
// route is reading the one-time code from the page's own network response
// (POST /api/web/auth/v1/authorization_code → {authorization_code, expires_in})
// in DevTools. The plugin never sees the callback itself — the user pastes the
// reconstructed office-raccoon:// URL (or the bare code) back — so the state
// round-trip is the only proof this code came from a sign-in this plugin
// started; it is compared verbatim before any exchange
// (agent2api oauth.rs / parse_callback_code). agent2api's desktop app gets the
// callback for free by intercepting navigation in its embedded webview
// (src-tauri/src/login.rs on_navigation/on_new_window); a magpie plugin has no
// browser shell, so there is nothing to intercept — hence the manual paste.

const AUTHORIZE_PATH = "/code/authorize"
const LOGIN_SOURCE = "desktop"
const APP_NAME = "办公小浣熊客户端"
const CODE_EXPIRED = 200035 // the authorization code has been spent

const newLoginState = () => crypto.randomUUID().replace(/-/g, "")

// parse the pasted callback URL (or a bare code) into its authorization code,
// checking scheme/host/path and the state verbatim
function parseCallback(raw, expectedState) {
  const text = String(raw ?? "").trim()
  if (!text) return { error: "请粘贴 office-raccoon:// 回调地址（或裸授权码，见登录指引第②步）" }
  // a bare code is accepted when the user copied just the code parameter
  if (!text.includes("://")) return { code: text }
  let url
  try {
    url = new URL(text)
  } catch {
    return { error: "回调地址无法解析，请按登录指引拼出 office-raccoon://auth/callback?code=…&state=… 再粘贴" }
  }
  const ok =
    url.protocol === "office-raccoon:" &&
    url.hostname.toLowerCase() === "auth" &&
    url.pathname.replace(/\/+$/, "") === "/callback"
  if (!ok) return { error: "这不是小浣熊的登录回调地址（应为 office-raccoon://auth/callback?code=…&state=…）" }
  const code = (url.searchParams.get("code") ?? "").trim()
  const state = (url.searchParams.get("state") ?? "").trim()
  if (!code) return { error: "回调地址里没有授权码：code= 后面应填 DevTools 里 authorization_code 响应的值" }
  if (!state) return { error: "回调地址里没有 state，无法确认这次登录由本机发起，请重新发起网页登录" }
  if (state !== expectedState) return { error: "回调 state 校验失败，请重新发起网页登录" }
  return { code }
}

// trade the one-time code for a token pair
// (POST {authBase}/login_with_authorization_code; agent2api exchange_code —
// a spent/expired code answers code 200035 and must restart the sign-in)
async function exchangeWebCode(code) {
  const res = await fetch(`${authBase()}/login_with_authorization_code`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ authorization_code: code }),
    signal: AbortSignal.timeout(30_000),
  })
  const payload = await res.json().catch(() => null)
  const data = payload && typeof payload.data === "object" && payload.data !== null ? payload.data : {}
  const access = stripBearer(data.access_token)
  const refresh = stripBearer(data.refresh_token)
  if (payload?.code === CODE_EXPIRED)
    throw new Error("授权码已失效（可能已被使用或放置太久），请重新发起网页登录")
  if (!res.ok || !access || !refresh)
    throw new Error(`网页登录换取凭证失败（HTTP ${res.status}）: ${payload?.message || payload?.msg || "无错误说明"}`)
  const extra = {}
  for (const key of ["office_identity", "office_org_name", "office_org_role"]) {
    const v = String(data[key] ?? "").trim()
    if (v) extra[key] = v
  }
  return { access, refresh, expires: jwtEnd(access) || Date.now() + 3600e3, ...extra, profile: await fetchProfile(access) }
}

// the token pair alone does not name the account (a web sign-in used to land
// in plugin-auth.json with no accountId/userId/name, so risk-control keys fell
// to the sub fallback and the account list showed no name). One user_info read
// with the fresh token fills them in; it is best-effort — a failure leaves the
// sign-in as good as it was without the fields.
async function fetchProfile(token) {
  try {
    const res = await fetch(`${mainOrigin()}${EP_USER_INFO}`, {
      headers: accountHeaders(token, "application/json"),
      signal: AbortSignal.timeout(15_000),
    })
    if (!res.ok) return {}
    const payload = await res.json().catch(() => null)
    const data = payload && typeof payload.data === "object" && payload.data !== null ? payload.data : {}
    const name = String(data.name ?? "").trim()
    const userId = String(data.id ?? "").trim()
    if (!name && !userId) return {}
    return { accountId: name || userId, userId: userId || undefined, name: name || undefined }
  } catch {
    return {}
  }
}


// the vendor's /model_catalog: { code, data: { categories: [{ models }] } },
// each entry named by `name` (its model id); the first of a name wins
// (agent2api parse_catalog)
function parseCatalog(payload) {
  const data = payload && typeof payload.data === "object" && payload.data !== null ? payload.data : payload
  const categories = Array.isArray(data?.categories) ? data.categories : []
  const seen = new Set()
  const out = []
  for (const category of categories) {
    for (const entry of category?.models ?? []) {
      const id = String(entry?.name ?? entry?.model_name ?? "").trim()
      if (!id || seen.has(id)) continue
      seen.add(id)
      out.push(catalogModel(id, entry))
    }
  }
  return out
}

// one catalog entry as magpie lists a model (agent2api normalize_catalog_entry
// + listing_entry: display_name wins, else the codename in `description` when
// short enough; window sizes live at the top or in `params`; the catalog says
// nothing about thinking, so every model is listed as able to)
function catalogModel(id, entry) {
  const codename = String(entry?.description ?? "").trim()
  const display = String(entry?.display_name ?? "").trim()
  const name = display || (codename && codename.length <= 64 ? codename : id)
  const pick = (keys) => {
    for (const key of keys) {
      const top = toInt(entry?.[key])
      if (top != null) return top
      const nested = toInt(entry?.params?.[key])
      if (nested != null) return nested
    }
    return undefined
  }
  const context = pick(["context_window", "contextWindow"])
  const output = pick(["max_tokens", "maxTokens"])
  const tags = Array.isArray(entry?.tags) ? entry.tags.map(String) : []
  const image = ["vision", "image", "image-understanding"].some((t) => tags.includes(t))
  const mult = toInt(entry?.billing_multiplier ?? entry?.billing_effective_multiplier ?? entry?.credits)
  const rate = mult != null && mult > 0 ? `x${mult}` : undefined
  const limit = {}
  if (context != null) limit.context = context
  if (output != null) limit.output = output
  const config = { name, reasoning: true }
  if (Object.keys(limit).length) config.limit = limit
  if (image) config.modalities = { input: ["text", "image"], output: ["text"] }
  if (rate) config.rate = rate
  return { id, config }
}

// the static list the client ships (agent2api FALLBACK_MODELS), for before
// the catalog answers
const FALLBACK_MODELS = {
  "raccoon-8c4485": { name: "Raccoon-Work", limit: { context: 1_000_000, output: 100_000 }, modalities: { input: ["text", "image"], output: ["text"] }, rate: "x1" },
  "raccoon-19b265": { name: "Raccoon-Work-260817-A", limit: { context: 1_000_000, output: 100_000 }, rate: "x1" },
  "raccoon-405a1c": { name: "Raccoon-Work-260817-B", limit: { context: 1_000_000, output: 100_000 }, rate: "x1" },
  "raccoon-chat-ml-5-5": { name: "Raccoon Chat (默认)", reasoning: true, limit: { context: 180_000, output: 80_000 } },
  "sn-sensenova-6-8-flash-lite": { name: "SenseNova 6.8 Flash Lite", reasoning: true, limit: { context: 256_000, output: 63_999 }, rate: "x0.5" },
}

// ── the plugin ─────────────────────────────────────────────────────────────

export async function RaccoonAuthPlugin({ client } = {}) {
  // a park must outlive this process: magpie runs each CLI command in a fresh
  // one, and probing a restricted account again is what extends its ban
  parkPersister = (a, until, code) =>
    client.auth.set({ path: { id: ID }, body: { ...a, restrictedUntil: until, restrictedCode: code } })
  // a slow-start window clears the spent park from the record at the same time
  slowPersister = (next) => client.auth.set({ path: { id: ID }, body: next })
  // a failed catalog fetch keeps what was last known instead of falling back
  // to the static list (a restricted account still lists every model)
  const applyCatalog = (models) => {
    if (catalogCache) {
      for (const m of catalogCache) {
        if (!(m.id in models)) models[m.id] = m.config
        else models[m.id] = { ...models[m.id], ...m.config }
      }
    }
    return models
  }

  // the model catalog's 10-minute cache (agent2api's refresh cadence), per
  // plugin instance so tests and multiple accounts don't share entries
  const CATALOG_TTL_MS = 10 * 60e3
  let catalogCache = null
  let catalogCacheUntil = 0
  // a refresh token is spent once: renewals serialize, and what a renewal
  // gave is remembered by the token it spent, so a caller holding an older
  // snapshot follows it instead of spending the token again
  let lock = Promise.resolve()
  const locked = (fn) => {
    const run = lock.then(fn, fn)
    lock = run.catch(() => {})
    return run
  }
  const given = new Map()
  const renewOf = async (a) => {
    if (given.has(a.refresh)) return given.get(a.refresh)
    const got = await renewToken(a.refresh)
    if (given.size > 32) given.delete(given.keys().next().value)
    given.set(a.refresh, got)
    return got
  }

  // one bind attempt. Returns true only on an accepted bind; a failed attempt
  // is recorded so the next process does not hammer the endpoint (see below).
  const bindDevice = async (token, deviceId, auth) => {
    const res = await fetch(`${mainOrigin()}${EP_BIND_DEVICE}`, {
      method: "POST",
      headers: { ...accountHeaders(token, "application/json"), "Content-Type": "application/json" },
      body: JSON.stringify(bindBody(deviceId)),
      signal: AbortSignal.timeout(20_000),
    })
    const text = await res.text().catch(() => "")
    if (res.status === 401) throw expired("小浣熊登录态已过期，请重新登录")
    const code = riskControl(text, res.status, !res.ok)
    if (code) {
      parkAccount(code, auth)
      throw parked(riskMessage(auth))
    }
    if (!res.ok) return false
    let payload = null
    try {
      payload = JSON.parse(text)
    } catch {}
    return payload?.code == null || payload.code === 0
  }

  // ensureDevice reads the session's device state and, when the session is
  // still unbound, binds it exactly once. It never binds a session that is
  // already bound (or suspicious — such a session rejects every id and only
  // burns a request): a second bind with a different id is
  // `device_session_mismatch`, which locks the account for good.
  const ensureDevice = async (a) => {
    if (a.deviceBound === true || a.deviceBindState === "suspicious") return a
    const now = Date.now()
    if (a.deviceCheckedAt && now - a.deviceCheckedAt < DEVICE_RECHECK_MS) return a
    const token = stripBearer(a.access)
    const deviceId = a.deviceId || deviceIdOf(token)
    let td = null
    try {
      const res = await fetch(`${mainOrigin()}${EP_USER_INFO}`, {
        headers: accountHeaders(token, "application/json"),
        signal: AbortSignal.timeout(15_000),
      })
      const text = await res.text().catch(() => "")
      // a 401 here is not a verdict: the chat call that follows renews the
      // token and retries, and this probe must not short-circuit that
      if (res.status !== 401) {
        const code = riskControl(text, res.status, !res.ok)
        if (code) {
          parkAccount(code, a)
          throw parked(riskMessage(a))
        }
      }
      if (res.ok) {
        try {
          td = trustedDeviceOf(JSON.parse(text))
        } catch {}
      }
    } catch (e) {
      if (e?.parked || e?.signIn) throw e
      return a // the state is unreadable: leave the session alone rather than guess
    }
    const state = String(td?.device_bind_state ?? "")
    const next = { ...a, deviceId, deviceCheckedAt: now }
    if (td) next.deviceBindState = state || undefined
    if (td?.needs_relogin === true || state === "suspicious") {
      // bound to another device: no id can fix it, only a web re-sign-in
      next.deviceBindState = "suspicious"
    } else if (td?.bound === true || state === "bound") {
      next.deviceBound = true
    } else if (state === "unbound" || td?.needs_bind === true) {
      // one attempt per day at most: a failed bind is silent upstream, and
      // retrying a session that may already be bound is what locks accounts
      const triedAt = toInt(a.deviceBindAttemptedAt) ?? 0
      if (now - triedAt > DEVICE_RETRY_MS) {
        next.deviceBindAttemptedAt = now
        next.deviceBound = await bindDevice(token, deviceId, next)
        // the state read above predates the bind: record what it became
        if (next.deviceBound) next.deviceBindState = "bound"
      }
    }
    await client.auth.set({ path: { id: ID }, body: next })
    return next
  }

  // fresh is the account with a live access token, renewed once its rolling
  // window is used up (see LONG_TOKEN_LIFE_MS) and saved back. It also pins
  // the account's deviceId: seeded from the first token's uid, then kept
  // verbatim — a renewal returns a different token, and re-deriving from that
  // would silently change the device the account is bound to.
  const fresh = (getAuth) =>
    locked(async () => {
      const a = await getAuth()
      if (a?.type !== "oauth" || !a.access) throw new SignedOut("小浣熊：未登录")
      // a park written by an earlier process still stands: do not touch
      // upstream (not even the refresh endpoint) until it expires
      if (adoptPark(a)) throw parked(riskMessage(a))
      let cur = a
      if (!cur.deviceId) {
        cur = { ...cur, deviceId: deviceIdOf(cur.access) }
        await client.auth.set({ path: { id: ID }, body: cur })
      }
      // the session must name a bound device before any model call
      cur = await ensureDevice(cur)
      // an IAM token has no renewal path: /refresh hands back the same JWT,
      // so asking again only spends a request
      if (isIamToken(cur.access)) {
        if (cur.expires && cur.expires - Date.now() <= 0) throw expired("小浣熊登录态已过期，请重新登录")
        return cur
      }
      if (cur.expires && cur.expires - Date.now() > renewWindow(cur.access)) return cur
      // a cooldown written by an earlier process: do not ask again yet
      const cooledUntil = toInt(cur.refreshCooledUntil) ?? 0
      if (cooledUntil > Date.now()) return cur
      // rolling renewal is an optimisation, not a precondition: when the
      // refresh endpoint is rate-limited, a token that is still valid keeps
      // serving (the previous behaviour failed the whole call, so a perfectly
      // usable account read as signed out)
      try {
        const next = { ...cur, ...(await renewOf(cur)) }
        await client.auth.set({ path: { id: ID }, body: next })
        return next
      } catch (e) {
        if (e?.signIn === "expired") throw e
        // remember the rate limit on the account: magpie spawns a process
        // per command, so an in-memory cooldown never survives to stop the
        // next one from hitting the same 429
        if (e?.rateLimited)
          await client.auth
            .set({ path: { id: ID }, body: { ...cur, refreshCooledUntil: Date.now() + REFRESH_COOLDOWN_MS } })
            .catch(() => {})
        if (cur.expires && cur.expires - Date.now() > 60_000) return cur
        throw e
      }
    })

  // ask forwards one chat completion as the client wrote it: the body passes
  // through untouched (agent2api build_chat_request), the headers carry the
  // device identity the gateway fingerprints (see clientHeaders)
  const ask = (access, raw, signal, uid = "") => {
    let body = null
    try {
      body = JSON.parse(raw)
    } catch {}
    const ids = conversationIds(uid, body)
    return fetch(`${llmBase()}/chat/completions`, {
      method: "POST",
      headers: {
        ...clientHeaders(access, "application/json"),
        "Content-Type": "application/json",
        // the per-conversation ids the official desktop client always sends
        "X-RACCOON-Session-ID": ids.session,
        "X-RACCOON-Turn-ID": ids.turn,
      },
      body: raw,
      signal,
    })
  }

  // the vendor's gateway writes its own model name into every reply; each is
  // rewritten to the name the client asked by (agent2api
  // pipeSseWithModelRewrite). A risk-control code can also arrive as an
  // in-band error frame under HTTP 200, so every frame is checked for it.
  const rewriteModel = (res, model, auth, release = () => {}) => {
    const type = res.headers.get("content-type") ?? ""
    if (!res.body) {
      release()
      return res
    }
    if (!/event-stream/i.test(type)) {
      return res.text().then((text) => {
        release()
        try {
          const answer = JSON.parse(text)
          // only an error envelope is judged (see the SSE branch below)
          if (answer && typeof answer === "object" && (answer.error || typeof answer.code === "number")) {
            const code = riskControl(text, res.status, false)
            if (code) parkAccount(code, auth)
          }
          if (answer && typeof answer === "object" && "model" in answer) answer.model = model
          return new Response(JSON.stringify(answer), { status: res.status, headers: { "content-type": type || "application/json" } })
        } catch {
          return new Response(text, { status: res.status, headers: { "content-type": type } })
        }
      }, (e) => {
        release()
        throw e
      })
    }
    const decoder = new TextDecoder()
    const encoder = new TextEncoder()
    let buffered = ""
    const line = (text) => {
      if (!text.startsWith("data:")) return text
      const data = text.slice(5).trim()
      if (!data || data === "[DONE]") return text
      try {
        const frame = JSON.parse(data)
        if (frame && typeof frame === "object") {
          // only error envelopes are judged: a content frame may echo the
          // user's own text, and matching phrases there would ban a healthy
          // account over something the user typed
          if (frame.error || typeof frame.code === "number") {
            const code = riskControl(data, 200, false)
            if (code) parkAccount(code, auth)
          }
          if ("model" in frame) {
            frame.model = model
            return "data: " + JSON.stringify(frame)
          }
        }
      } catch {}
      return text
    }
    const stream = new ReadableStream({
      async start(controller) {
        const reader = res.body.getReader()
        try {
          for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            buffered += decoder.decode(value, { stream: true })
            const lines = buffered.split("\n")
            buffered = lines.pop() ?? ""
            for (const l of lines) controller.enqueue(encoder.encode(line(l) + "\n"))
          }
          if (buffered) controller.enqueue(encoder.encode(line(buffered)))
        } catch (e) {
          release()
          controller.error(e)
          return
        }
        controller.close()
      },
      cancel() {
        release()
      },
    })
    // the permit rides with the body: freeing it here would let the next
    // call overlap a stream that is still in flight
    const wrapped = stream.pipeThrough(new TransformStream({
      flush() {
        release()
      },
    }))
    return new Response(wrapped, { status: res.status, headers: { "content-type": "text/event-stream" } })
  }

  // ── the daily credits ────────────────────────────────────────────────────
  // Until 2026-12-09 the day's credits were handed out by setting_info itself
  // (the first call of the day granted them). Since then the vendor claims
  // them by hand: pressing 「领取积分」 in the web app or the 1.3.0 client is
  // POST /api/web/points/v2/daily-claim/prepare, an Aliyun captcha, then
  // POST /api/web/points/v2/daily-claim with the claim token and the captcha's
  // answer (captcha_param). The answer is checked: a made-up one is refused
  // with 1000201 captcha_invalid (read off the wire, 2026-12-12). Only a real
  // browser session can give it, so this plugin never asks either endpoint —
  // it reports whether the day's credits wait, and where to claim them.
  //
  // The first-login grants are a separate one-time reward with no captcha, so
  // they are still claimed here.
  // ── the one-time first-login grants (the onboarding tasks) ────────────────
  // The vendor has no read-only "did this account already claim its first
  // login reward" endpoint, so the only source of truth is this account's
  // own ledger (agent2api onboarding.rs): two grant endpoints, desktop and
  // mobile, each paid exactly once per account (a repeat answers
  // granted:false) — the ledger records a settle the moment one of the two
  // answers, granted or not (both mean the reward is decided), and a settled
  // key is never requested again.
  const ONBOARDING_TASKS = [
    { key: "desktop_login_grant", title: "首次电脑端登录奖励", path: "/api/web/desktop/v1/login/points/grant", mobile: false },
    { key: "mobile_login_grant", title: "首次手机端登录奖励", path: "/api/web/mobile/v1/login/points/grant", mobile: true },
  ]
  const ONBOARDING_POINTS = 3000
  // lowercase on purpose: clientHeaders already sets x-client-platform /
  // x-client-version, and a differently-cased twin is a DIFFERENT header on
  // the wire (Bun sends both as "web, desktop-windows"), not an override
  const desktopHeaders = { "X-Client-Platform": "desktop-windows", "X-Client-Version": "v1.0.0" }
  const mobileHeaders = { "X-Client-Platform": "app-android", "X-Client-Version": "v1.0.3" }

  const claimOnboarding = async (a) => {
    const token = stripBearer(a.access)
    const ledger = { ...(a.onboardingGrants ?? {}) }
    let claimed = 0
    let points = 0
    for (const task of ONBOARDING_TASKS) {
      if (ledger[task.key]) continue
      try {
        // getJSON unwraps the {code, data} envelope: what comes back is
        // {granted, popup?} directly
        const data = await getJSON(`${mainOrigin()}${task.path}`, token, 20_000, {
          ...(task.mobile ? mobileHeaders : desktopHeaders),
        }, a.deviceId, a)
        const granted = data?.granted === true
        const popupPoints = toInt(data?.popup?.points)
        ledger[task.key] = Date.now()
        if (granted) {
          claimed++
          points += popupPoints ?? ONBOARDING_POINTS
        }
      } catch {
        // the endpoint is unusable right now: leave the key unsettled and
        // let a later check-in try again (a repeat is safe upstream)
      }
    }
    return { ledger, claimed, points }
  }

  const DAILY_CLAIM_HINT =
    "今日每日积分待领取：请在今天 24:00 前到小浣熊网页版或客户端（https://xiaohuanxiong.com/work）点「领取积分」，完成验证后到账"

  const checkin = async (getAuth) => {
    const a = await fresh(getAuth)
    const token = stripBearer(a.access)
    let setting = null
    let triggerError = null
    try {
      // the web session's own identity: the desktop-windows headers that used
      // to ride here made one web JWT claim to be a desktop client, which is
      // itself the "abnormal call" shape the gateway flags
      setting = await getJSON(`${mainOrigin()}/api/web/office/v3/setting_info`, token, 20_000, undefined, a.deviceId, a)
    } catch (e) {
      if (e?.signIn === "expired") throw e
      triggerError = e?.message ?? String(e)
    }
    // where the vendor says the day's credits are claimed by hand, its word
    // decides the day: nothing here can grant them
    const claim = dailyClaimOf(setting)
    // the one-time grants ride along with the first check-in: unsettled keys
    // are pressed once, the ledger is written back, and later check-ins skip
    // settled keys entirely (both granted:true and granted:false settle —
    // either answer means the reward is decided)
    let onboardingMsg = ""
    if (!ONBOARDING_TASKS.every((t) => a.onboardingGrants?.[t.key])) {
      const { ledger, claimed, points } = await claimOnboarding(a)
      if (claimed > 0) await client.auth.set({ path: { id: ID }, body: { ...a, onboardingGrants: ledger } })
      const settledCount = ONBOARDING_TASKS.filter((t) => ledger[t.key]).length
      if (settledCount === ONBOARDING_TASKS.length)
        onboardingMsg = claimed > 0 ? `；新手奖励领取 ${claimed} 项 +${points}` : "；新手奖励已领取过"
      else if (claimed > 0) onboardingMsg = `；新手奖励领取 ${claimed} 项 +${points}`
    }
    const onboardingCredit = toInt(onboardingMsg.match(/\+(\d+)/)?.[1])
    // the vendor's own word settles the day: the credits wait behind a
    // captcha, or they are already claimed. No bill is read for it — setting_info
    // is asked in a browser session too, where it no longer grants anything
    if (claim === "claimable") {
      if (onboardingCredit > 0)
        return { outcome: "claimed", credit: onboardingCredit, message: `${onboardingMsg.slice(1)}；${DAILY_CLAIM_HINT}` }
      return { outcome: "captcha", message: DAILY_CLAIM_HINT }
    }
    if (claim === "claimed") {
      if (onboardingCredit > 0)
        return { outcome: "claimed", credit: onboardingCredit, message: `今日每日积分已领取${onboardingMsg}` }
      return { outcome: "done", message: `今日每日积分已领取${onboardingMsg}` }
    }
    let bills = null
    let billsError = null
    try {
      bills = await getJSON(`${mainOrigin()}/api/web/points/v1/bills?paging.limit=20&paging.offset=0`, token, 25_000, undefined, a.deviceId, a)
    } catch (e) {
      if (e?.signIn === "expired") throw e
      billsError = e?.message ?? String(e)
    }
    const today = beijingToday()
    const granted = (Array.isArray(bills?.items) ? bills.items : [])
      .map((item) => ({ points: toInt(item?.points), at: String(item?.created_at ?? "") }))
      .filter((g) => g.points != null && g.points > 0 && g.at.slice(0, 10) === today)
      .reduce((sum, g) => sum + g.points, 0)
    if (triggerError) return { outcome: "failed", message: `读取签到状态失败：${triggerError}` }
    if (billsError) return { outcome: "failed", message: `未能核对今日入账：${billsError}` }
    if (granted > 0) return { outcome: "claimed", credit: granted + onboardingCredit, message: `今日积分 +${granted}${onboardingMsg}` }
    if (onboardingMsg) return { outcome: "claimed", message: `今日未见积分入账（可能已领取）${onboardingMsg}`.trim() }
    return { outcome: "done", message: "今日未见积分入账（可能已领取）" }
  }

  const importable = await agent2apiAccounts(ID)
  const methods = []
  if (importable && importable.length) {
    methods.push({
      type: "oauth",
      label:
        importable.length === 1
          ? `从 agent2api 导入 ${importable[0].name || "账号"}（Import from agent2api）`
          : "从 agent2api 导入账号（Import from agent2api）",
      ...(importable.length > 1
        ? {
            prompts: [
              {
                type: "select",
                key: "which",
                message: "导入哪个账号？",
                options: importable.map((a) => ({ label: `${a.name ?? a.userId ?? a.id}（${a.userId ?? a.id}）`, value: a.id })),
              },
            ],
          }
        : {}),
      authorize: (inputs) => ({
        url: "",
        instructions: "读取本机 agent2api 的小浣熊登录态（只读，不写回）。",
        method: "auto",
        callback: async () => {
          const acct = importable.length === 1 ? importable[0] : importable.find((a) => a.id === inputs?.which)
          if (!acct) return { type: "failed", error: "没有匹配的 agent2api 账号" }
          return {
            type: "success",
            access: stripBearer(acct.accessToken),
            refresh: String(acct.refreshToken ?? "").trim(),
            expires: toInt(acct.expiresAt) ?? jwtEnd(acct.accessToken),
            accountId: acct.name || acct.userId || acct.id,
            userId: acct.userId,
            name: acct.name,
            source: "agent2api",
          }
        },
      }),
    })
  }
  methods.push({
    type: "oauth",
    label: "网页登录（小浣熊官方授权页，Web sign-in）",
    authorize: async () => {
      const state = newLoginState()
      const authorizeUrl = `${mainOrigin()}${AUTHORIZE_PATH}?login_source=${LOGIN_SOURCE}&appname=${encodeURIComponent(APP_NAME)}&state=${state}`
      return {
        url: authorizeUrl,
        instructions:
          "① 浏览器打开上面的授权页并登录小浣熊。\n" +
          "② 登录成功、页面显示「授权成功」后（未显示就点一下授权按钮），按 F12 打开开发者工具 → Network/网络面板，" +
          "找到名为 authorization_code 的请求，从 Response/响应里复制 authorization_code 的值（一串长码）。\n" +
          "③ 把整条 office-raccoon://auth/callback?code=刚才的码&state=" + state + " 粘贴到下面的输入框（也可只粘贴裸授权码）。\n" +
          "授权码是一次性的、几分钟内有效；报「已失效」就回到授权页重新点一次授权，取新码再来。" +
          "（本机装了小浣熊官方客户端时，登录后直接在地址栏复制 office-raccoon:// 回调地址亦可。）",
        method: "code",
        callback: async (pasted) => {
          const { code, error } = parseCallback(pasted, state)
          if (error) return { type: "failed", error }
          try {
            const { access, refresh, expires, profile = {}, ...office } = await exchangeWebCode(code)
            return { type: "success", access, refresh, expires, source: "web", ...profile, ...office }
          } catch (e) {
            return { type: "failed", error: String(e?.message ?? e) }
          }
        },
      }
    },
  })
  methods.push({
    type: "oauth",
    label: "手动粘贴 token（Paste tokens）",
    prompts: [
      { type: "text", key: "access", message: "accessToken（eyJ… 的 JWT）", validate: (v) => (v && v.trim() ? undefined : "必填") },
      { type: "text", key: "refresh", message: "refreshToken（可留空；留空则无法自动续期）" },
    ],
    authorize: async (inputs) => {
      const access = stripBearer(String(inputs?.access ?? ""))
      if (!access) return { type: "failed", error: "accessToken 必填" }
      return { type: "success", access, refresh: String(inputs?.refresh ?? "").trim(), expires: jwtEnd(access), source: "manual" }
    },
  })

  return {
    auth: {
      provider: ID,
      refreshLead: REFRESH_LEAD,
      async refresh(auth) {
        if (auth?.type !== "oauth" || !auth.refresh) return undefined
        // an IAM token cannot be renewed (/refresh returns it unchanged)
        if (isIamToken(auth.access)) return undefined
        try {
          return await locked(() => renewOf(auth))
        } catch (e) {
          if (e?.signIn === "expired") throw e
          // the rolling renewal is an optimisation: when the refresh endpoint
          // is rate-limited, an account whose token is still valid keeps it
          // (returning undefined means "nothing changed")
          if (auth.expires && auth.expires - Date.now() > 60_000) return undefined
          throw e
        }
      },
      async loader(getAuth) {
        const a = await getAuth()
        if (a?.type !== "oauth") return {}
        return {
          baseURL: llmBase(),
          apiKey: "raccoon",
          async fetch(input, init = {}) {
            const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
            if (!/\/chat\/completions$/.test(new URL(url).pathname))
              return errorResponse(404, "only chat completions are served")
            const raw = await bodyText(input, init)
            let chat
            try {
              chat = JSON.parse(raw)
            } catch {
              return errorResponse(400, "a request that isn't JSON")
            }
            // both checks run before anything leaves the process: a parked or
            // over-budget account must not spend a request on a 429 it already
            // knows about. Both are keyed by the caller's own account, so a
            // ban or a throttle on one account never answers for another.
            let preAuth = null
            try {
              preAuth = await getAuth()
            } catch {}
            if (preAuth?.type === "oauth") {
              if (adoptPark(preAuth)) return errorResponse(429, riskMessage(preAuth))
              const admission = admitChat(preAuth, raw)
              if (!admission.ok) return errorResponse(429, admission.message)
            }
            let cred
            try {
              cred = await fresh(getAuth)
            } catch (e) {
              const status = e?.parked ? 429 : e instanceof SignedOut || e?.signIn === "expired" ? 401 : 502
              return errorResponse(status, String(e?.message ?? e))
            }
            // at most RACCOON_MAX_CONCURRENCY calls are in flight per process
            const release = await chatGate.acquire()
            let res
            try {
              res = await ask(stripBearer(cred.access), raw, init.signal, jwtSub(cred.access))
            } catch (e) {
              release()
              return errorResponse(502, e?.message ?? String(e))
            }
            // a 401 on a time-wise fresh token: renewed once, whatever it
            // was, and asked again (agent2api refresh_access_token's force)
            if (res.status === 401) {
              try {
                await res.body?.cancel().catch(() => {})
                cred = await locked(async () => {
                  const cur = await getAuth()
                  // keep the pinned device: a renewal hands back a different
                  // token, and the device must not change under the binding
                  const next = { ...cur, deviceId: cred.deviceId, ...(await renewOf(cur)) }
                  await client.auth.set({ path: { id: ID }, body: next })
                  return next
                })
                res = await ask(stripBearer(cred.access), raw, init.signal, jwtSub(cred.access))
              } catch (e) {
                release()
                return errorResponse(e instanceof SignedOut || e?.signIn === "expired" ? 401 : 502, String(e?.message ?? e))
              }
            }
            if (!res.ok) {
              const text = (await res.text().catch(() => "")).slice(0, 4096)
              release()
              // 200108/200109 ride in as 429 + rate_limit_error but ban the
              // account: checked before the generic !ok branch so a plain 429
              // (user_model_rate_limited) stays an ordinary failure
              const code = riskControl(text, res.status)
              if (code) {
                parkAccount(code, cred)
                return errorResponse(429, riskMessage(cred))
              }
              return errorResponse(res.status, `小浣熊上游返回 ${res.status}: ${text || "无错误说明"}`)
            }
            // the permit is handed to the body: it is freed when the stream
            // is read to the end (or cancelled), not when headers arrive
            return rewriteModel(res, chat.model, cred, release)
          },
        }
      },
      async usage(getAuth) {
        try {
          const a = await fresh(getAuth)
          const token = stripBearer(a.access)
          const [points, entitlement] = await Promise.all([
            getJSON(`${mainOrigin()}/api/web/points/v1/balance`, token, 20_000, undefined, a.deviceId, a),
            getJSON(`${mainOrigin()}/api/web/auth/v1/entitlement_info`, token, 20_000, undefined, a.deviceId, a).catch(() => null),
          ])
          const daily = toInt(points?.daily_points)
          const available = toInt(points?.available_points)
          const office = entitlement?.office ?? entitlement?.code
          const windows = []
          if (daily != null && daily >= 0)
            windows.push({ name: "每日积分", used: 0, amount: daily, limit: daily, unit: "credits", resetsAt: beijingMidnight(), span: 86400 })
          if (available != null) windows.push({ name: "可用积分", used: 0, display: `${available} credits`, aside: true })
          return {
            plan: office?.active_plan?.type || (office?.pro_enable ? "Pro" : NAME),
            user: a.name || a.accountId,
            windows,
            signIn: "kept",
          }
        } catch (e) {
          return { error: String(e?.message ?? e), signIn: e?.signIn === "expired" ? "expired" : "kept" }
        }
      },
      checkin,
      methods,
    },
    async config(config) {
      config.provider ??= {}
      const was = config.provider[ID] ?? {}
      config.provider[ID] = {
        name: NAME,
        npm: "@ai-sdk/openai-compatible",
        api: llmBase(),
        ...was,
        models: { ...FALLBACK_MODELS, ...(was.models ?? {}) },
      }
    },
    provider: {
      id: ID,
      async models(p, { auth } = {}) {
        if (auth?.type !== "oauth" || !auth.access) return p.models
        // the catalog has a 10-minute TTL (agent2api's refresh cadence):
        // a serve from cache instead of re-pulling on every models() call
        if (catalogCache && Date.now() < catalogCacheUntil) {
          for (const m of catalogCache) {
            if (!(m.id in p.models)) p.models[m.id] = m.config
            else p.models[m.id] = { ...p.models[m.id], ...m.config }
          }
          return p.models
        }
        try {
          // NO park check here: the catalog is not a model call (it answers
          // even while the account is restricted), and shrinking the list to
          // the static five during a cooldown is how deepseek/glm "disappear".
          // Nothing account-scoped from the park/throttle maps is read either:
          // this request stands on its own, as it did before.
          const res = await fetch(`${llmBase()}/model_catalog`, {
            headers: clientHeaders(auth.access, "application/json"),
            signal: AbortSignal.timeout(10_000),
          })
          if (!res.ok) return applyCatalog(p.models)
          const payload = await res.json().catch(() => null)
          if (!payload || (typeof payload.code === "number" && payload.code !== 0)) return applyCatalog(p.models)
          const list = parseCatalog(payload)
          if (!list.length) return applyCatalog(p.models)
          catalogCache = list
          catalogCacheUntil = Date.now() + CATALOG_TTL_MS
          // register new models into the provider's table too, so the gateway
          // sees them: magpie filters pp.Models (the static/config table) by
          // the account's list, so a model only in the dynamic return but not
          // in the table is invisible at /v1/models (fake/index.js does this)
          for (const m of list) {
            if (!(m.id in p.models)) p.models[m.id] = m.config
            else p.models[m.id] = { ...p.models[m.id], ...m.config }
          }
          return p.models
        } catch {
          return applyCatalog(p.models)
        }
      },
    },
  }
}

// for tests
export const _internal = {
  ID,
  NAME,
  REFRESH_LEAD,
  FALLBACK_MODELS,
  OFFICIAL_UA,
  WEB_CLIENT,
  RISK_CONTROL_COOLDOWN_MS,
  parseCatalog,
  catalogModel,
  renewToken,
  agent2apiAccounts,
  parseCallback,
  exchangeWebCode,
  jwtEnd,
  jwtLife,
  jwtSub,
  jwtPayload,
  deriveDeviceId,
  deviceIdOf,
  clientHeaders,
  businessCode,
  riskControl,
  riskMessage,
  adoptPark,
  parkedWindow,
  accountKey,
  throttleLimits,
  admitChat,
  estimateTokens,
  throttleSnapshot,
  advanceThrottleForTest: ageChatWindows,
  resetChatGate: () => chatGate.reset(),
  isIamToken,
  parkForTest: (code, auth, token) => parkAccount(code, auth, token),
  resetRiskControl: () => {
    // a fresh process starts with no parks, no slow-start windows and no
    // throttle history; the records on disk are what a later process adopts
    parkStates.clear()
    slowStates.clear()
    chatCalls.clear()
    chatTokens.clear()
  },
  renewWindow,
  stripBearer,
  toInt,
  beijingToday,
  beijingMidnight,
  dailyClaimOf,
}
