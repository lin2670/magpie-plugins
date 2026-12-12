// magpie-catpaw-auth — the 妙手 (CatPaw, Meituan) provider plugin for magpie.
//
// Signs in with the CatPaw desktop client's saved credentials, then runs each
// chat completion through its conversation protocol: round → event(running)
// → turn(SSE). The SSE frames are cumulative, so each is diffed against the
// last to make OpenAI deltas. v1 is the verified simple chain ported from
// catpaw-proxy.mjs (2026-10-09); conversation reuse and tool continuation
// are phase 2 (see the repo's ADR-0003).

import { converse, UpstreamError } from "./conversation.mjs"
import { createRegistry } from "./registry.mjs"
import { RequestError } from "./shape.mjs"

const ID = "catpaw"
const NAME = "妙手 CatPaw"

const ORIGIN = "https://ai.catpaw.meituan.com"

// the credit balance endpoint. A different host *and* a different auth header
// from the conversation gateway: it takes `X-Auth-Token` and rejects
// `X-Passport-Token` / `Cookie` / `Authorization` with 401 code 4010 (see
// usage() — sending the cookie here marks the account signed out).
const balanceUrl = () => process.env.CATPAW_BALANCE_URL || "https://catx.nocode.cn/api/gateway/credit/balance"

// the passport domain the web sign-in runs on (login-config / poll-token /
// current-user, none of them authenticated; the vendor serves them from
// catx.nocode.cn while the conversation gateway is ai.catpaw.meituan.com)
const passportBase = () => process.env.CATPAW_PASSPORT_BASE || "https://catx.nocode.cn"

// how long a read of the desktop client's auth.json is trusted before being
// read again (the proxy's 5-minute cache)
const AUTH_TTL = 5 * 60_000

// ── models ─────────────────────────────────────────────────────────────────
//
// The models the account may use come from its own catalog
// (`POST /api/agent/maas/model-types`), read once sign-in is available and
// kept for 15 minutes. The table below is what is listed before that read
// succeeds, and what a failed read falls back to: the proxy's verified
// MODEL_MAP (2026-10-09) plus the two entries the reference keeps.

const MODELS = {
  "longcat-2.0": { name: "LongCat-2.0 (限时免费)", type: 77, image: true },
  "glm-5.3-flashx": { name: "GLM-5.3-FlashX", type: 98, image: true },
  "glm-5.3-flash": { name: "GLM-5.3-Flash", type: 91, image: true },
  "glm-5.3": { name: "GLM-5.3", type: 89, image: false },
  "deepseek-v4-flash": { name: "DeepSeek-V4-Flash", type: 63, image: false },
  "deepseek-v4-pro": { name: "DeepSeek-V4-Pro", type: 64, image: false },
  "minimax-m3": { name: "MiniMax-M3", type: 70, image: true },
  "kimi-k3": { name: "Kimi-K3", type: 83, image: true },
}
const DEFAULT_MODEL_TYPE = 77
const CATALOG_TTL_MS = 15 * 60 * 1000

// each account's own model catalog, with the time it was read. Catalogs
// differ per account, so they are kept per account and never merged.
const catalogModels = new Map() // account key -> { at, models: { id -> model } }
const knownModels = (accountKey = "") => ({ ...MODELS, ...(catalogModels.get(accountKey)?.models ?? {}) })
const modelTypeOf = (id, accountKey = "") =>
  knownModels(accountKey)[String(id ?? "").trim()]?.type ?? (/^\d+$/.test(String(id ?? "").trim()) ? Number(id) : DEFAULT_MODEL_TYPE)

// one catalog entry as the gateway lists it → a model the plugin can serve
function catalogModel(entry) {
  const id = typeof entry?.modelTypeName === "string" ? entry.modelTypeName.trim() : ""
  const type = Number(entry?.modelTypeId)
  if (!id || !Number.isInteger(type)) return null
  // `auto` is the client's picker, not a model; a user's own entry is not ours to serve
  if (entry?.extendedInfo?.isAuto || String(entry?.provider ?? "").trim().toUpperCase() === "USER_CUSTOM") return null
  const name = entry?.extendedInfo?.modelCaptionZhCN || entry?.description || id
  const definitions = Array.isArray(entry?.parameterDefinitions) ? entry.parameterDefinitions : []
  const contextDefinition = definitions.find((definition) => definition?.id === "context")
  const contextValues = (Array.isArray(contextDefinition?.values) ? contextDefinition.values : []).map((value) => Number(value?.value)).filter(Number.isFinite)
  const config = { name }
  if (entry.supportImage) config.modalities = { input: ["text", "image"], output: ["text"] }
  if (entry.supportThinking || definitions.some((definition) => definition?.id === "effort")) config.reasoning = true
  if (contextValues.length) config.limit = { context: Math.max(...contextValues) }
  return { id, type, config }
}

// reads the account's catalog; a failed read keeps whatever was listed before
async function readCatalog(request) {
  const answer = await request("/api/agent/maas/model-types", { tenant: "CatDesk", scene: "CATX_APP", env: "EXTERNAL" }, "application/json", 30_000)
  const payload = JSON.parse(answer.text || "{}")
  if (answer.status < 200 || answer.status >= 300) throw new Error(`妙手模型目录返回 HTTP ${answer.status}`)
  if (typeof payload?.code === "number" && payload.code !== 0 && payload.code !== 200) throw new Error(`妙手模型目录返回异常 code=${payload.code}`)
  const entries = Array.isArray(payload?.data) ? payload.data : []
  const models = {}
  for (const entry of entries) {
    const model = catalogModel(entry)
    // the static table's type wins for a model it already lists
    if (model) models[model.id] = MODELS[model.id] ? { ...model, type: MODELS[model.id].type } : model
  }
  if (Object.keys(models).length === 0) throw new Error("妙手模型目录为空")
  return models
}

// one model as magpie lists it. Only what is known is said: image input for
// the models the client marks as taking images, a context window when the
// account's catalog states one, and no output limit (none is published — an
// invented number would mislead the agent sizing its prompts)
const configModel = (id, m) => ({
  name: m.name,
  ...(m.image || m.config?.modalities ? { modalities: { input: ["text", "image"], output: ["text"] } } : {}),
  ...(m.config?.reasoning ? { reasoning: true } : {}),
  ...(m.config?.limit?.context ? { limit: { context: m.config.limit.context } } : {}),
})

// ── small helpers ──────────────────────────────────────────────────────────

const errorResponse = (status, message) =>
  new Response(JSON.stringify({ error: { message } }), { status, headers: { "content-type": "application/json" } })

async function bodyText(input, init) {
  const b = init.body ?? (input instanceof Request ? await input.clone().text() : undefined)
  return typeof b === "string" ? b : new TextDecoder().decode(b)
}

// ── credentials: the desktop client's file, read live ─────────────────────

const fs = await import("node:fs")
const os = await import("node:os")
const path = await import("node:path")

function authPath() {
  return process.env.CATPAW_AUTH_PATH || path.join(os.homedir(), ".meituan-catpaw", "auth.json")
}
// the client identity the gateway sees. The default is what the official
// desktop client put on the wire in the 2026-10-09 capture, the set the
// plugin was verified with. `CATPAW_CLIENT_IDENTITY=reference` switches to
// the set the agent2api reference sends, for when the vendor tightens its
// checks; which set the gateway accepts today can only be told live.
function clientIdentity() {
  if (process.env.CATPAW_CLIENT_IDENTITY === "reference")
    return { appkey: "fe_com.sankuai.catpaw.external.front", version: "1.0.1", agent: "axios/1.19.0" }
  return { appkey: "com.sankuai.mcopilot.cli", version: "1.2.0-beta.6", agent: "axios/1.19.0" }
}

// readAuth reads the desktop client's auth.json — every time, so a re-login
// in 妙手 is picked up without restarting magpie. mtime-checked to skip
// re-reading an unchanged file.
let cachedAuth = null
let cachedAt = 0
function readAuth() {
  const p = authPath()
  let mtime = 0
  try {
    mtime = fs.statSync(p).mtimeMs
  } catch {
    throw new SignedOut(`未找到妙手登录态文件 ${p}：请安装并登录妙手桌面端，或改用"手动粘贴 token"登录`)
  }
  if (cachedAuth && cachedAt === mtime) return cachedAuth
  const file = JSON.parse(fs.readFileSync(p, "utf8"))
  const token = file?.auth?.accessToken
  if (!token) throw new SignedOut(`妙手登录态文件里没有 accessToken（${p}）：请在妙手桌面端重新登录`)
  // the gateway's account id: uid, or the login name when the file has no uid
  const uid = String(file?.account?.uid ?? "").trim() || String(file?.account?.loginName ?? "").trim()
  cachedAuth = { token, uid }
  cachedAt = mtime
  return cachedAuth
}

class SignedOut extends Error {}
const expired = (message) => Object.assign(new Error(message), { signIn: "expired" })

// a pasted sign-in file: the desktop client's whole auth.json, or a small
// JSON holding just the token. Returns what the sign-in needs, or the reason
// it cannot be used.
function importedCredential(raw) {
  let file
  try {
    file = JSON.parse(String(raw ?? ""))
  } catch {
    return new Error("内容不是有效的 JSON")
  }
  if (!file || typeof file !== "object" || Array.isArray(file)) return new Error("内容必须是一个 JSON 对象")
  // only the passport sign-in is one this plugin can use
  const loginType = String(file?.auth?.loginType ?? file?.loginType ?? "").trim().toLowerCase()
  if (loginType && loginType !== "passport") return new Error(`暂不支持妙手登录方式 ${loginType}（仅支持 passport）`)
  const token = String(file?.token ?? file?.accessToken ?? file?.access_token ?? file?.auth?.accessToken ?? file?.auth?.token ?? file?.auth?.access_token ?? "").trim()
  if (!token) return new Error("内容里没有 accessToken")
  if (token.length > 8192 || /[\r\n;]/.test(token)) return new Error("accessToken 的格式不正确")
  const uid = String(file?.uid ?? file?.userId ?? file?.account?.uid ?? file?.account?.userId ?? "").trim()
  const name = String(file?.name ?? file?.account?.name ?? file?.account?.loginName ?? file?.loginName ?? "").trim()
  return { token, uid, name }
}

// the auth.json account name, for the sign-in's display
function authAccount() {
  try {
    return JSON.parse(fs.readFileSync(authPath(), "utf8"))?.account?.name || "妙手桌面端账号"
  } catch {
    return "妙手桌面端账号"
  }
}

// the plan's expiry as an ISO time. The vendor's "2027-01-01 00:00:00" is
// Beijing time; null when the value is missing or does not parse.
function planExpiresAt(raw) {
  const text = String(raw ?? "").trim()
  if (!text) return null
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?/.exec(text)
  if (!match) return null
  const [, year, month, day, hour = "0", minute = "0", second = "0"] = match
  const utc = Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second))
  if (Number.isNaN(utc)) return null
  return new Date(utc - 8 * 3600e3).toISOString()
}

// ── the gateway ────────────────────────────────────────────────────────────

// gatewayHeaders is what every CatPaw request carries. Every value is what
// the official desktop client itself puts on the wire — captured 2026-10-09
// from the client talking to its own gateway (002…round.json / 004…turn.json
// in the capture set): the axios UA, m-debug: true, the m-appkey, the trace
// ids. The capture's m-host carried the client machine's LAN IP; that is not
// a value we can truthfully send from somewhere else, so the header is left
// off entirely rather than invented. The uid goes along when the account has
// one: the gateway ties a conversation to the account that started it.
function gatewayHeaders(token, extra = {}, uid = "") {
  const traceId = crypto.randomUUID().replace(/-/g, "")
  const identity = clientIdentity()
  return {
    "Content-Type": "application/json",
    Cookie: `X-Passport-Token=${token}`,
    "User-Agent": identity.agent,
    "m-appkey": identity.appkey,
    "m-debug": "true",
    "m-traceid": traceId,
    "x-request-id": crypto.randomUUID(),
    "x-trace-id": traceId,
    "x-agent-version": identity.version,
    ...(uid ? { "user-uid": uid } : {}),
    ...extra,
  }
}

async function gatewayPost(pathname, body, token, extraHeaders, signal) {
  const res = await fetch(ORIGIN + pathname, {
    method: "POST",
    headers: gatewayHeaders(token, extraHeaders),
    body: JSON.stringify(body),
    signal: signal ?? AbortSignal.timeout(30_000),
  })
  const text = await res.text()
  return { status: res.status, text }
}

// ── the gateway, as the conversation forwarder sees it ──────────────────────
//
// converse() in conversation.mjs decides the request sequence and reads the
// stream; it reaches the gateway only through the three calls below, each of
// which already carries the account's headers.

function gatewayClient(token, uid, accountKey = "") {
  const uidText = String(uid ?? "").trim()
  const post = (pathname, body, accept, timeout, signal) =>
    fetch(ORIGIN + pathname, {
      method: "POST",
      headers: gatewayHeaders(token, { Accept: accept }, uidText),
      body: JSON.stringify(body),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout),
    })
  return {
    // one call that answers with JSON
    async request(pathname, body, accept, timeout) {
      const res = await post(pathname, body, accept, timeout)
      const text = await res.text()
      // a refused token is the one failure every call reports the same way
      if (res.status === 401) throw expired("妙手登录态已失效，请在妙手桌面端重新登录")
      return { status: res.status, text }
    },
    // one call that answers with the turn's event stream
    async stream(pathname, body, signal) {
      const res = await post(pathname, body, "text/event-stream", 15 * 60e3, signal)
      if (res.status === 401) {
        await res.body?.cancel()
        throw expired("妙手登录态已失效，请在妙手桌面端重新登录")
      }
      if (res.status !== 200) {
        const detail = (await res.text().catch(() => "")).slice(0, 500)
        throw new UpstreamError(res.status >= 400 && res.status < 500 ? res.status : 502, `妙手 turn 失败：HTTP ${res.status} ${detail}`.trim())
      }
      return res
    },
    // the numeric model id the gateway knows a model by
    modelTypeOf: (id) => modelTypeOf(id, accountKey),
  }
}

// ── answering a chat request ───────────────────────────────────────────────

// one conversation registry per account: an account's conversations are
// never continued with another account's token
const registries = new Map()
function registryFor(accountId) {
  const key = String(accountId ?? "")
  if (!registries.has(key)) registries.set(key, createRegistry())
  return registries.get(key)
}

// the HTTP status a failure reaches the client with
function errorStatusOf(error) {
  if (error?.signIn === "expired") return 401
  if (error instanceof RequestError) return error.status
  if (error instanceof UpstreamError) return error.status
  return 502
}

// the account the conversation belongs to, as the registry files it
const accountKey = (credential) => credential.accountId || ""

// a streaming answer: each piece the gateway sends is forwarded as it
// arrives, then the closing frame, the usage frame when it was asked for,
// and the end marker
async function streamAnswer(client, chat, registry, credential, sessionHeader, signal, model) {
  const encoder = new TextEncoder()
  const id = `chatcmpl-${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`
  const created = Math.floor(Date.now() / 1000)
  const frame = (choices, usage) =>
    encoder.encode(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices, ...(usage ? { usage } : {}) })}\n\n`)
  // `include_usage` is asked for with a boolean true only
  const includeUsage = chat.stream_options?.include_usage === true
  const aborted = new Promise((_, reject) => {
    signal?.addEventListener("abort", () => reject(Object.assign(new Error("已取消"), { aborted: true })), { once: true })
  })
  const stream = new ReadableStream({
    async start(controller) {
      controller.enqueue(frame([{ index: 0, delta: { role: "assistant" }, finish_reason: null }]))
      try {
        const running = converse(client, chat, registry, accountKey(credential), credential.uid, sessionHeader, signal, async (delta) => {
          if (delta.text) controller.enqueue(frame([{ index: 0, delta: { content: delta.text }, finish_reason: null }]))
          if (delta.reasoning) controller.enqueue(frame([{ index: 0, delta: { reasoning_content: delta.reasoning }, finish_reason: null }]))
          if (delta.toolCalls) controller.enqueue(frame([{ index: 0, delta: { tool_calls: delta.toolCalls }, finish_reason: null }]))
        })
        const { answer } = await Promise.race([running, aborted])
        controller.enqueue(frame([{ index: 0, delta: {}, finish_reason: answer.calls.length > 0 ? "tool_calls" : "stop" }]))
        if (includeUsage && answer.usage) controller.enqueue(frame([], answer.usage))
        controller.enqueue(encoder.encode("data: [DONE]\n\n"))
      } catch (error) {
        // once the stream has started a failure can only be written into it
        const status = errorStatusOf(error)
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({
              id,
              object: "chat.completion.chunk",
              created,
              model,
              choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
              error: { message: String(error?.message ?? error), type: status < 500 ? "invalid_request_error" : "upstream_error" },
            })}\n\n`,
          ),
        )
        controller.enqueue(encoder.encode("data: [DONE]\n\n"))
      }
      controller.close()
    },
  })
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } })
}

// a whole answer, assembled once the stream is complete
async function fullAnswer(client, chat, registry, credential, sessionHeader, signal, model) {
  const { answer } = await converse(client, chat, registry, accountKey(credential), credential.uid, sessionHeader, signal)
  const message = {
    role: "assistant",
    content: answer.text === "" ? null : answer.text,
    ...(answer.reasoning ? { reasoning_content: answer.reasoning } : {}),
    ...(answer.calls.length > 0 ? { tool_calls: answer.calls.map((call) => ({ id: call.id, type: "function", function: { name: call.name, arguments: call.arguments } })) } : {}),
  }
  return new Response(
    JSON.stringify({
      id: `chatcmpl-${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`,
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [{ index: 0, message, finish_reason: answer.calls.length > 0 ? "tool_calls" : "stop" }],
      usage: answer.usage ?? { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  )
}

// ── the plugin ─────────────────────────────────────────────────────────────

export async function CatPawAuthPlugin({ client } = {}) {
  return {
    auth: {
      provider: ID,
      // CatPaw has no refresh: the sign-in lives in the desktop client's
      // auth.json and is re-read before every request (mtime-checked), so
      // an "expiry" is just the next read finding a new file
      async loader(getAuth) {
        const a = await getAuth()
        return {
          baseURL: ORIGIN,
          apiKey: "catpaw",
          async fetch(input, init = {}) {
            const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
            if (!/\/chat\/completions$/.test(new URL(url).pathname))
              return errorResponse(404, "only chat completions are served")
            let chat
            try {
              chat = JSON.parse(await bodyText(input, init))
            } catch {
              return errorResponse(400, "a request that isn't JSON")
            }
            if (!Array.isArray(chat.messages) || chat.messages.length === 0)
              return errorResponse(400, "messages is required")

            // the token: only the desktop method's credentials live in the
            // client's auth.json — a web sign-in or paste carries its own
            // token in the account, and a request in account A's name must
            // never be spent on whatever account the desktop app holds
            const a = await getAuth()
            let credential
            if (a?.type === "oauth" && a.access && a.source !== "desktop") {
              credential = { token: a.access, uid: String(a.uid ?? ""), accountId: a.accountId || "妙手账号" }
            } else {
              try {
                const file = readAuth()
                credential = { token: file.token, uid: file.uid, accountId: authAccount() }
              } catch (e) {
                return errorResponse(e instanceof SignedOut ? 401 : 502, String(e?.message ?? e))
              }
            }
            if (!credential.token) return errorResponse(401, "妙手登录态缺失：请登录妙手桌面端或手动粘贴 token")

            // the model as the gateway names it; an unknown one is refused
            // rather than quietly answered by another
            const model = String(chat.model ?? "").trim() || "longcat-2.0"
            const accountKey = String(credential.accountId ?? "")
            if (!(model in knownModels(accountKey)) && !/^\d+$/.test(model))
              return errorResponse(400, `unknown model "${model}" (known: ${Object.keys(knownModels(accountKey)).join(", ")})`)

            const client = gatewayClient(credential.token, credential.uid, accountKey)
            const registry = registryFor(accountKey)
            // magpie forwards the client's session header when it has one
            const sessionHeader = init.headers?.["x-session-id"] ?? init.headers?.["X-Session-Id"] ?? (input instanceof Request ? input.headers.get("x-session-id") : null)
            try {
              if (chat.stream) return await streamAnswer(client, chat, registry, credential, sessionHeader, init.signal, model)
              return await fullAnswer(client, chat, registry, credential, sessionHeader, init.signal, model)
            } catch (error) {
              return errorResponse(errorStatusOf(error), String(error?.message ?? error))
            }
          },
        }
      },
      // the credit balance the desktop client's own gateway API serves.
      //
      // ⚠️ This endpoint's auth header is `X-Auth-Token`, **not** the
      // conversation gateway's `Cookie: X-Passport-Token` — the same
      // accessToken either way, but the cookie here answers 401 code 4010
      // ("Authentication token is required"). Getting that wrong is not a
      // cosmetic bug: a 401 from usage is how magpie learns an account's
      // sign-in is gone, so the wrong header marks a live account as signed
      // out on its card (`lapsed` in logins.json).
      async usage(getAuth) {
        const a = await getAuth()
        let token
        // same split as the loader: only the desktop method reads the
        // client's auth.json, every stored account spends its own token
        if (a?.type === "oauth" && a.access && a.source !== "desktop") token = a.access
        else {
          try {
            token = readAuth().token
          } catch (e) {
            return { error: String(e?.message ?? e), signIn: "kept" }
          }
        }
        let res
        try {
          res = await fetch(balanceUrl(), {
            headers: {
              Accept: "application/json",
              "X-Auth-Token": token,
              // the client's own marker; not required, but its real shape
              "gray-set": "new-agent-sdk",
            },
            signal: AbortSignal.timeout(20_000),
          })
        } catch (e) {
          return { error: String(e?.message ?? e), signIn: "kept" }
        }
        const payload = await res.json().catch(() => null)
        const code = typeof payload?.code === "number" ? payload.code : null
        // two credential paths: HTTP 401, and the body's 4010 (no token) /
        // 4011 (token refused)
        if (res.status === 401 || code === 4010 || code === 4011)
          return { error: "妙手登录态已过期，请在妙手桌面端重新登录", signIn: "expired" }
        if (!res.ok) return { error: `妙手余额查询返回 HTTP ${res.status}`, signIn: "kept" }
        if (!payload) return { error: "妙手余额响应无法解析", signIn: "kept" }
        if (code !== 0) return { error: `妙手余额查询返回异常 code=${code ?? "null"}`, signIn: "kept" }
        const data = payload.data
        if (!data || typeof data !== "object") return { error: "妙手余额响应缺少 data", signIn: "kept" }
        const credit = data.availableCredits ?? data.credit ?? data.balance ?? data.available
        const plan = data.userPlan ?? {}
        // the plan's expiry, as an ISO time. The vendor writes it as
        // "2027-01-01 00:00:00" in Beijing time; a value that does not parse
        // is left out rather than guessed.
        const expiresAt = planExpiresAt(plan.expireTime ?? plan.expireAt)
        // no `signIn` on a clean read: magpie reads that as "the sign-in is
        // fine" and takes the expired mark back off the account. Saying
        // "kept" here instead would leave a lapse — this read's or an
        // earlier transient 401's — on the card until a manual re-login.
        return {
          plan: plan.planName || (plan.pro ? "妙手 CatPaw Pro" : NAME),
          user: a?.name || a?.accountId || authAccount(),
          windows: [
            {
              name: "可用积分",
              used: 0,
              display: `${credit ?? "?"} credit`,
              aside: true,
              ...(expiresAt ? { expiresAt } : {}),
              ...(plan.autoRenew === true || plan.autoRenew === false ? { renews: plan.autoRenew } : {}),
            },
          ],
        }
      },
      // CatPaw has no check-in (confirmed: no such activity in its client)
      methods: [
        {
          type: "oauth",
          label: "网页登录（妙手官方授权页，Web sign-in）",
          authorize: async () => {
            // the vendor's own two-channel web login, the poll channel only:
            // login-config names the entry URL, the browser login claims the
            // sid, and GET poll-token?sid hands the token straight to us —
            // server-to-server, no loopback listener, immune to the browser's
            // private-network check that breaks the vendor's own POST channel
            // (agent2api login/catpaw.rs, the official client's Promise.race)
            const state = crypto.randomUUID().replace(/-/g, "")
            const sid = crypto.randomUUID().replace(/-/g, "")
            let entry
            try {
              const res = await fetch(`${passportBase()}/api/gateway/passport/login-config`, {
                headers: { Accept: "application/json" },
                signal: AbortSignal.timeout(10_000),
              })
              const payload = await res.json().catch(() => null)
              entry = payload?.data?.loginEntryUrl
            } catch (e) {
              return { type: "failed", error: `无法连接妙手登录服务: ${e?.message ?? e}` }
            }
            if (!entry) return { type: "failed", error: "妙手登录服务未返回登录入口地址" }
            const url = new URL(entry)
            url.searchParams.set("state", state)
            url.searchParams.set("sid", sid)
            url.searchParams.set("redirect", `http://127.0.0.1:9/catpaw-callback`)
            return {
              url: url.href,
              instructions:
                "浏览器打开上面的妙手登录页并完成登录。登录成功后本插件会自动拿到登录态（约几秒），无需手动输入任何东西；登录完成时浏览器会跳到一个打不开的地址（127.0.0.1:9 的空白/错误页），这是预期行为，不用管它——登录态已通过后台通道送达；若长时间停在登录页没有反应，请回到 magpie 重试一次。",
              method: "auto",
              callback: async () => {
                // poll-token every second until the browser login claims the
                // sid (data: null = not yet), 3 minutes overall like agent2api
                const deadline = Date.now() + 180_000
                let token
                while (Date.now() < deadline) {
                  await new Promise((r) => setTimeout(r, 1000))
                  try {
                    const res = await fetch(`${passportBase()}/api/gateway/passport/poll-token?sid=${sid}`, {
                      headers: { Accept: "application/json" },
                      signal: AbortSignal.timeout(5_000),
                    })
                    const payload = await res.json().catch(() => null)
                    const t = typeof payload?.data === "string" ? payload.data.trim() : ""
                    if (t) {
                      token = t
                      break
                    }
                  } catch {
                    // a single failed poll is skipped, like the vendor's client
                  }
                }
                if (!token) return { type: "failed", error: "网页登录超时（3 分钟内未取到登录态），请重试" }
                // current-user fills uid/name; failing it does not fail the
                // sign-in (the token itself is already in hand)
                let accountId = "妙手网页登录"
                let uid = ""
                try {
                  const res = await fetch(`${passportBase()}/api/gateway/passport/current-user`, {
                    headers: { Accept: "application/json", "X-Auth-Token": token },
                    signal: AbortSignal.timeout(10_000),
                  })
                  const payload = await res.json().catch(() => null)
                  const data = payload?.data
                  if (data) {
                    uid = String(data.userId ?? "") === "null" ? "" : String(data.userId ?? "")
                    if (data.userName) accountId = data.userName
                  }
                } catch {}
                return { type: "success", refresh: "", access: token, expires: 0, accountId, ...(uid ? { uid } : {}), source: "web" }
              },
            }
          },
        },
        {
          type: "oauth",
          label: "妙手桌面端登录态（CatPaw desktop sign-in）",
          authorize: () => ({
            url: "",
            instructions: "使用本机妙手桌面端已保存的登录态（每次请求前实时读取，重开妙手即自动刷新）。",
            method: "auto",
            callback: async () => {
              try {
                const auth = readAuth()
                // refresh is present-but-empty: magpie's host only keeps a
                // sign-in whose result has a refresh field, and CatPaw has
                // no refresh to give (the token lives in the desktop file)
                return { type: "success", refresh: "", access: auth.token, expires: 0, accountId: authAccount(), uid: auth.uid, source: "desktop" }
              } catch (e) {
                return { type: "failed", error: String(e?.message ?? e) }
              }
            },
          }),
        },
        {
          type: "oauth",
          label: "手动粘贴 token（Paste token）",
          prompts: [{ type: "text", key: "token", message: "accessToken（X-Passport-Token 的值）", validate: (v) => (v && v.trim() ? undefined : "必填") }],
          authorize: async (inputs) => {
            const token = String(inputs?.token ?? "").trim()
            if (!token) return { type: "failed", error: "token 必填" }
            return { type: "success", refresh: "", access: token, expires: 0, accountId: "手动粘贴", source: "manual" }
          },
        },
        {
          type: "oauth",
          label: "导入登录文件（Paste auth.json）",
          prompts: [
            {
              type: "text",
              key: "credential",
              message: "妙手 auth.json 的内容，或只含 token 的 JSON",
              validate: (value) => {
                const problem = importedCredential(value)
                return problem instanceof Error ? problem.message : undefined
              },
            },
          ],
          authorize: async (inputs) => {
            const imported = importedCredential(inputs?.credential)
            if (imported instanceof Error) return { type: "failed", error: imported.message }
            return {
              type: "success",
              refresh: "",
              access: imported.token,
              expires: 0,
              accountId: imported.name || imported.uid || "导入的登录态",
              ...(imported.uid ? { uid: imported.uid } : {}),
              source: "manual",
            }
          },
        },
      ],
    },
    async config(config) {
      config.provider ??= {}
      const was = config.provider[ID] ?? {}
      config.provider[ID] = {
        name: NAME,
        npm: "@ai-sdk/openai-compatible",
        api: ORIGIN,
        ...was,
        models: { ...Object.fromEntries(Object.entries(knownModels()).map(([id, m]) => [id, configModel(id, m)])), ...(was.models ?? {}) },
      }
    },
    provider: {
      id: ID,
      // the account's own model catalog. Read once sign-in is available and
      // kept for 15 minutes; a failed read leaves whatever was listed before.
      async models(p, { auth } = {}) {
        const listed = p.models ?? {}
        let credential
        if (auth?.type === "oauth" && auth.access && auth.source !== "desktop") credential = { token: auth.access, uid: String(auth.uid ?? ""), key: auth.accountId || "妙手账号" }
        else {
          try {
            const file = readAuth()
            credential = { token: file.token, uid: file.uid, key: authAccount() }
          } catch {
            return listed
          }
        }
        if (!credential.token) return listed
        const cached = catalogModels.get(credential.key)
        // a catalog read within the last 15 minutes is still good
        const fresh = cached && Date.now() - cached.at < CATALOG_TTL_MS ? cached.models : null
        const toListed = (catalog) => ({ ...listed, ...Object.fromEntries(Object.entries(catalog).map(([id, model]) => [id, configModel(id, model)])) })
        if (fresh) return toListed(fresh)
        try {
          const client = gatewayClient(credential.token, credential.uid)
          // one read; the raw records are cached for modelTypeOf and the
          // listed shape is what magpie receives
          const catalog = await readCatalog(client.request.bind(client))
          catalogModels.set(credential.key, { at: Date.now(), models: catalog })
          return toListed(catalog)
        } catch {
          return listed
        }
      },
    },
  }
}

// for tests
export const _internal = {
  ID,
  NAME,
  MODELS,
  modelTypeOf,
  knownModels,
  catalogModel,
  gatewayHeaders,
  readAuth,
  authPath,
  clientIdentity,
  // for tests: forget every account's catalog and conversations
  _reset: () => {
    catalogModels.clear()
    registries.clear()
  },
}
