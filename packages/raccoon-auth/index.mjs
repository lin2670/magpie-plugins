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
// www is the default since upstream 0.1.7 (issue #84: the bare domain can be
// refused by Volcengine WAF with `X-TT-System-Error` on some networks)
const llmBase = () => env("RACCOON_LLM_BASE_URL", "https://www.xiaohuanxiong.com/api/web/llm/v2")
const mainOrigin = () => env("RACCOON_MAIN_SITE_URL", "https://www.xiaohuanxiong.com")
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
// 办公小浣熊客户端 (now v1.3.0). Two headers matter most:
//   * X-Client-Channel: official — declares the caller an official client
//   * X-RACCOON-Session-ID / X-RACCOON-Turn-ID — the per-conversation ids the
//     official desktop client sends on every completion; without them the call
//     looks like a bare API script no matter what else is set.
const SDK_VERSION = "2.8.0"
const PYTHON_VERSION = "3.12.13"
const DESKTOP_CLIENT_NAME = "@raccoon/office-desktop"
// the official client bumps this; agent2api exposes it as an override for the
// same reason — a mismatch should not need a rebuild
const DESKTOP_CLIENT_VERSION = env("RACCOON_DESKTOP_VERSION", "v1.3.0")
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

// ── soft restrictions: 200114 (model channel denied) & edge/WAF 403 ─────────
// 200114 is NOT a login expiry and NOT a ban on the whole account (upstream
// issue #117: the official desktop client on the same token keeps working,
// balance/checkin/catalog all succeed). It is the model channel refusing this
// credential ("当前请求无权访问模型服务"). Refreshing or /iam/confirm on it is
// useless, so a hit rests THAT account's model calls (300s doubling, cap
// 1800s, matching upstream 0.1.11's rule), separate from the 200109 park so it
// never triggers slow-start or the pool brake.
const CODE_MODEL_SERVICE_DENIED = 200114
const CODE_IAM_CONFIRM_REQUIRED = 200901
const SOFT_COOL_RULES = {
  model_denied: { baseMs: 300e3, capMs: 1800e3, resetMs: 1800e3 },
  edge_403: { baseMs: 60e3, capMs: 600e3, resetMs: 1800e3 },
}
const softParks = new Map() // accountKey → { until, kind, failures, lastEnd, detail }
let defaultPersisterClient = null
function persisterFor(client) {
  return client ?? defaultPersisterClient
}

function parseJsonSafe(text) {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

function bodyBizCode(text, payload) {
  const p = payload ?? parseJsonSafe(text)
  const raw = p && typeof p === "object" ? p.code ?? p.error?.code : null
  const n = Number(raw)
  if (Number.isFinite(n) && raw !== null && raw !== "") return n
  return businessCode(text)
}

function isModelServiceDenied(text, payload) {
  const p = payload ?? parseJsonSafe(text)
  const providerCode = p?.providerCode ?? p?.provider_code ?? p?.error?.providerCode ?? p?.error?.provider_code ?? (typeof p?.code === "string" && p.code.startsWith("raccoon_") ? p.code : null)
  if (providerCode === "raccoon_model_service_denied") return true
  return bodyBizCode(text, p) === CODE_MODEL_SERVICE_DENIED
}

function needsIamConfirm(text, payload) {
  const biz = businessCode(text)
  if (biz === 200108 || biz === 200109) return false
  return bodyBizCode(text, payload) === CODE_IAM_CONFIRM_REQUIRED
}

function looksLikeHtml(text) {
  const head = String(text ?? "").trim().slice(0, 1024).toLowerCase()
  return ["<!doctype", "<html", "<head", "<body", "<title", "<script", "<style", "<center", "<h1", "<div", "<p>", "<hr"].some((m) => head.includes(m))
}

// strip scripts/styles and tags, collapse whitespace (upstream errors::strip_html)
function stripHtml(raw) {
  const bounded = String(raw ?? "").trim().slice(0, 16384)
  const noBlocks = bounded.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
  return noBlocks
    .replace(/<[^>]*>/g, " ")
    .split(/\s+/)
    .filter(Boolean)
    .join(" ")
}

function sanitizeVendorText(raw, secrets = [], maxChars = 200) {
  const text = looksLikeHtml(raw) ? stripHtml(raw) : String(raw ?? "").split(/\s+/).filter(Boolean).join(" ")
  let out = text
  for (const s of secrets) {
    if (s && s.length >= 6) out = out.split(s).join("[已隐藏]")
  }
  out = out.replace(/bearer\s+[A-Za-z0-9._~+/=-]{16,}/gi, "Bearer [已隐藏]")
  out = out.replace(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g, "[已隐藏]")
  return out.slice(0, maxChars)
}

// edge/WAF 403: Volcengine edge block (`x-tt-system-error` header, or a 403
// with no business code: empty body, HTML page, null, or `{}`). A 403 carrying
// a real business code (AUTH_ACCOUNT_DISABLED, AGREEMENT_REQUIRED, 200114,
// 200901, 200108/200109, ...) is NOT an edge block.
function isEdge403(status, headers, text, payload) {
  if (status !== 403) return false
  const p = payload ?? parseJsonSafe(text)
  const biz = bodyBizCode(text, p)
  const codeText = p && typeof p === "object" ? String(p.code ?? p.error?.code ?? "") : ""
  if (biz === 200001 || biz === 200003 || biz === 200009 || biz === 200114 || biz === 200901) return false
  if (RISK_CONTROL_CODES.has(biz)) return false
  if (IAM_EXPIRED_CODES.has(codeText) || codeText === "AGREEMENT_REQUIRED" || codeText === "AUTH_ACCOUNT_DISABLED" || codeText === "authentication") return false
  if (p && typeof p === "object" && (p.error === "authentication" || p.code === "authentication")) return false
  if (String(text ?? "").includes("authorization_verify_error")) return false
  const edgeHdr = typeof headers?.get === "function" ? headers.get("x-tt-system-error") : null
  if (edgeHdr) return true
  if (!String(text ?? "").trim()) return true
  if (looksLikeHtml(text)) return true
  // non-JSON body (JSON.parse failed or JSON literal `null` with empty raw text): no app envelope
  if (p === null) return true
  if (Array.isArray(p)) return p.length === 0
  if (typeof p !== "object") return !String(p).trim()
  if (Object.keys(p).length === 0) return true
  // an object with no numeric/string business code and no error.code (WAF JSON wrapper)
  const hasCode = (p.code !== undefined && p.code !== null && String(p.code) !== "") ||
    (p.biz_code !== undefined && p.biz_code !== null && String(p.biz_code) !== "") ||
    (p.error && typeof p.error === "object" && p.error.code !== undefined && p.error.code !== null)
  return !hasCode
}

function softCoolWindow(auth, token = "") {
  const now = Date.now()
  const state = softParks.get(accountKey(auth, token))
  if (state && state.until > now) return state
  const persisted = toInt(auth?.softCoolUntil)
  if (persisted > now) return { until: persisted, kind: auth?.softCoolKind || "model_denied", failures: 1 }
  return null
}

function softCoolMessage(win) {
  const leftMs = Math.max(1000, win.until - Date.now())
  const leftSec = Math.ceil(leftMs / 1000)
  const span = leftSec >= 60 ? `${Math.ceil(leftSec / 60)} 分钟` : `${leftSec} 秒`
  if (win.kind === "edge_403") {
    return {
      retryAfter: leftSec,
      message: `小浣熊出口 IP 或请求触发上游边缘防火墙拦截（HTTP 403），非登录过期；冷却约 ${span} 后重试或切换网络出口。${win.detail ? "（" + win.detail + "）" : ""}`,
    }
  }
  return {
    retryAfter: leftSec,
    message:
      `小浣熊模型服务通道未授权或被拒（200114：当前请求无权访问模型服务），非登录过期、刷新凭据无法解除；` +
      `该账号冷却约 ${span}，期间请换其它小浣熊账号或到官方客户端确认通道状态。`,
  }
}

// record a soft restriction on ONE account; returns { until, retryAfter, message }
function recordSoftCool(kind, auth, token, detail = "", client = null) {
  const rule = SOFT_COOL_RULES[kind] ?? SOFT_COOL_RULES.model_denied
  const now = Date.now()
  const key = accountKey(auth, token)
  const prev = softParks.get(key)
  // exponential step: continues from a prior window ended within resetMs, else starts fresh
  const failures = prev && now - (prev.lastEnd ?? prev.until) <= rule.resetMs ? (prev.failures ?? 1) + 1 : 1
  const ms = Math.min(rule.capMs, rule.baseMs * 2 ** Math.min(failures - 1, 10))
  const until = now + ms
  const entry = { until, lastEnd: until, kind, failures, detail: kind === "edge_403" ? detail : "" }
  softParks.set(key, entry)
  const out = softCoolMessage(entry)
  const c = persisterFor(client)
  if (c?.auth?.set && auth?.type === "oauth") {
    const next = { ...auth, softCoolUntil: until, softCoolKind: kind }
    c.auth.set({ path: { id: ID }, body: next }).catch(() => {})
  }
  return { until, ...out }
}

// pool-level brake: halve short-window thresholds of ALL accounts for 30
// minutes after a real 200108/200109 ban. 200114 and edge 403 never arm it.
const POOL_BRAKE_MS = 30 * 60e3
let poolBrakeUntil = 0

function parkAccount(code, auth, token = "", client = null) {
  const until = Date.now() + (RISK_CONTROL_COOLDOWN_MS[code] ?? RISK_CONTROL_COOLDOWN_MS[200109])
  const key = accountKey(auth, token)
  parkStates.set(key, { until, code })
  if (code === 200108 || code === 200109) poolBrakeUntil = Date.now() + POOL_BRAKE_MS
  // a new ban supersedes whatever slow-start window was open: its own window
  // opens a fresh one when it expires
  slowStates.delete(key)
  const c = persisterFor(client)
  if (c?.auth?.set && auth?.type === "oauth") {
    c.auth.set({ path: { id: ID }, body: { ...auth, restrictedUntil: until, restrictedCode: code } }).catch(() => {})
  }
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

function enterSlowStart(a, key, now, client = null) {
  const until = now + slowStartMs()
  slowStates.set(key, until)
  const c = persisterFor(client)
  if (!c?.auth?.set || a?.type !== "oauth") return
  const next = { ...a, slowUntil: until }
  delete next.restrictedUntil
  delete next.restrictedCode
  c.auth.set({ path: { id: ID }, body: next }).catch(() => {})
}

// adopt a park the account already carries (set by an earlier process)
function adoptPark(a, client = null) {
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
    if (!(slowStates.get(key) > now)) enterSlowStart(a, key, now, client)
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
    if (freshly && !(slowStates.get(key) > now)) enterSlowStart(a, key, now, client)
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
  const braked = poolBrakeUntil > now
  // pool brake halves short windows for every account; slow-start quartering
  // stacks on top. tpmDaily stays untouched (buddy-proxy: bans aren't driven
  // by the 24h sum).
  const scale = (n) => quarter(braked ? Math.max(1, Math.floor(n / 2)) : n)
  return {
    per5: scale(positiveEnv("RACCOON_MAX_PER_5MIN", DEFAULT_MAX_PER_5MIN)),
    per30: scale(positiveEnv("RACCOON_MAX_PER_30MIN", DEFAULT_MAX_PER_30MIN)),
    tpm1: scale(positiveEnv("RACCOON_TPM_1MIN", DEFAULT_TPM_1MIN)),
    tpm5: scale(positiveEnv("RACCOON_TPM_5MIN", DEFAULT_TPM_5MIN)),
    tpmDaily: quarter(positiveEnv("RACCOON_TPM_DAILY", DEFAULT_TPM_DAILY)),
  }
}

// estimate prompt tokens from a chat body (string or parsed object): CJK or
// plain text at chars/3 as before, but WITHOUT counting base64 `data:` image
// payloads (a 1 MB screenshot used to be estimated as ~330k prompt tokens).
// Image entries get a small fixed nominal cost instead. Threshold defaults
// themselves are unchanged (3M / 8M).
const IMAGE_NOMINAL_TOKENS = 1500
const textTokens = (s) => Math.ceil(String(s ?? "").length / 3)

function estimateTokens(raw) {
  let body = raw
  if (typeof raw !== "string" || !raw.trim().startsWith("{")) {
    if (typeof raw !== "string") {
      try {
        body = JSON.parse(String(raw))
      } catch {}
    } else {
      body = null
    }
  } else {
    try {
      body = JSON.parse(raw)
    } catch {
      body = null
    }
  }
  if (!body || typeof body !== "object" || !Array.isArray(body.messages)) {
    return textTokens(typeof raw === "string" ? raw : JSON.stringify(raw ?? ""))
  }
  // non-message fields (model, tools, params) contribute as ordinary text
  const { messages, ...rest } = body
  let total = Object.keys(rest).length ? textTokens(JSON.stringify(rest)) : 0
  for (const m of messages) {
    if (!m || typeof m !== "object") {
      total += textTokens(JSON.stringify(m ?? ""))
      continue
    }
    const { content, ...meta } = m
    if (Object.keys(meta).length) total += textTokens(JSON.stringify(meta))
    if (typeof content === "string") {
      total += textTokens(content)
    } else if (Array.isArray(content)) {
      for (const part of content) {
        if (typeof part === "string") total += textTokens(part)
        else if (part && typeof part === "object") {
          const isImage = part.type === "image_url" || part.type === "image" || part.image_url || (typeof part.text !== "string" && part.data)
          if (isImage) total += IMAGE_NOMINAL_TOKENS
          else if (typeof part.text === "string") total += textTokens(part.text)
          else total += textTokens(JSON.stringify(part))
        }
      }
    } else if (content != null) {
      total += textTokens(JSON.stringify(content))
    }
  }
  return Math.max(1, total)
}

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
    retryAfter: wait,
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
// checkChatBudget is READ-ONLY (never pushes a window entry): a rejected or
// never-sent request must not spend the budget it was protecting.
function checkChatBudget(auth, raw, token = "", now = Date.now()) {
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
    if (b.used === 0) continue
    const wait = waitForBudget(tokens, b.span, b.used, estimate, b.limit, now)
    return {
      ok: false,
      retryAfter: wait,
      message:
        `小浣熊本地节流：${b.label} token 预算不足（已用 ${b.used}，本次约 ${estimate}，上限 ${b.limit}），` +
        `请约 ${wait} 秒后重试`,
    }
  }
  return { ok: true, estimate }
}

// recordChatCall books ONE real upstream call (called immediately before each
// fetch, so 200901/401 retries each count once as they go out).
function recordChatCall(auth, raw, token = "", now = Date.now()) {
  const key = accountKey(auth, token)
  const calls = pruneBefore(chatCalls.get(key) ?? [], now - RATE_WINDOW_30MIN_MS)
  calls.push(now)
  chatCalls.set(key, calls)
  const tokens = pruneBefore(chatTokens.get(key) ?? [], now - TPM_WINDOW_DAILY_MS, (row) => row.at)
  tokens.push({ at: now, tokens: estimateTokens(raw) })
  chatTokens.set(key, tokens)
  return estimateTokens(raw)
}

function admitChat(auth, raw, token = "", now = Date.now()) {
  const res = checkChatBudget(auth, raw, token, now)
  if (!res.ok) return res
  recordChatCall(auth, raw, token, now)
  return { ok: true, estimate: res.estimate }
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
      // wake every parked waiter instead of dropping its resolver forever:
      // their `acquire` resumes after reset and claims a fresh permit normally
      const pending = queue.splice(0, queue.length)
      for (const r of pending) r()
      active = 0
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
const errorResponse = (status, message, opts = {}) => {
  const headers = { "content-type": "application/json" }
  if (opts.retryAfter != null) headers["Retry-After"] = String(Math.max(1, Math.ceil(opts.retryAfter)))
  const error = { message }
  if (opts.code != null) error.code = opts.code
  if (opts.type != null) error.type = opts.type
  else if (opts.retryAfter != null) error.type = "rate_limit_error"
  return new Response(JSON.stringify({ error }), { status, headers })
}

async function bodyText(input, init) {
  const b = init.body ?? (input instanceof Request ? await input.clone().text() : undefined)
  return typeof b === "string" ? b : new TextDecoder().decode(b)
}

// one GET on the points domain, unwrapping {code, message, data} the way
// reference agent2api's request_json does. Reads the FULL body (never slices
// a payload for parsing) and uses one shared error classifier with chat.
function softCoolError(win) {
  const out = softCoolMessage(win)
  return Object.assign(new Error(out.message), { softCool: true, retryAfter: out.retryAfter })
}

function hasErrorField(payload) {
  return !!(payload && typeof payload === "object" && payload.error && typeof payload.error === "object")
}

// Unified error-envelope classifier shared by getJSON, authFetchText and chat
// (both the first reply AND any 200901 retry reply go through THIS exact
// function, so a retry can never lose phrase protection).
// Returns null for non-classified replies, else:
//   { kind: "expired" | "park" | "soft", status, message, retryAfter?, code? }
function classifyErrorEnvelope(status, headers, text, token, auth, client = null) {
  const payload = parseJsonSafe(text)
  if (status === 401) return { kind: "expired", status: 401, message: "小浣熊登录态已过期，请重新登录" }
  const allowPhrases = !(status >= 200 && status < 300) || hasErrorField(payload)
  const code = riskControl(text, status, allowPhrases)
  if (code) {
    parkAccount(code, auth, token, client)
    const win = parkedWindow(auth, token)
    const retryAfter = win ? Math.max(1, Math.ceil((win.until - Date.now()) / 1000)) : undefined
    return { kind: "park", status: 429, message: riskMessage(auth, token), retryAfter }
  }
  if (isModelServiceDenied(text, payload)) {
    const cool = recordSoftCool("model_denied", auth, token, "", client)
    return { kind: "soft", status: 429, message: cool.message, retryAfter: cool.retryAfter, code: "raccoon_model_service_denied" }
  }
  if (isEdge403(status, headers, text, payload)) {
    const brief = sanitizeVendorText(text, [stripBearer(token)], 120)
    const cool = recordSoftCool("edge_403", auth, token, brief, client)
    return { kind: "soft", status: 429, message: cool.message, retryAfter: cool.retryAfter, code: "raccoon_edge_403" }
  }
  return null
}

// rewrite the `model` field of a NON-STREAM JSON completion (never truncates)
function rewriteJsonModelText(text, model) {
  const obj = parseJsonSafe(text)
  if (obj && typeof obj === "object" && !Array.isArray(obj) && "model" in obj) {
    return JSON.stringify({ ...obj, model })
  }
  return text
}

async function getJSON(url, token, timeoutMs, extraHeaders, deviceId = "", auth = null, client = null) {
  if (parkedWindow(auth, token)) throw new Error(riskMessage(auth, token))
  const headers = { ...clientHeaders(token, "application/json"), ...extraHeaders }
  const once = async () => {
    const res = await fetch(url, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    })
    return { res, text: await res.text().catch(() => "") }
  }
  // NO softCoolWindow local pre-check on read-only account endpoints (P2-9):
  // model-channel cooldowns must not block points/bills reads
  let got = await once()
  let cls = classifyErrorEnvelope(got.res.status, got.res.headers, got.text, token, auth, client)
  if (cls?.kind === "expired") throw expired(cls.message)
  if (cls?.kind === "park") throw new Error(cls.message)
  if (cls?.kind === "soft") throw Object.assign(new Error(cls.message), { softCool: true, retryAfter: cls.retryAfter })
  if (needsIamConfirm(got.text) && stripBearer(token)) {
    await iamConfirm(token, auth, client)
    got = await once()
    cls = classifyErrorEnvelope(got.res.status, got.res.headers, got.text, token, auth, client)
    if (cls?.kind === "expired") throw expired(cls.message)
    if (cls?.kind === "park") throw new Error(cls.message)
    if (cls?.kind === "soft") throw Object.assign(new Error(cls.message), { softCool: true, retryAfter: cls.retryAfter })
  }
  const { res, text } = got
  if (!res.ok) throw new Error(`小浣熊接口返回 HTTP ${res.status}`)
  const payload = parseJsonSafe(text)
  if (!payload || typeof payload !== "object") throw new Error("小浣熊接口返回了无法解析的内容")
  if (typeof payload.code === "number" && payload.code !== 0)
    throw new Error(String(payload.message || `小浣熊接口返回异常 code=${payload.code}`))
  return payload.data ?? payload
}

// ── IAM RaccoonWork 附加服务条款 ────────────────────────────────────────────
const IAM_API = "/api/iam/v1"
const WORK_ACCESS_PATH = `${IAM_API}/products/work/access`
const WORK_CONFIRM_PATH = `${IAM_API}/products/work/agreements/confirm`
const IAM_EXPIRED_CODES = new Set(["AUTH_UNAUTHORIZED", "AUTH_TOKEN_EXPIRED", "TOKEN_EXPIRED", "UNAUTHORIZED"])

function iamCode(payload) {
  const raw = payload && typeof payload === "object" ? payload.code ?? payload.error?.code : null
  return raw == null ? "" : String(raw).trim()
}

function iamExpired(status, code) {
  return status === 401 || IAM_EXPIRED_CODES.has(code)
}

const iamMessage = (payload, fallback = "未知错误") =>
  String((payload && typeof payload === "object" ? payload.message ?? payload.error?.message : null) || fallback)

const WORK_AGREEMENT_FAILED = "自动确认小浣熊 RaccoonWork 附加服务条款失败："
const WORK_AGREEMENT_CACHE_MS = 10 * 60e3
const workAgreedAt = new Map() // token → ms when allowed:true / confirm succeeded
const workInflight = new Map() // token → Promise (single-flight)
const iamInflight = new Map()

function singleFlight(map, key, make) {
  const existing = map.get(key)
  if (existing) return existing
  const p = (async () => make())()
  map.set(key, p)
  p.finally(() => {
    if (map.get(key) === p) map.delete(key)
  }).catch(() => {})
  return p
}

async function ensureWorkAgreement(token, auth = null, client = null) {
  token = stripBearer(token)
  if (!token || !isIamToken(token)) return
  if (Date.now() - (workAgreedAt.get(token) ?? 0) < WORK_AGREEMENT_CACHE_MS) return
  return singleFlight(workInflight, token, () => _ensureWorkAgreement(token, auth, client))
}

async function _ensureWorkAgreement(token, auth, client) {
  const headers = {
    ...accountHeaders(token, "application/json"),
    "Accept-Language": "zh",
    "X-Raccoon-Language": "zh",
  }
  const ask = async (method, path) => {
    const res = await fetch(`${mainOrigin()}${path}`, {
      method,
      headers,
      signal: AbortSignal.timeout(15_000),
    })
    const text = await res.text().catch(() => "")
    const payload = parseJsonSafe(text)
    return { res, text, payload, code: iamCode(payload) }
  }
  const denied = (code) => {
    if (code === "AUTH_ACCOUNT_DISABLED") return new Error("小浣熊账号已被禁用，请联系小浣熊客服")
    parkAccount(code, auth, token, client)
    return new Error(riskMessage(auth, token))
  }
  let got
  try {
    got = await ask("GET", WORK_ACCESS_PATH)
  } catch {
    return
  }
  const { res, text, payload, code } = got
  if (iamExpired(res.status, code)) throw expired("小浣熊登录态已过期，请重新登录")
  if (code === "AUTH_ACCOUNT_DISABLED") throw denied(code)
  const risk = riskControl(text, res.status, !res.ok)
  if (risk) throw denied(risk)
  const ok = res.status >= 200 && res.status < 300 && code === "OK"
  const allowed = payload && typeof payload === "object" ? payload.data?.allowed ?? payload.allowed : undefined
  if (ok && allowed === true) {
    workAgreedAt.set(token, Date.now())
    return
  }
  const needsAgreement = (ok && allowed === false) || code === "AGREEMENT_REQUIRED" || res.status === 403
  if (!needsAgreement) return

  let confirm
  try {
    confirm = await ask("POST", WORK_CONFIRM_PATH)
  } catch {
    return
  }
  if (iamExpired(confirm.res.status, confirm.code)) throw expired("小浣熊登录态已过期，请重新登录")
  if (confirm.code === "AUTH_ACCOUNT_DISABLED") throw denied(confirm.code)
  const risk2 = riskControl(confirm.text, confirm.res.status, !confirm.res.ok)
  if (risk2) throw denied(risk2)
  const confirmed = confirm.res.status >= 200 && confirm.res.status < 300 && confirm.code === "OK"
  if (confirmed) {
    workAgreedAt.set(token, Date.now())
    return
  }
  throw new Error(WORK_AGREEMENT_FAILED + iamMessage(confirm.payload))
}

// iam::confirm (on business code 200901): single-flight per token so concurrent
// balance+setting_info 200901s share ONE /iam/confirm POST.
const IAM_CONFIRM_PATH = "/api/web/auth/v1/iam/confirm"

async function iamConfirm(token, auth = null, client = null) {
  token = stripBearer(token)
  if (!token) return false
  return singleFlight(iamInflight, token, () => _iamConfirm(token, auth, client))
}

async function _iamConfirm(token, auth, client) {
  await ensureWorkAgreement(token, auth, client)
  let res, text
  try {
    res = await fetch(`${mainOrigin()}${IAM_CONFIRM_PATH}`, {
      method: "POST",
      headers: { ...accountHeaders(token, "application/json"), "X-Raccoon-Language": "zh", "Content-Type": "application/json" },
      body: "{}",
      signal: AbortSignal.timeout(15_000),
    })
    text = await res.text().catch(() => "")
  } catch {
    throw new Error("小浣熊 IAM 身份确认失败（/iam/confirm）：网络请求异常或超时")
  }
  const payload = parseJsonSafe(text)
  if (res.status === 401 || iamExpired(res.status, iamCode(payload))) throw expired("小浣熊登录态已过期，请重新登录")
  const risk = riskControl(text, res.status, !res.ok)
  if (risk) {
    parkAccount(risk, auth, token, client)
    throw parked(riskMessage(auth, token))
  }
  const codeNum = Number(payload?.code ?? payload?.error?.code)
  if (res.status >= 200 && res.status < 300 && payload && codeNum === 0) return true
  throw new Error("小浣熊 IAM 身份确认失败（/iam/confirm）：" + iamMessage(payload))
}

// authenticated account JSON call:
//   probe: true -> ensureDevice's user_info probe: 401 is returned raw to caller;
//                  risk 200108/200109 ALWAYS parks & throws `parked`; soft errors
//                  returned raw; on 200901 retry ONLY when iamConfirm succeeded
//                  (failure keeps the ORIGINAL response, per spec).
//   probe: false -> 401 throws expired; risk parks & throws parked; soft errors
//                  throw softCoolError; retryIam controls 200901 retry.
async function authFetchText(url, token, opts = {}, auth = null, client = null) {
  const method = opts.method ?? "GET"
  const body = opts.body
  const probe = opts.probe === true
  const retryIam = opts.retryIam !== false
  const headers = { ...accountHeaders(token, "application/json"), ...(opts.headers ?? {}) }
  if (body !== undefined && !("Content-Type" in headers)) headers["Content-Type"] = "application/json"
  const timeoutMs = opts.timeoutMs ?? 15_000
  const once = async () => {
    const res = await fetch(url, { method, headers, body, signal: AbortSignal.timeout(timeoutMs) })
    const text = await res.text().catch(() => "")
    return { res, text, payload: parseJsonSafe(text) }
  }
  const guardPark = (got) => {
    if (got.res.status === 401 && probe) return
    if (got.res.status === 401) throw expired("小浣熊登录态已过期，请重新登录")
    const allowPhrases = !(got.res.status >= 200 && got.res.status < 300) || hasErrorField(got.payload)
    const risk = riskControl(got.text, got.res.status, allowPhrases)
    if (risk) {
      parkAccount(risk, auth, token, client)
      throw parked(riskMessage(auth, token))
    }
  }
  const guardSoft = (got) => {
    if (isModelServiceDenied(got.text, got.payload)) {
      throw softCoolError(recordSoftCool("model_denied", auth, token, "", client))
    }
    if (isEdge403(got.res.status, got.res.headers, got.text, got.payload)) {
      throw softCoolError(recordSoftCool("edge_403", auth, token, sanitizeVendorText(got.text, [stripBearer(token)], 120), client))
    }
  }

  // unconditional park pre-check (never blocks on softCool here)
  if (parkedWindow(auth, token)) throw parked(riskMessage(auth, token))

  let got = await once()
  guardPark(got)
  if (!probe) guardSoft(got)
  if (retryIam && needsIamConfirm(got.text, got.payload) && stripBearer(token)) {
    if (probe) {
      try {
        const ok = await iamConfirm(token, auth, client)
        if (ok === true) {
          const next = await once()
          guardPark(next)
          return next
        }
      } catch (e) {
        if (e?.parked || e?.signIn) throw e
      }
      return got
    }
    await iamConfirm(token, auth, client)
    got = await once()
    guardPark(got)
    guardSoft(got)
  }
  return got
}

// one renewal of the token pair: refresh rate-limit cooldown is keyed by
// refreshToken (per account), never one shared global flag.
const refreshCooldowns = new Map()
const REFRESH_COOLDOWN_MS = 10 * 60e3
async function renewToken(refreshToken) {
  if (!refreshToken) throw expired("小浣熊登录态已过期且没有 refreshToken，请重新登录")
  const coolUntil = refreshCooldowns.get(refreshToken) ?? 0
  if (Date.now() < coolUntil)
    throw Object.assign(
      new Error(`小浣熊刷新被限流，冷却中（${Math.ceil((coolUntil - Date.now()) / 60e3)} 分钟后重试）`),
      { rateLimited: true },
    )
  const res = await fetch(`${authBase()}/refresh`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ refresh_token: refreshToken }),
    signal: AbortSignal.timeout(30_000),
  })
  if (res.status === 429) {
    refreshCooldowns.set(refreshToken, Date.now() + REFRESH_COOLDOWN_MS)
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
async function fetchProfile(token, auth = null) {
  try {
    // the IAM product agreement is checked first (a no-op for non-IAM
    // tokens); like the profile read, a failure here must not fail the sign-in
    await ensureWorkAgreement(token, auth)
    const { res, payload } = await authFetchText(`${mainOrigin()}${EP_USER_INFO}`, token, { timeoutMs: 15_000 }, auth)
    if (!res.ok) return {}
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
// (agent2api parse_catalog). Every entry carries its thinking metadata
// alongside the magpie model config: the config alone must not leak the
// internal `raccoonThinking` block into p.models, but the capability lookup
// (3.3) still needs it for the account's catalog.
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
      out.push({ ...catalogModel(id, entry), thinking: catalogThinking(entry) })
    }
  }
  return out
}

// one catalog entry as magpie lists a model (agent2api normalize_catalog_entry
// + listing_entry: display_name wins, else the codename in `description` when
// short enough; window sizes live at the top or in `params`). Returns
// { id, config }; thinking metadata lives on the catalog cache entry instead
// (see parseCatalog / catalogThinking) and never in the magpie config.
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
  const config = { name }
  if (resolveReasoning(id, entry, catalogThinking(entry))) config.reasoning = true
  if (Object.keys(limit).length) config.limit = limit
  if (image) config.modalities = { input: ["text", "image"], output: ["text"] }
  if (rate) config.rate = rate
  return { id, config }
}

// the static list the client ships (agent2api 2026-12-08 FALLBACK_MODELS), for
// before the catalog answers. Each entry carries its normalised thinking
// metadata as `raccoonThinking` (config() strips it before the model reaches
// magpie's provider config).
function thinkingLevels(ranks, canDisable) {
  const names = { 1: ["level_1", "Minimal"], 2: ["level_2", "Low"], 3: ["level_3", "Medium"], 4: ["level_4", "High"], 5: ["level_5", "Max"] }
  const levels = ranks.map((r) => ({ value: names[r][0], label: names[r][1] }))
  return { managed: true, supported: true, canDisable, defaultLevel: canDisable ? "off" : "level_1", levels }
}

const FALLBACK_LIST = [
  ["raccoon-090dd3", "Raccoon-Work", 1_000_000, 100_000, true, "x1", false, [1, 2, 3, 4, 5]],
  ["raccoon-19b265", "Raccoon-Work-260817-A", 1_000_000, 100_000, false, "x1", false, [1, 2, 3, 4, 5]],
  ["raccoon-405a1c", "Raccoon-Work-260817-B", 1_000_000, 100_000, false, "x1", false, [1, 2, 3, 4, 5]],
  ["sn-sensenova-6-8-flash", "SenseNova-6.8-Flash", 256_000, 63_999, true, "x0.5", false, [1, 2, 3, 4, 5]],
  ["sn-sensenova-6-8-flash-lite", "SenseNova-6.8-Flash-Lite", 256_000, 63_999, true, "x0.5", true, [1, 2, 4, 5]],
  ["sn-qwen4-max", "Qwen4-Max", 256_000, 63_999, true, "x0.75", true, [1, 3, 5]],
  ["sn-glm-5-3", "GLM-5-3", 1_000_000, 100_000, false, "x0.75", false, [1, 3, 5]],
  ["sn-kimi-k3-1-pro", "Kimi-K3-1-Pro", 1_000_000, 100_000, true, "x1", false, [1, 3, 5]],
  ["sn-glm-5-3-flash", "GLM-5-3-Flash", 1_000_000, 100_000, true, "x0.2", false, [1, 3, 5]],
  ["sn-deepseek-v4-1-flash-1017", "DeepSeek-V4.1-Flash-1017", 1_000_000, 100_000, true, "x0.25", true, [1, 3, 5]],
]
const FALLBACK_MODELS = {}
for (const [id, name, context, output, vision, rate, canDisable, ranks] of FALLBACK_LIST) {
  const m = { name, reasoning: true, limit: { context, output }, rate, raccoonThinking: thinkingLevels(ranks, canDisable) }
  if (vision) m.modalities = { input: ["text", "image"], output: ["text"] }
  if (id === "sn-glm-5-3") m.tool_call = true
  FALLBACK_MODELS[id] = m
}

// magpie's provider models carry model configs only: the internal
// raccoonThinking block is stripped (a fallback model without it — one the
// caller supplied — is passed through as is)
function providerModelConfig(config) {
  if (!config || typeof config !== "object" || !("raccoonThinking" in config)) return config
  const { raccoonThinking: _internal, ...rest } = config
  return rest
}
function registerProviderModels(models) {
  const stripped = new Set()
  for (const id of Object.keys(models)) {
    const cfg = models[id]
    if (cfg && typeof cfg === "object" && "raccoonThinking" in cfg) {
      models[id] = providerModelConfig(cfg)
      stripped.add(id)
    }
  }
  return { models, stripped }
}

// ── thinking levels (raccoon_thinking_level) ────────────────────────────────
// The vendor's 1.2.9+ catalog declares, per model under params.raccoon_thinking,
// which thinking levels it offers (managed models take a top-level
// `raccoon_thinking_level`: off / level_1..level_5). Requests still arrive with
// magpie's native effort fields; this block turns any of them into the one
// level the gateway accepts (or rejects the request locally with a 400).
// Behaviour ported from agent2api wasm/raccoon/src/reasoning.rs.

const LEVEL_NAMES = ["level_1", "level_2", "level_3", "level_4", "level_5"]
const EFFORT_RANK = { fast: 1, minimal: 1, low: 2, medium: 3, high: 4, xhigh: 5, max: 5, ultra: 5 }
// the ranked efforts a legacy low_high model recognises
const RANKED_EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max"]
// the 400 texts the gateway's own validation answers with (kept verbatim so
// the client sees the same message the official client does)
const ERR_BODY_OBJECT = "小浣熊请求体必须是JSON对象"
const ERR_EXTRA_OBJECT = "小浣熊extra_body必须是JSON对象"
const ERR_DIRECT_STRING = "小浣熊 raccoon_thinking_level 必须是字符串。"
const ERR_DIRECT_VALUE = "小浣熊不支持该 raccoon_thinking_level。可用值：off、level_1 到 level_5。"
const ERR_EFFORT_VALUE =
  "小浣熊此模型不支持该思考档位。可用档位：minimal、low、medium、high、xhigh、max、ultra、level_1..level_5；关闭请用 off 或 none。"
const ERR_CONFLICT_LEVEL = "小浣熊请求指定了不同的思考档位，请只保留一个。"
const ERR_CONFLICT_SWITCH = "小浣熊请求中的思考开关相互冲突。"
const ERR_CONFLICT_MODE = "小浣熊请求中的思考开关与档位冲突。"
const ERR_MISSING_MODEL = "小浣熊请求缺少模型名"

const badRequest = (message) => Object.assign(new Error(message), { status: 400 })

// a level token (`level_1`..`level_5`, `level-` also accepted, case
// insensitive) → its rank 1..5, else null
function parseLevelRank(raw) {
  if (typeof raw !== "string") return null
  const text = raw.trim().toLowerCase()
  const m = /^level[-_](\d+)$/.exec(text)
  if (!m) return null
  const n = Number(m[1])
  return n >= 1 && n <= 5 ? n : null
}
const levelName = (rank) => LEVEL_NAMES[Math.max(1, Math.min(5, rank)) - 1]
const isOffWord = (text) => {
  const t = String(text).trim().toLowerCase()
  return t === "off" || t === "none"
}
const effortTargetRank = (text) => EFFORT_RANK[String(text).trim().toLowerCase()] ?? null

// the model id as the capability lookup compares it: the segment after the
// last `/`, trimmed and lowercased
function bareModel(model) {
  const text = String(model ?? "")
  const seg = text.split("/").pop() ?? text
  return seg.trim().toLowerCase()
}
// a model id without its trailing `-p` (the Pro variant shares the family)
const stripProSuffix = (bare) => (bare.endsWith("-p") ? bare.slice(0, -2) : bare)

// the pre-managed thinking protocol of each model family, judged on the base
// bare id (spec §3.3). "" when the model has no known family.
function legacyFamily(model) {
  const base = stripProSuffix(bareModel(model))
  const startsWithAny = (prefixes) => prefixes.some((p) => base.startsWith(p))
  if (base === "sn-deepseek-v4-1-flash-1017") return "named_effort"
  if (startsWithAny(["sn-deepseek-", "deepseek-", "sn-doubao-", "doubao-"])) return "thinking"
  if (startsWithAny(["sn-glm-5-3", "sn-kimi-k3"])) return "low_high"
  if (startsWithAny(["sn-sensenova-", "sn-qwen4-", "raccoon-"])) return "effort"
  return ""
}

// normalise one `params.raccoon_thinking` (or already-normalised
// `raccoonThinking`) block; null when it is malformed — the caller then
// treats the model as carrying no metadata
function parseThinkingMeta(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  const obj = raw
  let managed = true
  if (obj.managed !== undefined) {
    if (typeof obj.managed !== "boolean") return null
    managed = obj.managed
  }
  if (typeof obj.supported !== "boolean") return null
  const canRaw = obj.can_disable !== undefined ? obj.can_disable : obj.canDisable
  if (typeof canRaw !== "boolean") return null
  const canDisable = canRaw
  const levelsRaw = obj.display_levels !== undefined ? obj.display_levels : obj.levels
  if (!Array.isArray(levelsRaw)) return null
  const defaultRaw = obj.default_level !== undefined ? obj.default_level : obj.defaultLevel
  let defaultLevel = null
  if (defaultRaw !== undefined && defaultRaw !== null) {
    if (typeof defaultRaw !== "string") return null
    const text = defaultRaw.trim()
    if (text.toLowerCase() === "off") defaultLevel = "off"
    else {
      const rank = parseLevelRank(text)
      if (rank == null) return null
      defaultLevel = levelName(rank)
    }
  }
  if (!managed) {
    if (obj.supported || canDisable || levelsRaw.length || defaultLevel !== null) return null
    return { managed: false, supported: false, canDisable: false, levels: [] }
  }
  if (!obj.supported) {
    if (!canDisable || levelsRaw.length || (defaultLevel !== null && defaultLevel !== "off")) return null
    return { managed: true, supported: false, canDisable: true, defaultLevel: "off", levels: [] }
  }
  const levels = []
  let lastRank = 0
  for (const item of levelsRaw) {
    if (!item || typeof item !== "object") return null
    const rank = parseLevelRank(item.value)
    if (rank == null) return null
    const label = typeof item.label === "string" ? item.label.trim() : ""
    if (!label) return null
    if (rank <= lastRank) return null
    lastRank = rank
    levels.push({ value: levelName(rank), label })
  }
  if (!levels.length) return null
  const out = { managed: true, supported: true, canDisable, levels }
  if (defaultLevel !== null) out.defaultLevel = defaultLevel
  return out
}

// the normalised thinking metadata of one catalog entry (params.raccoon_thinking
// is the raw catalog field; raccoonThinking is the normalised form the fallback
// table and an already-normalised cache carry); null when absent or invalid
function catalogThinking(entry) {
  const params = entry?.params
  if (params && typeof params === "object") {
    const meta = parseThinkingMeta(params.raccoon_thinking)
    if (meta) return meta
  }
  return parseThinkingMeta(entry?.raccoonThinking)
}

// the magpie `reasoning` flag of one catalog entry: explicit per-entry flags
// first, then the normalised thinking metadata, then the legacy family
function resolveReasoning(id, entry, thinking) {
  const flag = entry?.supports_reasoning !== undefined ? entry.supports_reasoning : entry?.supportThinking
  if (typeof flag === "boolean") return flag
  if (thinking) return thinking.supported
  return legacyFamily(id) !== ""
}

// the thinking metadata entries of the account's current catalog cache
// (from an earlier models() call, or the fallback table's own id matching)
let catalogThinkingProvider = () => null

// capability(model, includeAccount): the normalised thinking metadata of a
// model, looked up in the account's catalog cache (includeAccount) then in the
// FALLBACK_MODELS table — exact bare id first, then the base id with `-p`
// stripped. null when the model is not known.
function capability(model, includeAccount = true) {
  const wanted = bareModel(model)
  if (!wanted) return null
  const wantedBase = stripProSuffix(wanted)
  const find = (entries) => {
    let loose = null
    for (const entry of entries) {
      const meta = entry.thinking ?? null
      if (!meta) continue
      const eb = bareModel(entry.id)
      if (eb === wanted) return meta
      if (!loose && stripProSuffix(eb) === wantedBase) loose = meta
    }
    return loose
  }
  if (includeAccount) {
    const account = catalogThinkingProvider()
    if (account) {
      const hit = find(account)
      if (hit) return hit
    }
  }
  const fallback = Object.keys(FALLBACK_MODELS).map((id) => ({ id, thinking: FALLBACK_MODELS[id].raccoonThinking ?? null }))
  return find(fallback)
}

// pick the level a raw effort rank maps to on a model with these levels: the
// first level whose rank is >= target, else the last one; the plain level_N
// when the model declares no levels
function pickLevelForRank(target, cap) {
  if (cap && cap.levels && cap.levels.length) {
    for (const item of cap.levels) {
      const rank = parseLevelRank(item.value)
      if (rank != null && rank >= target) return item.value
    }
    return cap.levels[cap.levels.length - 1].value
  }
  return levelName(target)
}

// a positive thinking token (`low`, `high`, `level_3`, or a model's own level
// label) → its canonical level value, else null
function resolvePositive(input, cap) {
  const text = String(input).trim()
  if (!text) return null
  const rank = parseLevelRank(text)
  if (rank != null) return levelName(rank)
  if (cap && cap.levels) {
    const found = cap.levels.find((item) => item.label.toLowerCase() === text.toLowerCase())
    if (found) return found.value
  }
  const target = effortTargetRank(text)
  return target != null ? pickLevelForRank(target, cap) : null
}

// a parsed thinking control: { kind: "off" } or { kind: "level", level }
const OFF = { kind: "off" }
const levelOf = (level) => ({ kind: "level", level })
const sameThinking = (a, b) => a && b && a.kind === b.kind && (a.kind === "off" || a.level === b.level)

function parseDirectLevel(raw) {
  if (typeof raw !== "string") throw badRequest(ERR_DIRECT_STRING)
  const text = raw.trim()
  if (text.toLowerCase() === "off") return OFF
  const rank = parseLevelRank(text)
  if (rank != null) return levelOf(levelName(rank))
  throw badRequest(ERR_DIRECT_VALUE)
}

function parseEffortValue(raw, cap) {
  if (typeof raw !== "string") throw badRequest(ERR_EFFORT_VALUE)
  const text = raw.trim()
  if (isOffWord(text)) return OFF
  const resolved = resolvePositive(text, cap)
  if (resolved == null) throw badRequest(ERR_EFFORT_VALUE)
  return levelOf(resolved)
}

// remove `key` from the object and return it (undefined when absent)
function takeKey(obj, key) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return undefined
  if (!(key in obj)) return undefined
  const value = obj[key]
  delete obj[key]
  return value
}

// one container's thinking switch: `thinking` ({type: enabled|disabled}) and
// `enable_thinking` (boolean). Malformed values (non-object / non-boolean) are
// ignored; two contradictory answers in the same container are a 400.
function parseSwitch(thinkingVal, enableVal) {
  let mode
  const merge = (next) => {
    if (mode !== undefined && mode !== next) throw badRequest(ERR_CONFLICT_SWITCH)
    mode = next
  }
  const kind = thinkingVal && typeof thinkingVal === "object" ? thinkingVal.type : undefined
  if (typeof kind === "string") {
    if (kind.toLowerCase() === "enabled") merge(true)
    else if (kind.toLowerCase() === "disabled") merge(false)
  }
  if (typeof enableVal === "boolean") merge(enableVal)
  return mode
}

function resolveFinalLevel(direct, effort, switchMode, cap) {
  const notSupported = cap != null && cap.supported === false
  if (direct) {
    if (direct.kind === "off") return cap && !cap.canDisable ? "level_1" : "off"
    return notSupported ? null : direct.level
  }
  if (effort) {
    if (effort.kind === "off") return cap ? (cap.canDisable ? "off" : "level_1") : null
    return notSupported ? null : effort.level
  }
  if (switchMode !== undefined) {
    if (switchMode) return notSupported ? null : pickLevelForRank(3, cap)
    return cap ? (cap.canDisable ? "off" : "level_1") : null
  }
  return null
}

// the managed path: raccoon_thinking_level (off / level_N) plus every native
// effort/switch field cleaned out of the body
function normalizeManaged(fields, cap) {
  let direct = null
  for (const raw of [takeKey(fields, "raccoon_thinking_level"), takeKey(fields.extra_body, "raccoon_thinking_level")]) {
    if (raw === undefined || raw === null) continue
    const parsed = parseDirectLevel(raw)
    if (direct && !sameThinking(direct, parsed)) throw badRequest(ERR_CONFLICT_LEVEL)
    direct = parsed
  }

  const effortInputs = []
  for (const key of ["reasoning_effort", "reasoningEffort"]) {
    const top = takeKey(fields, key)
    if (top !== undefined && top !== null) effortInputs.push(top)
    const extra = takeKey(fields.extra_body, key)
    if (extra !== undefined && extra !== null) effortInputs.push(extra)
  }
  for (const key of ["reasoning"]) {
    for (const holder of [fields, fields.extra_body]) {
      if (!holder || typeof holder !== "object" || Array.isArray(holder)) continue
      if (!(key in holder)) continue
      const val = holder[key]
      if (val === undefined || val === null) continue
      if (typeof val === "string") effortInputs.push(val)
      else if (typeof val === "object" && !Array.isArray(val) && typeof val.effort === "string") effortInputs.push(val.effort)
    }
  }
  // a `reasoning` carrying the effort (string or object) is a native thinking
  // control: removed after its effort was read, from the top level and from
  // extra_body alike (upstream take_extra removes it wherever it sits)
  if (typeof fields.reasoning === "string" || (fields.reasoning && typeof fields.reasoning === "object" && !Array.isArray(fields.reasoning)))
    delete fields.reasoning
  if (fields.extra_body && typeof fields.extra_body === "object" && !Array.isArray(fields.extra_body))
    delete fields.extra_body.reasoning

  let effort = null
  for (const raw of effortInputs) {
    const parsed = parseEffortValue(raw, cap)
    if (effort && !sameThinking(effort, parsed)) throw badRequest(ERR_CONFLICT_LEVEL)
    effort = parsed
  }

  const topThinking = takeKey(fields, "thinking")
  const extraThinking = takeKey(fields.extra_body, "thinking")
  const topEnable = takeKey(fields, "enable_thinking")
  const extraEnable = takeKey(fields.extra_body, "enable_thinking")
  let switchMode
  for (const candidate of [parseSwitch(topThinking, topEnable), parseSwitch(extraThinking, extraEnable)]) {
    if (candidate === undefined) continue
    if (switchMode !== undefined && switchMode !== candidate) throw badRequest(ERR_CONFLICT_SWITCH)
    switchMode = candidate
  }

  // an extra_body emptied by the cleanup is dropped; other keys (e.g. keep) stay
  if (fields.extra_body && typeof fields.extra_body === "object" && !Array.isArray(fields.extra_body) && Object.keys(fields.extra_body).length === 0)
    delete fields.extra_body

  // an explicit level and an effort level of opposite directions conflict
  if (direct && effort && direct.kind !== effort.kind) throw badRequest(ERR_CONFLICT_MODE)
  const effective = direct ?? effort
  if (switchMode !== undefined && effective) {
    if ((!switchMode && effective.kind === "level") || (switchMode && effective.kind === "off"))
      throw badRequest(ERR_CONFLICT_MODE)
  }

  const finalLevel = resolveFinalLevel(direct, effort, switchMode, cap)
  if (finalLevel != null) fields.raccoon_thinking_level = finalLevel
}

// the legacy path (a managed:false model): keep the native fields the old
// client spoke, with the family's own rewrite rules (spec §3.3 step 5)
function normalizeLegacy(fields, model) {
  if (!("reasoning_effort" in fields)) {
    const alt = takeKey(fields, "reasoningEffort")
    if (alt !== undefined) fields.reasoning_effort = alt
  }
  const family = legacyFamily(model)
  if (family === "thinking") {
    const extra = fields.extra_body && typeof fields.extra_body === "object" && !Array.isArray(fields.extra_body) ? fields.extra_body : null
    const explicit = extra && extra.thinking !== undefined && extra.thinking !== null ? extra.thinking : fields.thinking !== undefined && fields.thinking !== null ? fields.thinking : undefined
    const isOff = typeof fields.reasoning_effort === "string" && isOffWord(fields.reasoning_effort)
    if (explicit !== undefined || isOff) {
      if (!fields.extra_body || typeof fields.extra_body !== "object" || Array.isArray(fields.extra_body)) fields.extra_body = {}
      fields.extra_body.thinking = explicit !== undefined ? explicit : { type: "disabled" }
      delete fields.thinking
      if (isOff) delete fields.reasoning_effort
    }
  } else if (family === "low_high") {
    if (fields.thinking && typeof fields.thinking === "object" && fields.thinking.type === "disabled") {
      delete fields.thinking
      fields.reasoning_effort = "low"
    } else if (typeof fields.reasoning_effort === "string") {
      const text = fields.reasoning_effort.trim().toLowerCase()
      const rank = RANKED_EFFORTS.indexOf(text)
      if (isOffWord(text) || (rank !== -1 && rank <= 1)) fields.reasoning_effort = "low"
      else if (rank !== -1) fields.reasoning_effort = "high"
    }
  }
  // effort / named_effort: no conversion
}

// normalizeThinking(body, model): the chat body as it must reach the gateway.
// Returns a new object; a malformed body/control throws an Error with
// `status: 400` and the gateway's own Chinese message.
function normalizeThinking(body, model) {
  const cap = capability(model, true)
  if (!body || typeof body !== "object" || Array.isArray(body)) throw badRequest(ERR_BODY_OBJECT)
  if (body.extra_body !== undefined && body.extra_body !== null && (typeof body.extra_body !== "object" || Array.isArray(body.extra_body)))
    throw badRequest(ERR_EXTRA_OBJECT)
  const out = structuredClone(body)
  if (cap && !cap.managed) {
    normalizeLegacy(out, model)
    return out
  }
  normalizeManaged(out, cap)
  return out
}

// ── the plugin ─────────────────────────────────────────────────────────────

export async function RaccoonAuthPlugin({ client } = {}) {
  // persisters are explicit `client` arguments (per instance), never module-level
  // single slots that a second plugin instance could overwrite. Keep the
  // latest constructed client only as a fallback for _internal.* direct calls.
  defaultPersisterClient = client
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
  // the thinking capability lookup (normalizeThinking) reads this instance's
  // account catalog first, then the static fallback table
  catalogThinkingProvider = () => catalogCache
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
    try {
      const { res, payload } = await authFetchText(
        `${mainOrigin()}${EP_BIND_DEVICE}`,
        token,
        { method: "POST", body: JSON.stringify(bindBody(deviceId)), headers: { "Content-Type": "application/json" }, timeoutMs: 20_000, retryIam: false },
        auth,
        client,
      )
      if (res.status === 401) throw expired("小浣熊登录态已过期，请重新登录")
      if (!res.ok) return false
      return payload?.code == null || payload.code === 0
    } catch (e) {
      // risk-control / sign-in failures MUST surface (account is parked or out);
      // soft restrictions just skip this bind attempt without failing chat
      if (e?.parked || e?.signIn) throw e
      if (e?.softCool) return false
      return false
    }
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
      // the RaccoonWork product agreement is confirmed before the session
      // probe (a no-op for non-IAM tokens). The catch below decides what
      // surfaces: a park or an expired sign-in still throws, anything else
      // leaves the session alone.
      await ensureWorkAgreement(token, a, client)
      const got = await authFetchText(`${mainOrigin()}${EP_USER_INFO}`, token, { timeoutMs: 15_000, probe: true }, a, client)
      const { res, text } = got
      // a 401 here is not a verdict: the chat call that follows renews the
      // token and retries, and this probe must not short-circuit that
      if (res.status !== 401) {
        const code = riskControl(text, res.status, !res.ok)
        if (code) {
          parkAccount(code, a, token, client)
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
      if (adoptPark(a, client)) throw parked(riskMessage(a))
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
        const answer = parseJsonSafe(text)
        if (hasErrorField(answer) || (answer && typeof answer === "object" && answer.code != null)) {
          const cls = classifyErrorEnvelope(res.status, res.headers, text, auth?.access, auth, client)
          if (cls?.kind === "soft") {
            return new Response(JSON.stringify({ error: { message: cls.message, code: cls.code, status: 429 } }), {
              status: res.status, headers: { "content-type": "application/json" },
            })
          }
        }
        return new Response(rewriteJsonModelText(text, model), { status: res.status, headers: { "content-type": type || "application/json" } })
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
          if (frame.error || frame.code != null || frame.providerCode != null || frame.provider_code != null) {
            const code = riskControl(data, 200, false)
            if (code) parkAccount(code, auth, stripBearer(auth?.access ?? ""), client)
            if (isModelServiceDenied(data, frame)) {
              const cool = recordSoftCool("model_denied", auth, stripBearer(auth?.access ?? ""), "", client)
              return "data: " + JSON.stringify({ error: { message: cool.message, code: "raccoon_model_service_denied", status: 429 } })
            }
          }
          if ("model" in frame) {
            frame.model = model
            return "data: " + JSON.stringify(frame)
          }
        }
      } catch {}
      return text
    }
    let activeReader = null
    const stream = new ReadableStream({
      async start(controller) {
        const reader = res.body.getReader()
        activeReader = reader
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
        if (activeReader) activeReader.cancel().catch(() => {})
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
  // First-login rewards are OUT of check-in by default, matching upstream
  // onboarding.rs ("首次电脑/手机奖励在 onboarding 独立入口，不塞进每日调度")
  // and the 2026-12-27 anti-abuse notice (point-grant hunting via scripted
  // Android headers is a prime target). Set RACCOON_ONBOARDING_ON_CHECKIN=1 to
  // opt desktop's one-time POST grant back into check-in; mobile is only
  // included when RACCOON_MOBILE_LOGIN_GRANT=1 is ALSO set.
  // ── the one-time first-login grants (the onboarding tasks) ────────────────
  const ONBOARDING_TASKS = [
    { key: "desktop_login_grant", title: "首次电脑端登录奖励", path: "/api/web/desktop/v1/login/points/grant", mobile: false },
    { key: "mobile_login_grant", title: "首次手机端登录奖励", path: "/api/web/mobile/v1/login/points/grant", mobile: true },
  ]
  const ONBOARDING_POINTS = 3000
  const envOn = (name) => /^(1|true|yes)$/i.test(String(process.env[name] ?? "").trim())
  const mobileHeaders = { "X-Client-Platform": "app-android", "X-Client-Version": "v1.0.3" }

  const claimOnboarding = async (a, tasks) => {
    const token = stripBearer(a.access)
    const ledger = { ...(a.onboardingGrants ?? {}) }
    let claimed = 0
    let points = 0
    for (const task of tasks) {
      if (ledger[task.key]) continue
      try {
        // upstream onboarding.rs: POST with NO body; desktop uses raccoon-work
        // office identity at the current client version (not v1.0.0)
        const headers = task.mobile ? mobileHeaders : undefined
        const { res, payload } = await authFetchText(
          `${mainOrigin()}${task.path}`,
          token,
          { method: "POST", body: undefined, headers, timeoutMs: 20_000, retryIam: false },
          a,
          client,
        )
        if (!res.ok || !payload || typeof payload !== "object" || (typeof payload.code === "number" && payload.code !== 0)) continue
        const data = payload.data ?? payload
        const granted = data?.granted === true
        const popupPoints = toInt(data?.popup?.points)
        ledger[task.key] = Date.now()
        if (granted) {
          claimed++
          points += popupPoints ?? ONBOARDING_POINTS
        }
      } catch {
        // leave unsettled on failure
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
      // the RaccoonWork product agreement is confirmed before the day is read
      // (a no-op for non-IAM tokens); an expired sign-in still throws, any
      // other failure lands in triggerError and fails the check-in's report
      await ensureWorkAgreement(token, a, client)
      // the web session's own identity: the desktop-windows headers that used
      // to ride here made one web JWT claim to be a desktop client, which is
      // itself the "abnormal call" shape the gateway flags
      setting = await getJSON(`${mainOrigin()}/api/web/office/v3/setting_info`, token, 20_000, undefined, a.deviceId, a, client)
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
    const activeTasks = envOn("RACCOON_ONBOARDING_ON_CHECKIN")
      ? ONBOARDING_TASKS.filter((t) => !t.mobile || envOn("RACCOON_MOBILE_LOGIN_GRANT"))
      : []
    const settingFailed = triggerError != null
    if (!settingFailed && activeTasks.length && !activeTasks.every((t) => a.onboardingGrants?.[t.key])) {
      const { ledger, claimed, points } = await claimOnboarding(a, activeTasks)
      if (JSON.stringify(ledger) !== JSON.stringify(a.onboardingGrants ?? {})) {
        const next = { ...a, onboardingGrants: ledger }
        await client.auth.set({ path: { id: ID }, body: next })
      }
      if (claimed > 0) onboardingMsg = `；新手奖励领取 ${claimed} 项 +${points}`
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
      bills = await getJSON(`${mainOrigin()}/api/web/points/v1/bills?paging.limit=20&paging.offset=0`, token, 25_000, undefined, a.deviceId, a, client)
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
            // the vendor's 1.2.9+ gateway takes thinking levels as one
            // top-level raccoon_thinking_level and filters the native fields;
            // the body is normalised before anything else runs, and an
            // invalid/conflicting control is refused locally (400, no request
            // sent, nothing counted against the throttle windows)
            if (typeof chat?.model !== "string" || !chat.model.trim())
              return errorResponse(400, ERR_MISSING_MODEL)
            let wire
            try {
              wire = JSON.stringify(normalizeThinking(chat, chat.model))
            } catch (e) {
              return errorResponse(e?.status ?? 400, String(e?.message ?? e))
            }
            // local throttle checks are READ-ONLY here (checkChatBudget); each
            // real send() books its own upstream call via recordChatCall
            let preAuth = null
            let preAuthReadOk = false
            try {
              preAuth = await getAuth()
              preAuthReadOk = true
            } catch {}
            if (preAuth?.type === "oauth") {
              if (adoptPark(preAuth, client)) return errorResponse(429, riskMessage(preAuth))
              const soft0 = softCoolWindow(preAuth)
              if (soft0) {
                const info = softCoolMessage(soft0)
                return errorResponse(429, info.message, {
                  retryAfter: info.retryAfter,
                  code: soft0.kind === "edge_403" ? "raccoon_edge_403" : "raccoon_model_service_denied",
                })
              }
              const admission = checkChatBudget(preAuth, wire)
              if (!admission.ok) return errorResponse(429, admission.message, { retryAfter: admission.retryAfter })
            }
            let cred
            try {
              cred = await fresh(getAuth)
            } catch (e) {
              const status = e?.parked || e?.softCool ? 429 : e instanceof SignedOut || e?.signIn === "expired" ? 401 : 502
              let ra = e?.retryAfter
              if (e?.parked && ra == null) {
                const src = preAuth?.access ? preAuth : null
                const win = src ? parkedWindow(src) : null
                if (win) ra = Math.max(1, Math.ceil((win.until - Date.now()) / 1000))
              }
              return errorResponse(status, String(e?.message ?? e), ra != null ? { retryAfter: ra } : {})
            }
            // if preAuth could not be read (or differed), never bypass local throttle:
            // re-check on the fresh account
            if (!preAuthReadOk) {
              const admission = checkChatBudget(cred, wire)
              if (!admission.ok) return errorResponse(429, admission.message, { retryAfter: admission.retryAfter })
            }
            // at most RACCOON_MAX_CONCURRENCY calls are in flight per process
            const release = await chatGate.acquire()
            const send = async () => {
              recordChatCall(cred, wire, stripBearer(cred.access))
              try {
                return await ask(stripBearer(cred.access), wire, init.signal, jwtSub(cred.access))
              } catch (e) {
                return e
              }
            }
            let res = await send()
            if (res instanceof Error) {
              release()
              return errorResponse(502, String(res?.message ?? res))
            }
            // a 401 on a time-wise fresh token: renewed once and asked again
            if (res.status === 401) {
              try {
                await res.body?.cancel().catch(() => {})
                cred = await locked(async () => {
                  const cur = await getAuth()
                  const next = { ...cur, deviceId: cred.deviceId, ...(await renewOf(cur)) }
                  await client.auth.set({ path: { id: ID }, body: next })
                  return next
                })
                res = await send()
                if (res instanceof Error) {
                  release()
                  return errorResponse(502, String(res?.message ?? res))
                }
              } catch (e) {
                release()
                return errorResponse(e instanceof SignedOut || e?.signIn === "expired" ? 401 : 502, String(e?.message ?? e))
              }
            }
            // ONE shared inspector for non-SSE / JSON replies, used on BOTH the
            // first reply and the 200901 retry reply (never slices fullText!)
            const inspectJsonReply = async (r) => {
              const type = r.headers.get("content-type") ?? ""
              const isJson = !r.ok || (/json/i.test(type) && !/event-stream/i.test(type))
              if (!isJson) return { action: "stream" }
              const fullText = await r.text().catch(() => "")
              const cls = classifyErrorEnvelope(r.status, r.headers, fullText, cred.access, cred, client)
              if (cls?.kind === "expired") {
                release()
                return { action: "return", response: errorResponse(401, cls.message) }
              }
              if (cls?.kind === "park") {
                release()
                return { action: "return", response: errorResponse(429, cls.message, { retryAfter: cls.retryAfter }) }
              }
              if (cls?.kind === "soft") {
                release()
                return { action: "return", response: errorResponse(429, cls.message, { retryAfter: cls.retryAfter, code: cls.code }) }
              }
              if (needsIamConfirm(fullText)) return { action: "iam_retry" }
              if (!r.ok) {
                release()
                const brief = sanitizeVendorText(fullText, [stripBearer(cred.access)], 300) || "无错误说明"
                return { action: "return", response: errorResponse(r.status, `小浣熊上游返回 ${r.status}: ${brief}`) }
              }
              release()
              return {
                action: "return",
                response: new Response(rewriteJsonModelText(fullText, chat.model), { status: r.status, headers: { "content-type": type || "application/json" } }),
              }
            }
            const first = await inspectJsonReply(res)
            if (first.action === "return") return first.response
            if (first.action === "stream") return rewriteModel(res, chat.model, cred, release)
            // 200901 on first reply: confirm once and retry once
            try {
              await iamConfirm(cred.access, cred, client)
            } catch (e) {
              release()
              if (e?.signIn === "expired") return errorResponse(401, String(e.message ?? e))
              if (e?.parked) {
                const win = parkedWindow(cred, stripBearer(cred.access))
                const ra = win ? Math.max(1, Math.ceil((win.until - Date.now()) / 1000)) : undefined
                return errorResponse(429, String(e.message ?? e), ra != null ? { retryAfter: ra } : {})
              }
              return errorResponse(502, String(e?.message ?? e))
            }
            res = await send()
            if (res instanceof Error) {
              release()
              return errorResponse(502, String(res?.message ?? res))
            }
            const second = await inspectJsonReply(res)
            if (second.action === "return") return second.response
            if (second.action === "stream") return rewriteModel(res, chat.model, cred, release)
            // still 200901 after one confirm + retry: never loop, never pass error envelope as completion
            release()
            return errorResponse(403, "小浣熊 IAM 身份确认后仍返回 200901，请稍后重试或重新登录", { code: 200901 })
          },
        }
      },
      async usage(getAuth) {
        try {
          const a = await fresh(getAuth)
          const token = stripBearer(a.access)
          const [points, entitlement] = await Promise.all([
            getJSON(`${mainOrigin()}/api/web/points/v1/balance`, token, 20_000, undefined, a.deviceId, a, client),
            getJSON(`${mainOrigin()}/api/web/auth/v1/entitlement_info`, token, 20_000, undefined, a.deviceId, a, client).catch(() => null),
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
      const models = { ...FALLBACK_MODELS, ...(was.models ?? {}) }
      for (const id of Object.keys(models)) models[id] = providerModelConfig(models[id])
      config.provider[ID] = {
        name: NAME,
        npm: "@ai-sdk/openai-compatible",
        api: llmBase(),
        ...was,
        models,
      }
    },
    provider: {
      id: ID,
      async models(p, { auth } = {}) {
        // the static table carries the internal raccoonThinking block; magpie
        // only ever sees plain model configs (strip whatever p.models came in)
        if (p?.models) registerProviderModels(p.models)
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
  catalogThinking,
  parseThinkingMeta,
  resolveReasoning,
  legacyFamily,
  capability,
  normalizeThinking,
  renewToken,
  ensureWorkAgreement,
  iamConfirm,
  isModelServiceDenied,
  isEdge403,
  softCoolWindow,
  recordSoftCool,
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
  checkChatBudget,
  recordChatCall,
  classifyErrorEnvelope,
  estimateTokens,
  throttleSnapshot,
  advanceThrottleForTest: ageChatWindows,
  resetChatGate: () => chatGate.reset(),
  isIamToken,
  parkForTest: (code, auth, token, client) => parkAccount(code, auth, token, client),
  resetRiskControl: () => {
    // a fresh process starts with no parks, no slow-start windows and no
    // throttle history; the records on disk are what a later process adopts
    parkStates.clear()
    slowStates.clear()
    chatCalls.clear()
    chatTokens.clear()
    softParks.clear()
    poolBrakeUntil = 0
    workAgreedAt.clear()
    workInflight.clear()
    iamInflight.clear()
    refreshCooldowns.clear()
    sessions.clear()
    defaultPersisterClient = null
  },
  renewWindow,
  stripBearer,
  toInt,
  beijingToday,
  beijingMidnight,
  dailyClaimOf,
}
