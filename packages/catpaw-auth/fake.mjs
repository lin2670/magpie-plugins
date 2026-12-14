// the fake 妙手 (CatPaw) upstream: a stateful conversation machine on a local
// port. It keeps a table of conversations like the real gateway, refuses a
// turn for a conversation that was never started, and answers with the
// cumulative SSE frames the real gateway sends.

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
const sse = (frames) => new Response(frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } })

// the answer a turn gives, chosen by the prompt text
const answerFor = (text) => {
  if (text.includes("USE_TOOL_TWICE")) return "tool-twice"
  if (text.includes("USE_TOOL")) return "tool"
  return "text"
}

// the appkey the fake accepts; tests set it to whichever client identity the
// plugin is configured to send
let acceptedAppkey = "com.sankuai.mcopilot.cli"

export function setAcceptedAppkey(value) {
  acceptedAppkey = value
}

export function fakeCatPaw() {
  const state = {
    token: "cat-token-1",
    // the conversations the fake knows: id -> { modelType, status, messages, pending }
    conversations: new Map(),
    rounds: [],
    events: [],
    turns: [],
    stops: [],
    // the next turn may be told to end badly
    turnError: null, // "sse-error" | "truncate"
    // the web sign-in: sids awaiting their token, like the real vendor
    webSids: new Map(), // sid -> token to hand out
    webTokens: new Set(), // tokens poll-token has handed out
    pollCalls: 0,
    currentUserCalls: 0,
    gatewayTokens: [], // the X-Passport-Token each conversation request carried
    catalogCalls: 0,
    balanceCalls: 0,
    uids: [], // the user-uid each conversation request carried
    reset() {
      state.conversations = new Map()
      state.rounds = []
      state.events = []
      state.turns = []
      state.stops = []
      state.turnError = null
      state.webSids = new Map()
      state.webTokens = new Set()
      state.pollCalls = 0
      state.currentUserCalls = 0
      state.gatewayTokens = []
      state.catalogCalls = 0
      state.balanceCalls = 0
      state.uids = []
    },
  }
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url)

      // the credit balance lives on its own host in the real vendor and takes
      // `X-Auth-Token`; the cookie the conversation gateway wants is refused
      // here with the real body (401 / code 4010)
      if (url.pathname === "/api/gateway/credit/balance") {
        state.balanceCalls++
        if (req.headers.get("x-auth-token") !== state.token && !state.webTokens.has(req.headers.get("x-auth-token")))
          return json(401, { code: 4010, message: "Authentication token is required", data: null, errorCode: null })
        return json(200, {
          code: 0,
          message: "success",
          data: { availableCredits: "1134.67", userPlan: { planId: "plan_pro", planName: "专业版", pro: true, expireTime: "2027-01-01 00:00:00", autoRenew: true } },
          errorCode: null,
        })
      }

      // the web sign-in: login-config → poll-token → current-user
      if (url.pathname === "/api/gateway/passport/login-config") {
        return json(200, { code: 0, message: "success", data: { loginEntryUrl: `${url.origin}/passport/login-entry` }, errorCode: null })
      }
      if (url.pathname === "/api/gateway/passport/poll-token") {
        state.pollCalls++
        const sid = url.searchParams.get("sid") ?? ""
        const issued = state.webSids.get(sid)
        if (!issued) return json(200, { code: 0, data: null, errorCode: null })
        state.webSids.delete(sid)
        state.webTokens.add(issued)
        return json(200, { code: 0, data: issued, errorCode: null })
      }
      if (url.pathname === "/api/gateway/passport/current-user") {
        state.currentUserCalls++
        if (req.headers.get("x-auth-token") !== state.token && !state.webTokens.has(req.headers.get("x-auth-token")))
          return json(401, { code: 401, message: "token refused", data: null, errorCode: null })
        return json(200, { code: 0, message: "success", data: { userId: 42, userName: "网页用户" }, errorCode: null })
      }

      const token = (req.headers.get("cookie") ?? "").match(/X-Passport-Token=(.+)/)?.[1] ?? ""
      state.gatewayTokens.push(token)
      state.uids.push(req.headers.get("user-uid") ?? "")
      if (token !== state.token && !state.webTokens.has(token)) return json(401, { code: 401, msg: "token refused" })
      if (req.headers.get("m-appkey") !== acceptedAppkey) return json(400, { code: 400, msg: "m-appkey refused" })

      // the per-account model catalog
      if (url.pathname === "/api/agent/maas/model-types") {
        state.catalogCalls++
        const query = await req.json().catch(() => ({}))
        if (query.tenant !== "CatDesk" || query.scene !== "CATX_APP" || query.env !== "EXTERNAL")
          return json(400, { code: 400, msg: "catalog query wrong" })
        return json(200, {
          code: 0,
          data: [
            { modelTypeId: 83, modelTypeName: "kimi-k3", extendedInfo: { modelCaptionZhCN: "Kimi-K3", rateMultiplier: "1.50" }, supportThinking: true, supportImage: true, parameterDefinitions: [] },
            { modelTypeId: 91, modelTypeName: "glm-5.3-flash", description: "GLM-5.3-Flash", supportImage: true, parameterDefinitions: [{ id: "context", defaultValue: "1024000", values: [{ value: "204800" }, { value: "512000" }, { value: "1024000" }] }] },
            { modelTypeId: 77, modelTypeName: "longcat-2.0", description: "LongCat-2.0" },
            { modelTypeId: 5, modelTypeName: "auto-picker", extendedInfo: { isAuto: true } },
            { modelTypeId: 6, modelTypeName: "mine", provider: "USER_CUSTOM" },
            { modelTypeName: "no-type-id", description: "No Type Id" },
          ],
        })
      }

      const body = await req.json().catch(() => ({}))
      const conv = state.conversations.get(body.conversationId)

      if (url.pathname === "/api/agent/conversation/round") {
        state.rounds.push(body)
        if (body.source !== "CatX" || body.mode !== "CATX_APP") return json(400, { code: 400, msg: `source/mode wrong: ${body.source}/${body.mode}` })
        const lastType = body.messages?.at(-1)?.type
        if (lastType !== "user") return json(400, { code: 400, msg: `消息列表的最后一条必须是 user 类型，实际是: ${lastType}` })
        const existing = state.conversations.get(body.conversationId)
        // a conversation may take a new round once its last turn is over; one
        // whose turn is still running refuses it (the "busy" answer)
        if (existing?.status === "running") return json(200, { code: 1009, msg: "会话执行中" })
        state.conversations.set(body.conversationId, { modelType: body.modelType, status: "created", messages: [...(existing?.messages ?? []), ...(body.messages ?? [])], pending: [] })
        return json(200, { code: 0, data: { conversationId: body.conversationId } })
      }

      if (url.pathname === "/api/agent/conversation/event") {
        state.events.push({ conversationId: body.conversationId, status: body?.data?.status })
        const target = state.conversations.get(body.conversationId)
        if (!target) return json(400, { code: 400, msg: "event for unknown conversation" })
        target.status = body?.data?.status
        return json(200, { code: 0 })
      }

      if (url.pathname === "/api/agent/conversation/turn/stop") {
        state.stops.push({ conversationId: body.conversationId, turnRequestId: body.turnRequestId })
        return json(200, { code: 0 })
      }

      if (url.pathname === "/api/agent/conversation/turn") {
        state.turns.push(body)
        if (!conv) return json(400, { code: 400, msg: "turn for unknown conversation" })
        if (state.turnError === "sse-error") return sse([{ error: { code: 500, message: "vendor broke" } }])
        // the prompt: the one message a turn carries
        const text = (body.message?.content ?? []).filter((part) => part.type === "text").map((part) => part.text).join("")
        const kind = answerFor(text)
        if (state.turnError === "truncate") {
          // the stream ends before any message is finished
          return new Response(`data: ${JSON.stringify({ message: { content: [{ type: "text", text: "半截" }] } })}\n\n`, { headers: { "content-type": "text/event-stream" } })
        }
        const messageId = `m-${state.turns.length}`
        const finished = (content, extra = {}) => ({ message: { content, finished: true, messageId }, ...extra })
        const usage = { prompt_tokens: 12, completion_tokens: 5, total_tokens: 20 }
        const callOne = { type: "tool_use", toolCallId: "call-1", toolName: "lookup", toolParams: '{"q":"天气"}' }
        if (kind === "tool") {
          return sse([
            { message: { content: [{ type: "text", text: "我来查一下" }] } },
            { message: { content: [{ type: "text", text: "我来查一下" }, { type: "tool_use", toolCallId: "call-1", toolName: "lookup", toolParams: '{"q":' }] } },
            finished([{ type: "text", text: "我来查一下" }, callOne], { usage }),
          ])
        }
        if (kind === "tool-twice") {
          // two calls that each take no arguments
          const first = { type: "tool_use", toolCallId: "call-1", toolName: "lookup", toolParams: "{}" }
          const second = { type: "tool_use", toolCallId: "call-2", toolName: "lookup", toolParams: "{}" }
          return sse([
            { message: { content: [first] } },
            finished([first, second], { usage }),
          ])
        }
        // a plain answer: cumulative text and reasoning frames
        return sse([
          { message: { content: [{ type: "text", text: "你", reasoningContent: "思" }] } },
          { message: { content: [{ type: "text", text: "你好", reasoningContent: "思考" }] } },
          { message: { content: [{ type: "text", text: "你好，", reasoningContent: "思考" }] } },
          finished([{ type: "text", text: "你好，收到", reasoningContent: "思考" }], { usage }),
        ])
      }

      return json(404, { code: 404, msg: "no such route" })
    },
  })
  return { server, state, url: `http://127.0.0.1:${server.port}` }
}
