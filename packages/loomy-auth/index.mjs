// magpie-loomy-auth — the Loomy (讯飞) provider plugin for magpie.
//
// Signs in with a Loomy account (SMS, an agent2api import, or a pasted
// session), forwards chat completions to its OpenAI-compatible model
// gateway, lists its models, reads its two point wallets, and presses its
// daily first-login grant (the 每日赠送积分 refresh). Request shapes are
// ported from aimod-cc/agent2api (MIT), providers/loomy, rewritten for
// magpie's plugin API.

import { createHash, createHmac, publicEncrypt, constants as cryptoConstants, randomUUID } from "node:crypto"

// agent2apiAccounts reads the accounts agent2api (aimod-cc) keeps on this
// machine, to import a sign-in from it: nothing is written there. Returns
// null off the Bun host (no import to offer), [] when agent2api has no data,
// else the enabled rows that carry an accessToken.
async function agent2apiAccounts(providerId) {
  let Database
  try {
    ;({ Database } = await import("bun:sqlite"))
  } catch {
    return null // not on the Bun host: no import to offer
  }
  const os = await import("node:os")
  const path = await import("node:path")
  const fs = await import("node:fs")
  const dbPath = process.env.AGENT2API_DB || path.join(os.homedir(), ".agent2api", "agent2api.db")
  if (!fs.existsSync(dbPath)) return []
  let db
  try {
    db = new Database(dbPath, { readonly: true })
    const rows = db.query("SELECT data FROM accounts WHERE provider = ? AND enabled = 1").all(providerId)
    return rows.map((r) => JSON.parse(r.data)).filter((a) => a?.accessToken)
  } catch {
    return []
  } finally {
    try {
      db?.close()
    } catch {}
  }
}

const ID = "loomy"
const NAME = "Loomy（讯飞）"

// the three planes (agent2api endpoints.rs; env-overridable the same way)
const env = (name, fallback) => {
  const v = process.env[name]?.trim()
  return v ? v.replace(/\/+$/, "") : fallback
}
const integrationBase = () => env("LOOMY_POINTS_BASE_URL", "https://loomyad.xunfei.cn")
const workspaceBase = () => env("LOOMY_WORKSPACE_BASE_URL", "https://loomy.xunfei.cn")
const xfyunBase = () => env("LOOMY_XFYUN_BASE_URL", "https://account.xfinfr.com")
// The desktop's identity on model requests is distinct from the older
// loomy-version field the gateway still accepts for compatibility.
const CLIENT_IDENTITY = () => env("LOOMY_CLIENT_IDENTITY", "loomy-desktop/2.0.0")
const CLIENT_KERNEL = () => env("LOOMY_CLIENT_KERNEL", "pi/1.4.0")
const CLIENT_VERSION = () => env("LOOMY_CLIENT_VERSION", "0.9.39")
const accessKeyId = () => env("LOOMY_XFYUN_ACCESS_KEY_ID", "2thryby66wxi53sk")
const accessKeySecret = () => env("LOOMY_XFYUN_ACCESS_KEY_SECRET", "zsak6eadrbawz683wf5r3m2snrwj868r")
const appId = () => env("LOOMY_XFYUN_APP_ID", "GM3LOOMY")
const modelBase = () => `${integrationBase()}/api/v1`

// business codes (agent2api client.rs): 000000 ok; 020002/100002 sign-in gone
const OK = "000000"
// `20002` is the same sign-in-gone signal as `020002` without its leading zero
const AUTH_CODES = new Set(["020002", "100002", "20002"])
// an account the vendor disabled (as opposed to a sign-in that lapsed)
const DISABLED_CODE = "100003"
const DISABLED_WORDS = "账号已被停用"
// out-of-points: HTTP 402, or one of the vendor's own phrases on any status
const BALANCE_WORDS = ["积分余额不足", "积分不足", "余额不足，请获取积分", "请获取积分后再试"]
// content moderation: the vendor's English phrases (they arrive on HTTP 200
// as well as on error statuses)
const CONTENT_BLOCKED_WORDS = ["blocked by security policy", "unapproved channel", "illegal api invocation"]

const REQUEST_TIMEOUT = 20_000

// ── onboarding (the one-time newbie tasks) ────────────────────────────────
// Eight keys worth 10000 points in total; the client's task-registry keys,
// verbatim — an unknown key is refused by the vendor (agent2api
// providers/loomy/onboarding.rs). "Completion" is judged locally by the
// official client; the report carries just {key}, no proof, and the vendor
// credits real points and answers alreadyCompleted=true idempotently.
const ONBOARDING_TASKS = [
  { group: "初识 Loomy", key: "first_message", title: "发送你的第一条消息", points: 500 },
  { group: "初识 Loomy", key: "pick_skill", title: "试试选择一个技能", points: 1000 },
  { group: "初识 Loomy", key: "generate_ppt", title: "生成第一份 PPT", points: 1500 },
  { group: "打造你的专属 Loomy", key: "set_schedule", title: "设置定时任务", points: 1000 },
  { group: "打造你的专属 Loomy", key: "install_skill", title: "在技能广场安装一个技能", points: 1500 },
  { group: "打造你的专属 Loomy", key: "configure_remote", title: "配置远程控制", points: 1000 },
  { group: "遇见你的 AI 搭子", key: "create_soul", title: "创建你的第一个搭子", points: 1500 },
  { group: "遇见你的 AI 搭子", key: "share_soul", title: "把搭子分享给朋友", points: 2000 },
]
const ONBOARDING_TOTAL = ONBOARDING_TASKS.reduce((sum, t) => sum + t.points, 0)

// the client's _makeBase() envelope for the account domain
const makeBase = () => ({
  appid: appId(),
  modelid: "Web",
  version: "1.0.0",
  devid: "web",
  ua: "Loomy|Desktop|Electron|macOS",
  traceid: [...createHash("md5").update(randomUUID()).digest().slice(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join(""),
})

// ── small helpers ──────────────────────────────────────────────────────────

const toNum = (v) => {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : NaN
  return Number.isFinite(n) ? n : null
}
const codeOf = (payload) => String(payload?.code ?? "").trim()
const messageOf = (payload) => String(payload?.desc ?? payload?.message ?? "").trim()
// the SMS code id: the vendor has returned it as `msgid` or `msgId`, under
// `data` or `data.data` — take the first non-empty candidate
const msgidOf = (payload) =>
  [payload?.data?.msgid, payload?.data?.msgId, payload?.data?.data?.msgid, payload?.data?.data?.msgId]
    .map((value) => String(value ?? "").trim())
    .find((value) => value) ?? ""

const beijingDate = (now = Date.now()) => new Date(now + 8 * 3600e3).toISOString().slice(0, 10)
const beijingMidnight = () => Math.floor((Date.now() + 8 * 3600e3) / 86400e3) * 86400e3 + 86400e3 - 8 * 3600e3

class SignedOut extends Error {}
const expired = (message) => Object.assign(new Error(message), { signIn: "expired" })

const errorResponse = (status, message) =>
  new Response(JSON.stringify({ error: { message } }), { status, headers: { "content-type": "application/json" } })

async function bodyText(input, init) {
  const b = init.body ?? (input instanceof Request ? await input.clone().text() : undefined)
  return typeof b === "string" ? b : new TextDecoder().decode(b)
}

// ── the account domain's HMAC-SHA1 signature (agent2api sign.rs, itself a
// copy of the client's electron/xfyun/sign.js). Nine parts, \n-joined; the
// last two (signed headers, canonicalized headers) are always empty here.
// This is client-fingerprint reproduction, not a security boundary.

function escapeSegment(segment) {
  return encodeURIComponent(segment).replace(/[!'()*]/g, (ch) => "%" + ch.charCodeAt(0).toString(16).toUpperCase())
}
function escapedPath(path) {
  let clean = path.startsWith("/") ? path : `/${path}`
  if (clean.length > 1 && clean.endsWith("/")) clean = clean.slice(0, -1)
  return clean.split("/").map(escapeSegment).join("/")
}
function contentMD5(bodyString) {
  if (!bodyString) return ""
  return createHash("md5").update(bodyString).digest("base64")
}
function utcDateString() {
  return new Date().toUTCString()
}
function signHeaders(method, path, bodyString) {
  const md5 = contentMD5(bodyString)
  const date = utcDateString()
  const nonce = randomUUID() // with hyphens, as the client signs it
  const stringToSign = [method.toUpperCase(), escapedPath(path), "", md5, "application/json", date, nonce, "", ""].join("\n")
  const signature = createHmac("sha1", accessKeySecret()).update(stringToSign).digest("base64")
  const headers = {
    Authorization: `account ${accessKeyId()}:${signature}`,
    Date: date,
    Nonce: nonce,
    "Content-Type": "application/json",
  }
  if (md5) headers["Content-MD5"] = md5
  return headers
}

// one signed POST on the account domain (the login chain); the signature
// must cover the exact bytes sent, so the body is serialized once here
async function signedPost(pathname, body) {
  const bodyString = JSON.stringify(body)
  const res = await fetch(xfyunBase() + pathname, {
    method: "POST",
    headers: signHeaders("POST", pathname, bodyString),
    body: bodyString,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT),
  })
  const payload = await res.json().catch(() => null)
  if (!payload) throw new Error(`Loomy 账号接口返回了无法解析的内容（HTTP ${res.status}）`)
  if (!res.ok) throw new Error(`Loomy 账号接口返回 HTTP ${res.status}: ${messageOf(payload)}`)
  return payload
}

// Workspace's envelope differs from the integration gateway: success/data,
// and code names such as UNAUTHENTICATED rather than 000000/020002. The
// caller handles business failures after the response has been read.
const WORKSPACE_AUTH_CODES = new Set([
  ...AUTH_CODES,
  "UNAUTHENTICATED",
  "UNAUTHORIZED",
  "AUTH_UNAUTHORIZED",
  "AUTH_TOKEN_EXPIRED",
  "TOKEN_EXPIRED",
  "SESSION_EXPIRED",
])

async function workspaceRequest(path, session, body) {
  if (!session?.trim()) throw new SignedOut("Loomy 账号缺少 session")
  const res = await fetch(`${workspaceBase()}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      token: session,
      Authorization: `Bearer ${session}`,
      Accept: "application/json",
      "X-Loomy-Client": CLIENT_IDENTITY(),
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT),
  })
  const payload = await res.json().catch(() => null)
  const code = String(payload?.code ?? payload?.error?.code ?? "").trim()
  if (res.status === 401 || res.status === 403 || WORKSPACE_AUTH_CODES.has(code)) throw expired("Loomy 登录态已失效，请重新登录")
  if (!res.ok || !payload || typeof payload !== "object") throw new Error(`Loomy Workspace 接口返回 HTTP ${res.status}`)
  return payload
}

function workspaceFailure(payload) {
  const code = String(payload?.code ?? "").trim()
  const message = String(payload?.error ?? payload?.desc ?? payload?.message ?? "").trim()
  return { code, message }
}

function workspaceSummary(payload) {
  return payload?.success === true && payload.data && typeof payload.data === "object" ? payload.data : null
}

// ── the request identity on Loomy's model gateway ─────────────────────────

function incomingHeaders(input, init) {
  const merged = new Headers(input instanceof Request ? input.headers : undefined)
  new Headers(init?.headers).forEach((value, key) => merged.set(key, value))
  return merged
}

// Keep tracking values printable and bounded; none of them is an auth value.
function trackingHeader(headers, name) {
  const value = headers.get(name)?.trim() ?? ""
  return value && value.length <= 256 && /^[\x21-\x7e]+$/.test(value) ? value : ""
}

function digest(value) {
  return createHash("sha256").update(value).digest("hex")
}

// The device id belongs to the Loomy account, not to this computer or a
// downstream caller. Without an account uid there is no honest stable id to
// send, so the header is omitted instead of sharing a fixed anonymous value.
function deviceId(uid) {
  const clean = String(uid ?? "").trim()
  if (!clean) return ""
  const hex = digest(`loomy-device:${clean}`)
  const variant = ((Number.parseInt(hex[16], 16) & 3) | 8).toString(16)
  return `desktop-${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

function randomTraceparent() {
  return `00-${randomUUID().replaceAll("-", "")}-${randomUUID().replaceAll("-", "").slice(0, 16)}-01`
}

function modelHeaders(session, headers, { image = false, uid = "" } = {}) {
  const affinityInput = trackingHeader(headers, "x-session-affinity")
  let chatId = trackingHeader(headers, "chatid")
  let affinity = affinityInput
  if (!chatId) {
    // magpie normalizes the agent's conversation into X-Magpie-Session. The
    // other names are only fallbacks for direct plugin callers.
    const conversation = trackingHeader(headers, "x-magpie-session")
      || trackingHeader(headers, "x-opencode-session")
      || trackingHeader(headers, "x-session-id")
      || affinityInput
    if (conversation) {
      const hex = digest(conversation)
      chatId = `chat-${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
      if (affinity && affinity !== conversation) affinity = ""
    } else {
      chatId = `chat-${randomUUID()}`
      affinity = ""
    }
  }
  affinity ||= `ses_${digest(chatId).slice(0, 24)}`
  const msgId = trackingHeader(headers, "msgid") || trackingHeader(headers, "x-request-id") || `msg-${randomUUID()}`
  const turnId = trackingHeader(headers, "turnid") || msgId
  const trace = trackingHeader(headers, "traceparent")
  const traceparent = /^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/i.test(trace)
    && !/^00-0{32}-/.test(trace) && !/-[0]{16}-[0-9a-f]{2}$/i.test(trace)
    ? trace.toLowerCase() : randomTraceparent()
  const result = {
    "Content-Type": "application/json;charset=utf-8",
    Accept: image ? "application/json" : "text/event-stream",
    token: session,
    Authorization: `Bearer ${session}`,
    "X-Loomy-Client": CLIENT_IDENTITY(),
    "X-Loomy-Kernel": CLIENT_KERNEL(),
    traceparent,
    ChatId: chatId,
    MsgId: msgId,
    TurnId: turnId,
    "x-session-affinity": affinity,
    InvokeOrigin: "user",
    "X-Loomy-Request-Purpose": image ? "image.generate" : "chat.message",
  }
  if (!image) result["loomy-version"] = CLIENT_VERSION()
  const device = deviceId(uid)
  if (device) result["X-Loomy-Device-ID"] = device
  return result
}

// ── Loomy 2.0 daily workspace grant ───────────────────────────────────────

async function dailyGrant(session) {
  const submit = async (businessDate) => {
    const payload = await workspaceRequest("/api/workspace/points/daily-check-in", session, { businessDate })
    const failure = workspaceFailure(payload)
    const checkin = workspaceSummary(payload)?.dailyCheckIn
    if (checkin?.status === "claimed" && checkin.businessDate === businessDate) {
      const amount = toNum(checkin.amount)
      return { outcome: "claimed", ...(amount == null ? {} : { credit: amount }), message: `每日赠送额度已激活（今日 ${amount ?? "已确认"} 积分）` }
    }
    return { ...failure, failed: true }
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    const payload = await workspaceRequest("/api/workspace/auth/points-summary", session)
    const data = workspaceSummary(payload)
    if (!data) {
      const failure = workspaceFailure(payload)
      return { outcome: "failed", message: `每日签到状态读取失败：${failure.message || failure.code || "上游未返回有效积分摘要"}` }
    }
    const checkin = data.dailyCheckIn
    if (checkin?.status === "claimed") return { outcome: "done", message: "今日已领取每日赠送额度" }
    if (checkin?.status === "inactive") return { outcome: "inactive", message: "今日每日签到活动未开启" }
    if (checkin?.status !== "available") return { outcome: "ineligible", message: `当前每日签到状态不可领取（${checkin?.status ?? "未返回"}）` }
    const businessDate = typeof checkin.businessDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(checkin.businessDate) ? checkin.businessDate : beijingDate()
    const result = await submit(businessDate)
    if (!result.failed) return result
    if (result.code === "DAILY_CHECK_IN_DATE_CHANGED" && attempt === 0) continue
    if (result.code === "FREE_REWARD_VERIFICATION_REQUIRED") return { outcome: "captcha", message: "今日签到需要安全验证，请在 Loomy 客户端内手动领取" }
    if (result.code === "FREE_REWARD_REJECTED") return { outcome: "ineligible", message: result.message || "当前账号暂不满足每日积分领取条件" }
    return { outcome: "failed", message: `每日赠送额度激活失败：${result.message || result.code || "上游未确认领取结果"}` }
  }
  return { outcome: "failed", message: "每日签到业务日期连续变化，请稍后核对" }
}

// one request on the integration gateway with the session's double headers
// (the model and points gateways prefer different header names; the client
// sends both, and so does this)
async function tokenRequest(method, path, session, body, { signal } = {}) {
  if (!session?.trim()) throw new SignedOut("Loomy 账号缺少 session")
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT)
  const init = {
    method,
    headers: { token: session, Authorization: `Bearer ${session}` },
    signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
  }
  if (body !== undefined) {
    init.headers["Content-Type"] = "application/json"
    init.body = JSON.stringify(body)
  }
  const res = await fetch(integrationBase() + path, init)
  if (res.status === 401 || res.status === 403) throw expired("Loomy 登录态已失效，请重新登录")
  const payload = await res.json().catch(() => null)
  if (!res.ok) throw new Error(`Loomy 接口返回 HTTP ${res.status}`)
  if (!payload) throw new Error("Loomy 接口返回了无法解析的内容")
  return payload
}

// what a refused request means: "auth" (sign-in gone), "disabled" (account
// closed by the vendor), "balance", "rate", "content", or null when the
// refusal is none of these. The classification uses the signals the vendor
// is known to send: HTTP 402, the disabled-account code or phrase, the
// balance phrases, and the content-policy phrases.
function classifyFailure(status, payload) {
  const message = messageOf(payload)
  if (status === 401 || AUTH_CODES.has(codeOf(payload))) return "auth"
  if (codeOf(payload) === DISABLED_CODE || message.includes(DISABLED_WORDS)) return "disabled"
  if (status === 402 || BALANCE_WORDS.some((words) => message.includes(words))) return "balance"
  if (status === 429) return "rate"
  if (CONTENT_BLOCKED_WORDS.some((words) => message.toLowerCase().includes(words))) return "content"
  return null
}

// image generation/editing: the same gateway and the same double auth
// headers as chat; the request and the answer are OpenAI-shaped and pass
// through unchanged
async function imagesRequest(body, session, init, auth, headers) {
  const res = await fetch(`${modelBase()}/images/generations`, {
    method: "POST",
    headers: modelHeaders(session, headers, { image: true, uid: auth?.userId }),
    body: JSON.stringify(body),
    signal: init?.signal,
  })
  if (res.status === 401 || res.status === 403) return errorResponse(401, "Loomy 登录态已失效，请重新登录")
  return res
}

// ── password sign-in ───────────────────────────────────────────────────────

// the vendor's account domain hands out an RSA public key per login and the
// password is encrypted with it (PKCS#1 v1.5) before it leaves this process.
// The password itself is never stored.
async function passwordLogin(loginId, password) {
  const keyPayload = await signedPost("/login/account/getPuKey", { base: makeBase() })
  if (codeOf(keyPayload) !== OK) return { type: "failed", error: `登录失败：${messageOf(keyPayload) || `code=${codeOf(keyPayload)}`}` }
  const pukey = String(keyPayload?.data?.pukey ?? "").trim()
  const rcode = String(keyPayload?.data?.rcode ?? "").trim()
  if (!pukey || !rcode) return { type: "failed", error: "登录失败：上游没有返回登录公钥" }
  let encrypted
  try {
    // the vendor publishes the key as base64 DER (SubjectPublicKeyInfo);
    // Node wants it wrapped in a PEM header before it will load it
    const der = Buffer.from(pukey, "base64")
    const pem = `-----BEGIN PUBLIC KEY-----\n${der.toString("base64").match(/.{1,64}/g).join("\n")}\n-----END PUBLIC KEY-----`
    encrypted = publicEncrypt({ key: pem, padding: cryptoConstants.RSA_PKCS1_PADDING }, Buffer.from(password, "utf8")).toString("base64")
  } catch {
    return { type: "failed", error: "登录失败：上游返回的登录公钥无法使用" }
  }
  const answer = await signedPost("/login/account/byPwd", {
    base: makeBase(),
    param: { loginid: loginId, password: encrypted, rcode, type: 1, expire: 1209600 },
  })
  if (AUTH_CODES.has(codeOf(answer))) return { type: "failed", error: "登录失败：登录态已失效，请重试" }
  if (codeOf(answer) !== OK) return { type: "failed", error: `登录失败：${messageOf(answer) || `code=${codeOf(answer)}`}` }
  const session = String(answer?.data?.session ?? "").trim()
  if (!session) return { type: "failed", error: "登录成功但上游没有返回 session" }
  return {
    type: "success",
    refresh: "",
    access: session,
    expires: 0,
    accountId: loginId,
    userId: String(answer?.data?.userid ?? ""),
    source: "password",
  }
}


// the phone number as the client normalizes it (agent2api login.rs)
function normalizePhone(raw) {
  const trimmed = String(raw ?? "").replace(/[\s-]/g, "")
  let digits = trimmed.replace(/^\+86/, "")
  if (digits.length === 13 && digits.startsWith("86")) digits = digits.slice(2)
  if (/^1[3-9]\d{9}$/.test(digits)) return digits
  return null
}

// ── chat body adaptation ───────────────────────────────────────────────────

// the thinking levels Loomy's client offers are low/medium/high; a wider
// level the agent asked is folded into them, off/none and unknowns are left
// off (agent2api mod.rs reasoning_patch)
function foldReasoning(body) {
  let changed = false
  const of = (v) => {
    if (v === "minimal" || v === "low") return "low"
    if (v === "medium") return "medium"
    if (v === "high" || v === "max") return "high"
    return null
  }
  if (typeof body.reasoning_effort === "string") {
    const folded = of(body.reasoning_effort)
    if (folded !== body.reasoning_effort) {
      if (folded) body.reasoning_effort = folded
      else delete body.reasoning_effort
      changed = true
    }
  }
  if (body.reasoning && typeof body.reasoning === "object" && typeof body.reasoning.effort === "string") {
    const folded = of(body.reasoning.effort)
    if (folded !== body.reasoning.effort) {
      if (folded) body.reasoning.effort = folded
      else delete body.reasoning.effort
      changed = true
    }
  }
  return changed
}

// deepseek models on Loomy read images only as <image_base64> markers, not
// OpenAI image_url parts; data-URI images are turned into the marker and
// merged into the text before them (agent2api images.rs)
function prefersTagFormat(model) {
  return String(model ?? "").toLowerCase().includes("deepseek")
}
function toTagText(part) {
  const kind = String(part?.type ?? "").trim().toLowerCase()
  if (kind !== "image_url" && kind !== "input_image") return null
  const url = typeof part.image_url === "string" ? part.image_url : part.image_url?.url
  if (typeof url !== "string" || !url.startsWith("data:")) return null
  return `<image_base64>${url}</image_base64>`
}
function rewriteImagesToTags(body) {
  let converted = 0
  for (const message of body.messages ?? []) {
    if (!Array.isArray(message.content)) continue
    for (let i = message.content.length - 1; i >= 0; i--) {
      const tag = toTagText(message.content[i])
      if (!tag) continue
      message.content.splice(i, 1)
      const prev = i > 0 && message.content[i - 1]?.type === "text" ? message.content[i - 1] : null
      if (prev) prev.text += `\n${tag}`
      else if (message.content[i]?.type === "text") message.content[i].text = `${tag}\n${message.content[i].text}`
      else message.content.splice(i, 0, { type: "text", text: tag })
      converted++
    }
  }
  return converted
}

// the vendor's /models: OpenAI-shaped entries whose capabilities say what a
// model does, and whose display name ends in its point rate "(x3.0)"
// (agent2api models.rs)
function splitRateSuffix(name) {
  const trimmed = String(name ?? "").trimEnd()
  for (const [close, open] of [
    [")", "("],
    ["）", "（"],
  ]) {
    if (!trimmed.endsWith(close)) continue
    const body = trimmed.slice(0, -1)
    const at = body.lastIndexOf(open)
    if (at < 0) continue
    const inner = body.slice(at + 1).trim()
    if (!/^x\d+(\.\d+)?$/i.test(inner)) return { name: trimmed, rate: undefined }
    const bare = body.slice(0, at).trimEnd()
    return { name: bare || trimmed, rate: inner.toLowerCase() }
  }
  return { name: trimmed, rate: undefined }
}
// A video input on a chat model (GLM, Qwen) is not a video-generation
// capability. Loomy marks Seedance as type=chat too, so output_modalities is
// the decisive field in the real catalog.
function outputModalities(entry) {
  const values = entry?.output_modalities ?? entry?.capabilities?.output_modalities
  return Array.isArray(values) ? values.filter((v) => typeof v === "string").map((v) => v.trim().toLowerCase()) : []
}

function isVideoModelId(id) {
  const lower = String(id ?? "").trim().toLowerCase()
  return lower === "seedance" || /^(?:seedance[-._]|.*[-._/]seedance)/.test(lower)
}

function isVideoGeneration(entry) {
  const videoKind = (value) => typeof value === "string" && ["video", "video_generation", "video-generation", "text2video", "image2video", "t2v", "i2v"].includes(value.trim().toLowerCase())
  const protocol = String(entry?.protocol ?? "").trim().toLowerCase()
  return ["type", "kind", "model_type", "category"].some((key) => videoKind(entry?.[key]))
    || outputModalities(entry).includes("video")
    || entry?.video_generation === true
    || entry?.supports_video_generation === true
    || entry?.capabilities?.video_generation === true
    || ["video", "video_generation", "video-generation"].includes(protocol)
    || protocol.startsWith("video/") || protocol.startsWith("video_")
    || isVideoModelId(entry?.id)
}

const videoModelIds = new Set()
const knownModelIds = new Set()
let catalogCheckedAt = 0
let catalogProbe = null
const CATALOG_TTL = 10 * 60_000

// Keep every id the directory listed, and separately the video models it
// identified by type/output/protocol (not only a seedance-shaped id).
function rememberCatalog(entries) {
  if (!Array.isArray(entries)) return
  for (const entry of entries) {
    const id = typeof entry?.id === "string" ? entry.id.trim().toLowerCase() : ""
    if (!id) continue
    knownModelIds.add(id)
    if (isVideoGeneration(entry)) videoModelIds.add(id)
  }
}

// The host normally calls provider.models before forwarding, but a fresh
// process can receive a direct call first. Upstream refreshes a missing
// catalog in that case; do the same (with a TTL so an unknown custom model
// does not fetch on every turn). Only a successful read starts the TTL.
async function identifyVideoModel(session, model, signal) {
  if (isVideoModel(model)) return true
  const lower = String(model ?? "").trim().toLowerCase()
  if (!lower || knownModelIds.has(lower) || Date.now() - catalogCheckedAt < CATALOG_TTL) return false
  if (!catalogProbe) {
    catalogProbe = (async () => {
      const payload = await tokenRequest("GET", "/api/v1/models", session, undefined, { signal })
      const code = codeOf(payload)
      if (code && code !== OK) throw new Error(messageOf(payload) || `code=${code}`)
      catalogCheckedAt = Date.now()
      rememberCatalog(payload?.data)
    })().finally(() => {
      catalogProbe = null
    })
  }
  try {
    await catalogProbe
  } catch {
    return false
  }
  return isVideoModel(model)
}

function isVideoModel(id) {
  const lower = String(id ?? "").trim().toLowerCase()
  return isVideoModelId(lower) || videoModelIds.has(lower)
}

function stripStaleVideoModels(models) {
  if (!models || typeof models !== "object") return models
  for (const id of Object.keys(models)) {
    if (isVideoModel(id)) delete models[id]
  }
  return models
}

function videoUnsupported() {
  return new Response(JSON.stringify({ error: { message: "Loomy 视频生成模型暂不支持；当前仅支持对话与图片生成/编辑模型", code: "video_generation_unsupported" } }), { status: 400, headers: { "content-type": "application/json" } })
}

function catalogModel(entry) {
  const id = String(entry?.id ?? "").trim()
  if (!id) return null
  const caps = entry?.capabilities ?? {}
  const { name, rate } = splitRateSuffix(entry?.name ?? entry?.display_name ?? id)
  const config = { name: name || id }
  const limit = {}
  const context = toNum(entry?.context_window ?? entry?.context_length ?? entry?.limit?.context)
  const output = toNum(entry?.max_tokens ?? entry?.max_output_tokens ?? entry?.limit?.output)
  if (context != null) limit.context = context
  if (output != null) limit.output = output
  if (Object.keys(limit).length) config.limit = limit
  if (caps.reasoning) config.reasoning = true
  if (caps.function_calling) config.tool_call = true
  const input = Array.isArray(caps.input_modalities) ? caps.input_modalities.filter((v) => ["text", "image", "video", "audio", "pdf"].includes(v)) : []
  if (caps.vision || input.length > 1) config.modalities = { input: input.length ? input : ["text", "image"], output: ["text"] }
  if (rate) config.rate = rate
  return { id, config }
}

// ── the plugin ─────────────────────────────────────────────────────────────

export async function LoomyAuthPlugin({ client } = {}) {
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
        instructions: "读取本机 agent2api 的 Loomy 登录态（只读，不写回）。",
        method: "auto",
        callback: async () => {
          const acct = importable.length === 1 ? importable[0] : importable.find((a) => a.id === inputs?.which)
          if (!acct) return { type: "failed", error: "没有匹配的 agent2api 账号" }
          return {
            type: "success",
            refresh: "",
            access: String(acct.accessToken ?? "").trim(),
            expires: 0,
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
    label: "短信验证码登录（SMS sign-in）",
    prompts: [{ type: "text", key: "phone", message: "手机号（中国大陆 11 位）", validate: (v) => (normalizePhone(v) ? undefined : "请填写 11 位中国大陆手机号") }],
    authorize: async (inputs) => {
      const phone = normalizePhone(inputs?.phone)
      if (!phone) return { type: "failed", error: "请填写 11 位中国大陆手机号" }
      // send the code now; the code the user pastes next completes it
      let msgid
      try {
        const sent = await signedPost("/login/phone/sendMsgCode", { base: makeBase(), param: { ccode: "86", phone, expire: 300 } })
        if (codeOf(sent) !== OK) return { type: "failed", error: `验证码发送失败：${messageOf(sent) || `code=${codeOf(sent)}`}` }
        msgid = msgidOf(sent)
        if (!msgid) return { type: "failed", error: "验证码发送成功但上游没有返回 msgid" }
      } catch (e) {
        return { type: "failed", error: String(e?.message ?? e) }
      }
      return {
        url: "",
        instructions: `验证码已发送到 ${phone.slice(0, 3)}****${phone.slice(-4)}，请输入收到的 6 位验证码。`,
        method: "code",
        callback: async (code) => {
          const mcode = String(code ?? "").trim()
          if (!/^\d{6}$/.test(mcode)) return { type: "failed", error: "请输入 6 位数字验证码" }
          try {
            const answer = await signedPost("/login/phone/checkCode", {
              base: makeBase(),
              param: { ccode: "86", phone, mcode, msgid, expire: 1209600 },
            })
            if (AUTH_CODES.has(codeOf(answer)))
              return { type: "failed", error: "登录失败：登录态已失效，请重新获取验证码" }
            if (codeOf(answer) !== OK) return { type: "failed", error: `登录失败：${messageOf(answer) || `code=${codeOf(answer)}`}` }
            const session = String(answer?.data?.session ?? "").trim()
            if (!session) return { type: "failed", error: "登录成功但上游没有返回 session" }
            return {
              type: "success",
              refresh: "",
              access: session,
              // no refresh token and no disclosed session lifetime — the
              // checkCode call's `expire: 1209600` is the SMS code's window,
              // not the session's. A session issued 2026-10-30 was still
              // answering 000000 on 2026-11-17, so any client-side clock (the
              // old +14d guess) just lapsed live accounts; expiry stays 0 and
              // the upstream's 401 is the only death signal (catpaw's pattern
              // for refresh-less sessions)
              expires: 0,
              accountId: `${phone.slice(0, 3)}****${phone.slice(-4)}`,
              userId: String(answer?.data?.userid ?? ""),
              source: "sms",
            }
          } catch (e) {
            return { type: "failed", error: String(e?.message ?? e) }
          }
        },
      }
    },
  })
  methods.push({
    type: "oauth",
    label: "手动粘贴 session（Paste token）",
    prompts: [{ type: "text", key: "session", message: "session（token 头的值）", validate: (v) => (v && v.trim() ? undefined : "必填") }],
    authorize: async (inputs) => {
      const session = String(inputs?.session ?? "").trim()
      if (!session) return { type: "failed", error: "session 必填" }
      return { type: "success", refresh: "", access: session, expires: 0, accountId: "手动粘贴", source: "manual" }
    },
  })
  methods.push({
    type: "oauth",
    label: "账号密码登录（Password sign-in）",
    prompts: [
      { type: "text", key: "loginId", message: "登录账号（手机号或用户名）", validate: (v) => (v && String(v).trim() ? undefined : "必填") },
      { type: "text", key: "password", message: "密码（加密传输，不保存）", validate: (v) => (v ? undefined : "必填") },
    ],
    authorize: async (inputs) => {
      const loginId = String(inputs?.loginId ?? "").trim()
      const password = String(inputs?.password ?? "")
      if (!loginId || !password) return { type: "failed", error: "请填写登录账号和密码" }
      try {
        return await passwordLogin(loginId, password)
      } catch (e) {
        return { type: "failed", error: String(e?.message ?? e) }
      }
    },
  })

  return {
    auth: {
      provider: ID,
      // Loomy has no renewal: the session lifetime is not disclosed by the
      // vendor (the old 14-day guess was wrong), and its end is refreshed only
      // by signing in again (SMS or import)
      async loader(getAuth) {
        const a = await getAuth()
        if (a?.type !== "oauth") return {}
        return {
          baseURL: modelBase(),
          apiKey: "loomy",
          async fetch(input, init = {}) {
            const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
            const pathname = new URL(url).pathname
            const isImages = /\/images\/generations$/.test(pathname)
            if (!/\/chat\/completions$/.test(pathname) && !isImages)
              return errorResponse(404, "only chat completions and image generation are served")
            let chat
            try {
              chat = JSON.parse(await bodyText(input, init))
            } catch {
              return errorResponse(400, "a request that isn't JSON")
            }
            const session = (await getAuth())?.access ?? a.access
            if (!session) return errorResponse(401, "Loomy 登录态缺失，请重新登录")
            if (await identifyVideoModel(session, chat.model, init.signal)) return videoUnsupported()
            const headers = incomingHeaders(input, init)
            if (isImages) return imagesRequest(chat, session, init, a, headers)

            // the body as Loomy's own client writes it: reasoning folded to
            // its three levels, and deepseek's images as base64 markers
            try {
              foldReasoning(chat)
              if (prefersTagFormat(chat.model)) rewriteImagesToTags(chat)
            } catch {}
            let res
            try {
              res = await fetch(`${modelBase()}/chat/completions`, {
                method: "POST",
                headers: modelHeaders(session, headers, { uid: a.userId }),
                body: JSON.stringify(chat),
                signal: init.signal,
              })
            } catch (e) {
              return errorResponse(502, e?.message ?? String(e))
            }
            if (res.status === 401 || res.status === 403) return errorResponse(401, "Loomy 登录态已失效，请重新登录")
            if (!res.ok)
              return errorResponse(res.status, `Loomy 上游返回 ${res.status}: ${(await res.text().catch(() => "")).slice(0, 4096) || "无错误说明"}`)
            // a non-stream answer may carry a body-level failure on HTTP 200:
            // report it with the status it means instead of a broken 200
            if (!chat.stream) {
              const payload = await res.json().catch(() => null)
              const failure = classifyFailure(res.status, payload)
              if (failure) {
                const status = { auth: 401, disabled: 403, balance: 402, rate: 429, content: res.status >= 400 ? res.status : 400 }[failure]
                return errorResponse(status, `Loomy 上游拒绝（${failure}）：${messageOf(payload) || `code=${codeOf(payload)}`}`)
              }
              // a JSON body that is not a chat answer is a business failure
              // even on HTTP 200
              if (payload && !payload.choices && !payload.error) return errorResponse(502, `Loomy 上游返回了非对话内容：${messageOf(payload) || `code=${codeOf(payload)}`}`)
              return new Response(JSON.stringify(payload), { status: res.status, headers: res.headers })
            }
            // the answer streams through as it came (OpenAI-shaped)
            return res
          },
        }
      },

      async usage(getAuth) {
        try {
          const a = await getAuth()
          if (a?.type !== "oauth") return { error: "not signed in", signIn: "kept" }
          const payload = await tokenRequest("GET", "/api/v2/points/records?pageNo=1&pageSize=1&direction=debit&granularity=chat", a.access)
          const code = codeOf(payload)
          if (AUTH_CODES.has(code)) return { error: "Loomy 登录态已失效，请重新登录", signIn: "expired" }
          if (code !== OK) return { error: `积分查询失败：${messageOf(payload) || `code=${code}`}` }
          const data = payload?.data?.data ?? payload?.data ?? {}
          const daily = toNum(data.dailyBalance) ?? 0
          const permanent = toNum(data.balance) ?? 0
          // the daily wallet from the vendor's own numbers: spent is
          // dailyLimitPoints - dailyRemainingPoints. When the pair is absent
          // the wallet is an amount with no limit — a made-up limit would
          // always read as full
          const dailyLimit = toNum(data.dailyLimitPoints)
          const dailyRemaining = toNum(data.dailyRemainingPoints)
          const dailyWallet =
            dailyLimit != null && dailyRemaining != null
              ? { name: "每日赠送积分", used: Math.max(0, dailyLimit - dailyRemaining), amount: dailyRemaining, limit: dailyLimit, unit: "credits", resetsAt: beijingMidnight(), span: 86400 }
              : { name: "每日赠送积分", used: 0, display: `${daily} credits`, aside: true }
          const windows = [
            dailyWallet,
            { name: "永久积分", used: 0, display: `${permanent} credits`, aside: true },
          ]
          // no `signIn` on a clean read: that absence is how magpie takes an
          // expired mark back off the account (Loomy has no renewal, so a
          // "kept" here would leave a transient 401's lapse on forever)
          return { plan: NAME, user: a.name || a.accountId, windows }
        } catch (e) {
          return { error: String(e?.message ?? e), signIn: e?.signIn === "expired" ? "expired" : "kept" }
        }
      },
      // Loomy 2.0's daily grant is an explicit workspace check-in, not the
      // legacy first-login profile initialization. Read the status first so
      // a repeated daily run does not submit a second grant. The one-time
      // newbie tasks still ride along after a successful/eligible daily
      // result, once per account.
      async checkin(getAuth) {
        const a = await getAuth()
        if (a?.type !== "oauth" || !a.access) throw new SignedOut("Loomy：未登录")
        let grant
        try {
          grant = await dailyGrant(a.access)
        } catch (e) {
          if (e?.signIn === "expired" || e instanceof SignedOut) throw expired("Loomy 登录态已失效，无法领取每日积分（请重新登录）")
          return { outcome: "failed", message: `每日积分领取失败：${e?.message ?? e}` }
        }
        const dailyMsg = grant.message
        if (grant.outcome === "claimed") {
          // The POST response is the claim verdict; this second read verifies
          // that the wallet actually changed, instead of reporting a balance
          // returned by a legacy no-op as a new grant.
          try {
            const summary = await workspaceRequest("/api/workspace/auth/points-summary", a.access)
            const data = workspaceSummary(summary)
            const daily = toNum(data?.daily)
            if (data?.dailyCheckIn?.status === "claimed" && daily != null) grant.message = `每日赠送额度已激活（当前每日余额 ${daily}）`
          } catch (e) {
            if (e?.signIn === "expired") throw e
            // The claim is already confirmed. A failed display-only refresh must
            // not submit it again or turn it into an unconfirmed new grant.
          }
        }
        if (grant.outcome === "failed" || grant.outcome === "captcha") return grant

        // the newbie tasks, once per account
        if (a.onboardingSettled) return grant
        let claimed = 0
        let claimedPoints = 0
        let scanError = null
        try {
          const table = await tokenRequest("GET", "/api/v1/onboarding/tasks", a.access)
          if (codeOf(table) !== OK) throw new Error(messageOf(table) || `code=${codeOf(table)}`)
          const done = table?.data?.tasks ?? {}
          for (const task of ONBOARDING_TASKS) {
            if (done[task.key]) continue
            const answer = await tokenRequest("POST", "/api/v1/onboarding/tasks/complete", a.access, { key: task.key })
            if (codeOf(answer) === OK) {
              claimed++
              claimedPoints += task.points
            }
            // a single key failing (unknown key, vendor change) doesn't stop
            // the rest; the next check-in re-runs the scan
          }
        } catch (e) {
          if (e?.signIn === "expired" || e instanceof SignedOut) throw e
          scanError = e?.message ?? String(e)
        }
        // the vendor's alreadyCompleted lands as code OK too, so a fully
        // claimed table still scans clean next time — but once every key is
        // done upstream, this pass settles the account forever
        if (claimed > 0 || !scanError) {
          try {
            const table = await tokenRequest("GET", "/api/v1/onboarding/tasks", a.access)
            if (codeOf(table) === OK) {
              const done = table?.data?.tasks ?? {}
              const missing = ONBOARDING_TASKS.filter((t) => !done[t.key])
              if (missing.length === 0) await client.auth.set({ path: { id: ID }, body: { ...a, onboardingSettled: true } })
            }
          } catch {}
        }
        const dailyCredit = toNum(grant.credit)
        if (scanError) return { ...grant, message: `${dailyMsg}；新手任务扫描失败：${scanError}` }
        if (claimed > 0) return { ...grant, credit: (dailyCredit ?? 0) + claimedPoints, message: `${dailyMsg}；新手任务领取 ${claimed} 项 +${claimedPoints} 积分` }
        return { ...grant, message: `${dailyMsg}${a.onboardingSettled ? "" : "；新手任务均已领取"}` }
      },
      methods,
    },
    async config(config) {
      config.provider ??= {}
      const was = config.provider[ID] ?? {}
      // no static list: Loomy's model gateway has no shipped fallback
      // (agent2api models.rs), so the models hook fills it once signed in
      config.provider[ID] = {
        name: NAME,
        npm: "@ai-sdk/openai-compatible",
        api: modelBase(),
        ...was,
        models: { ...(was.models ?? {}) },
      }
    },
    provider: {
      id: ID,
      async models(p, { auth } = {}) {
        if (auth?.type !== "oauth" || !auth.access) return p.models
        try {
          const payload = await tokenRequest("GET", "/api/v1/models", auth.access)
          if (codeOf(payload) && codeOf(payload) !== OK) return p.models
          const entries = Array.isArray(payload?.data) ? payload.data : []
          catalogCheckedAt = Date.now()
          rememberCatalog(entries)
          for (const entry of entries) {
            if (isVideoGeneration(entry)) continue
            const m = catalogModel(entry)
            if (!m) continue
            p.models[m.id] = m.config
          }
          // magpie hands back the previous catalog as p.models. Remove only
          // the video ids this provider knows; leave host-defined models.
          stripStaleVideoModels(p.models)
          return p.models
        } catch {
          return p.models
        }
      },
    },
  }
}

// for tests
export const _internal = {
  ID,
  NAME,
  ONBOARDING_TASKS,
  ONBOARDING_TOTAL,
  signHeaders,
  escapedPath,
  contentMD5,
  foldReasoning,
  prefersTagFormat,
  rewriteImagesToTags,
  splitRateSuffix,
  catalogModel,
  deviceId,
  isVideoGeneration,
  modelHeaders,
  dailyGrant,
  resetCatalogForTests() {
    videoModelIds.clear()
    knownModelIds.clear()
    catalogCheckedAt = 0
  },
  normalizePhone,
  makeBase,
  agent2apiAccounts,
  toNum,
  beijingMidnight,
}
