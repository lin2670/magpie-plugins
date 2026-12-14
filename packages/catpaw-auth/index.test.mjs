import { describe, test, expect, beforeAll, afterAll, beforeEach } from "bun:test"
import { mkdirSync, rmSync, writeFileSync, mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { CatPawAuthPlugin, _internal } from "./index.mjs"
import { fakeCatPaw } from "./fake.mjs"

// every test runs against the fake upstream in fake.mjs: no network, no real
// token ever leaves this process. The upstream base is monkey-patched because
// CatPaw's is a module constant (the origin is fixed by the vendor).

let fake
let plugin
let saved = {}
let tmpDir
const client = { auth: { set: async ({ body }) => (saved = body) } }
const getAuth = async () => saved

beforeAll(async () => {
  fake = fakeCatPaw()
  tmpDir = mkdtempSync(join(tmpdir(), "catpaw-auth-test-"))
  // point the desktop auth path at a fake auth.json
  const authPath = join(tmpDir, "auth.json")
  writeFileSync(authPath, JSON.stringify({ auth: { accessToken: fake.state.token }, account: { uid: "u1", name: "Tester" } }))
  process.env.CATPAW_AUTH_PATH = authPath
  // the credit balance is a separate host in the vendor; point it at the fake
  process.env.CATPAW_BALANCE_URL = `${fake.url}/api/gateway/credit/balance`
  // replace the origin with the fake server
  // the plugin reads ORIGIN at call time only inside gatewayHeaders/fetch, so
  // monkey-patching the global fetch to route to the fake works: we swap the
  // global fetch for one that rewrites the URL host to the fake server
  const realFetch = globalThis.fetch
  globalThis.fetch = (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
    const patched = url.replace("https://ai.catpaw.meituan.com", fake.url).replace("https://catx.nocode.cn", fake.url)
    return realFetch(patched, init)
  }
  plugin = await CatPawAuthPlugin({ client })
})

afterAll(() => {
  fake.server.stop(true)
  rmSync(tmpDir, { recursive: true, force: true })
})

beforeEach(() => {
  fake.state.reset()
  // every account's conversations and catalogs are forgotten between tests,
  // so one test's pending tool call is never continued by the next
  _internal._reset()
  saved = { type: "oauth", access: fake.state.token, expires: 0, source: "desktop", accountId: "Tester" }
})

describe("sign-in methods", () => {
  test("reads the desktop client's auth.json live", async () => {
    const method = plugin.auth.methods.find((m) => m.label.includes("桌面端"))
    expect(method).toBeTruthy()
    const flow = method.authorize()
    expect(flow.method).toBe("auto")
    const result = await flow.callback()
    expect(result.type).toBe("success")
    expect(result.access).toBe(fake.state.token)
    expect(result.source).toBe("desktop")
    expect(result.uid).toBe("u1")
  })

  test("manual paste works", async () => {
    const method = plugin.auth.methods.find((m) => m.label.includes("Paste"))
    const result = await method.authorize({ token: "pasted-token" })
    expect(result.type).toBe("success")
    expect(result.access).toBe("pasted-token")
    expect(await method.authorize({ token: "" })).toMatchObject({ type: "failed" })
  })

  test("web sign-in: login-config names the entry, poll-token hands the token once claimed", async () => {
    const method = plugin.auth.methods.find((m) => m.label.includes("Web sign-in"))
    expect(method).toBeTruthy()
    const flow = await method.authorize()
    expect(flow.method).toBe("auto")
    expect(flow.url).toContain("state=")
    expect(flow.url).toContain("sid=")
    expect(flow.url).toContain("redirect=")
    // the sid is not claimed yet: arm it one poll in (the callback polls
    // every second, so the token appears on its second pass)
    const sid = new URL(flow.url).searchParams.get("sid")
    const cb = flow.callback()
    await new Promise((r) => setTimeout(r, 1200))
    fake.state.webSids.set(sid, "web-cat-token")
    const result = await cb
    expect(result.type).toBe("success")
    expect(result.access).toBe("web-cat-token")
    expect(result.source).toBe("web")
    expect(result.accountId).toBe("网页用户")
    expect(result.uid).toBe("42")
    expect(fake.state.pollCalls).toBeGreaterThanOrEqual(2)
    expect(fake.state.currentUserCalls).toBe(1)
  })

  // regression (2026-10-26): the loader/usage gates used to read
  // `a.source === "manual"`, so a stored web sign-in (`source: "web"`) fell
  // through to the desktop auth.json read — which throws when the file is
  // absent, and every request answered 401 with the web token still valid.
  // A web (or manual) account must spend its own token; only the desktop
  // method's credentials live in the client's auth.json.
  test("a stored web sign-in spends its own token, never the desktop auth.json", async () => {
    // the fake's webTokens models "tokens the vendor's poll-token handed out",
    // which reset() clears; re-arm the stored web token as vendor-issued
    fake.state.webTokens.add("web-cat-token")
    saved = { type: "oauth", access: "web-cat-token", expires: 0, source: "web", accountId: "网页用户" }
    const loader = await plugin.auth.loader(getAuth)
    const res = await loader.fetch("https://ai.catpaw.meituan.com/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "longcat-2.0", stream: false, messages: [{ role: "user", content: "hi" }] }),
    })
    expect(res.status).toBe(200)
    expect((await res.json()).choices[0].message.content).toBe("你好，收到")
    // round, running, turn and the closing event each carried the web
    // token, never the desktop file's
    expect(fake.state.gatewayTokens.length).toBe(4)
    expect(fake.state.gatewayTokens.every((t) => t === "web-cat-token")).toBe(true)

    const usage = await plugin.auth.usage(getAuth)
    expect(usage.error).toBeUndefined()
    expect(usage.windows[0].display).toBe("1134.67 credit")
  })

  test("the desktop source still reads the client's auth.json", async () => {
    saved = { type: "oauth", access: "stale-web-token", expires: 0, source: "desktop", accountId: "Tester" }
    const loader = await plugin.auth.loader(getAuth)
    const res = await loader.fetch("https://ai.catpaw.meituan.com/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "longcat-2.0", stream: false, messages: [{ role: "user", content: "hi" }] }),
    })
    expect(res.status).toBe(200)
    expect(fake.state.gatewayTokens.length).toBe(4)
    expect(fake.state.gatewayTokens.every((t) => t === fake.state.token)).toBe(true)
  })
})


describe("config", () => {
  test("lists the static models with the capabilities the client marks", async () => {
    const cfg = {}
    await plugin.config(cfg)
    expect(cfg.provider.catpaw.name).toBe("妙手 CatPaw")
    const ids = Object.keys(cfg.provider.catpaw.models)
    expect(ids).toContain("longcat-2.0")
    expect(ids).toContain("kimi-k3")
    expect(ids).toContain("glm-5.3-flash")
    // the client marks longcat as taking images
    expect(cfg.provider.catpaw.models["longcat-2.0"].modalities).toEqual({ input: ["text", "image"], output: ["text"] })
    expect(cfg.provider.catpaw.models["glm-5.3"].modalities).toBeUndefined()
    // no invented limit: the client publishes no per-model windows
    expect(cfg.provider.catpaw.models["longcat-2.0"].limit).toBeUndefined()
  })
})

describe("models", () => {
  test("the account's catalog is read once sign-in is available, and filtered", async () => {
        const listed = await plugin.provider.models({ models: {} }, { auth: saved })
    expect(fake.state.catalogCalls).toBe(1)
    const ids = Object.keys(listed)
    // kept: the entries with a numeric id; dropped: the auto picker, the
    // user's own entry, and the entry with no type id
    expect(ids).toEqual(expect.arrayContaining(["kimi-k3", "glm-5.3-flash", "longcat-2.0"]))
    expect(ids).not.toContain("auto-picker")
    expect(ids).not.toContain("mine")
    expect(ids).not.toContain("no-type-id")
    expect(listed["kimi-k3"].reasoning).toBe(true)
    expect(listed["glm-5.3-flash"].limit).toEqual({ context: 1024000 })
    expect(listed["longcat-2.0"].reasoning).toBeUndefined()
    // a model the catalog adds resolves to the id the catalog gives it
    expect(_internal.modelTypeOf("longcat-2.0", "Tester")).toBe(77)
  })

  test("the catalog is kept for 15 minutes and per account", async () => {
        await plugin.provider.models({ models: {} }, { auth: saved })
    expect(fake.state.catalogCalls).toBe(1)
    await plugin.provider.models({ models: {} }, { auth: saved })
    expect(fake.state.catalogCalls).toBe(1)
    // another account has a catalog of its own
    saved = { type: "oauth", access: fake.state.token, expires: 0, source: "manual", accountId: "someone-else" }
    await plugin.provider.models({ models: {} }, { auth: saved })
    expect(fake.state.catalogCalls).toBe(2)
  })

  test("a failed catalog read keeps what was listed", async () => {
        const realFetch = globalThis.fetch
    globalThis.fetch = (input, init) =>
      String(typeof input === "string" ? input : input?.url ?? input).includes("/api/agent/maas/model-types")
        ? Promise.resolve(new Response("not json", { status: 500 }))
        : realFetch(input, init)
    try {
      const listed = await plugin.provider.models({ models: { kept: { name: "Kept" } } }, { auth: saved })
      expect(Object.keys(listed)).toEqual(["kept"])
    } finally {
      globalThis.fetch = realFetch
    }
  })

  test("without a sign-in nothing is asked of the gateway", async () => {
        const was = process.env.CATPAW_AUTH_PATH
    process.env.CATPAW_AUTH_PATH = join(tmpDir, "absent.json")
    try {
      const listed = await plugin.provider.models({ models: { kept: { name: "Kept" } } }, { auth: { type: "oauth", access: "", source: "desktop" } })
      expect(Object.keys(listed)).toEqual(["kept"])
      expect(fake.state.catalogCalls).toBe(0)
    } finally {
      process.env.CATPAW_AUTH_PATH = was
    }
  })
})


describe("chat", () => {
  const ask = async (body, init = {}) => {
    const l = await plugin.auth.loader(getAuth)
    const res = await l.fetch("https://ai.catpaw.meituan.com/v1/chat/completions", { method: "POST", body: JSON.stringify(body), ...init })
    return { status: res.status, headers: res.headers, text: async () => res.text(), json: async () => res.json() }
  }
  const user = (content) => [{ role: "user", content }]
  const tools = [{ type: "function", function: { name: "lookup", description: "look things up", parameters: { type: "object", properties: { q: { type: "string" } } } } }]
  const toolCall = (answer) => ({ role: "assistant", content: answer.choices[0].message.content, tool_calls: answer.choices[0].message.tool_calls })

  test("a new conversation runs round → running → turn → completed", async () => {
    const { status, body } = await (async () => { const r = await ask({ model: "longcat-2.0", stream: false, messages: user("hi") }); return { status: r.status, body: await r.json() } })()
    expect(status).toBe(200)
    expect(body.choices[0].message.content).toBe("你好，收到")
    expect(body.choices[0].message.reasoning_content).toBe("思考")
    expect(body.choices[0].finish_reason).toBe("stop")
    // the gateway was told how the conversation ended
    expect(fake.state.events.map((e) => e.status)).toEqual(["running", "completed"])
    expect(fake.state.rounds[0].modelType).toBe(77)
    // a turn names its action and carries the client's fixed fields
    expect(fake.state.turns[0]).toMatchObject({ action: "turn", source: "CatX", mode: "CATX_APP", toolVersion: "2.0.2" })
  })

  test("the answer's usage is the vendor's, with the prompt count corrected", async () => {
    const r = await ask({ model: "longcat-2.0", stream: false, messages: user("hi") })
    // the frame reports prompt 12, completion 5, total 20: total minus
    // completion is the fuller prompt figure
    expect((await r.json()).usage).toEqual({ prompt_tokens: 15, completion_tokens: 5, total_tokens: 20 })
  })

  test("system and developer messages are lifted out of the conversation", async () => {
    await ask({
      model: "longcat-2.0",
      stream: false,
      messages: [{ role: "system", content: "be terse" }, { role: "developer", content: "no emojis" }, { role: "user", content: "hi" }],
    })
    const round = fake.state.rounds[0]
    expect(round.systemPromptContext).toEqual({ systemPromptOverride: "be terse" })
    expect(round.rulesMessage).toBe("no emojis")
    // only the user message is a conversation message
    expect(round.messages.map((m) => m.type)).toEqual(["user"])
  })

  test("streaming forwards each piece as it arrives and ends with stop", async () => {
    const r = await ask({ model: "longcat-2.0", stream: true, messages: user("hi") })
    expect(r.status).toBe(200)
    expect(r.headers.get("content-type")).toBe("text/event-stream")
    const text = await r.text()
    // the pieces build the answer without repeating what came before
    const pieces = [...text.matchAll(/"content":"([^"]*)"/g)].map((m) => m[1])
    expect(pieces.join("")).toBe("你好，收到")
    expect(pieces).toEqual(["你", "好", "，", "收到"])
    expect(text).toContain('"reasoning_content":"思"')
    expect(text).toContain('"finish_reason":"stop"')
    expect(text.endsWith("data: [DONE]\n\n")).toBe(true)
  })

  test("the usage frame is sent only when include_usage is asked for", async () => {
    const without = await (await ask({ model: "longcat-2.0", stream: true, messages: user("hi") })).text()
    expect(without).not.toContain('"prompt_tokens"')
    const asked = await (await ask({ model: "longcat-2.0", stream: true, stream_options: { include_usage: true }, messages: user("hi") })).text()
    expect(asked).toContain('"prompt_tokens":15')
    // the string "true" is not the boolean the option asks for
    const asText = await (await ask({ model: "longcat-2.0", stream: true, stream_options: { include_usage: "true" }, messages: user("hi") })).text()
    expect(asText).not.toContain('"prompt_tokens"')
  })

  test("a tool call comes back as tool_calls, and the conversation waits for the result", async () => {
    const r = await ask({ model: "longcat-2.0", stream: false, messages: user("please USE_TOOL"), tools })
    expect(r.status).toBe(200)
    const body = await r.json()
    expect(body.choices[0].finish_reason).toBe("tool_calls")
    expect(body.choices[0].message.tool_calls[0]).toEqual({ id: "call-1", type: "function", function: { name: "lookup", arguments: '{"q":"天气"}' } })
    // the gateway was sent the tool definition
    expect(fake.state.turns[0].toolConfigs[0]).toMatchObject({ name: "lookup", enable: true, fromClient: true })
    expect(fake.state.turns[0].availableTools).toEqual(["lookup"])
    // the turn is not closed: it waits for the result
    expect(fake.state.events.map((e) => e.status)).toEqual(["running"])
  })

  test("a tool result continues the same conversation with a turn only", async () => {
    const first = await ask({ model: "longcat-2.0", stream: false, messages: user("please USE_TOOL"), tools })
    const firstBody = await first.json()
    const roundsBefore = fake.state.rounds.length
    const second = await ask({
      model: "longcat-2.0",
      stream: false,
      tools,
      messages: [...user("please USE_TOOL"), toolCall(firstBody), { role: "tool", tool_call_id: "call-1", content: "sunny" }],
    })
    expect(second.status).toBe(200)
    expect((await second.json()).choices[0].message.content).toBe("你好，收到")
    // no new round and no new running event: the result goes to the same turn
    expect(fake.state.rounds.length).toBe(roundsBefore)
    expect(fake.state.events.filter((e) => e.status === "running")).toHaveLength(1)
    const turn = fake.state.turns.at(-1)
    expect(turn.conversationId).toBe(fake.state.rounds[0].conversationId)
    expect(turn.message.type).toBe("tool")
    expect(turn.message.content[0]).toMatchObject({ type: "tool_result", toolCallId: "call-1", toolName: "lookup", toolResult: "sunny" })
    // the continued turn is a whole answer, so the conversation closes
    expect(fake.state.events.at(-1).status).toBe("completed")
  })

  test("a streamed tool call arrives as tool_calls deltas", async () => {
    const text = await (await ask({ model: "longcat-2.0", stream: true, messages: user("please USE_TOOL"), tools })).text()
    expect(text).toContain('"id":"call-1"')
    expect(text).toContain('"name":"lookup"')
    // the arguments grow in pieces
    expect(text).toContain('"arguments":"{\\"q\\":"')
    expect(text).toContain('"arguments":"\\"天气\\"}"')
    expect(text).toContain('"finish_reason":"tool_calls"')
  })

  test("two tool calls in one answer each get their own index", async () => {
    const body = await (await ask({ model: "longcat-2.0", stream: false, messages: user("please USE_TOOL_TWICE"), tools })).json()
    expect(body.choices[0].message.tool_calls.map((call) => [call.id, call.function.arguments])).toEqual([
      ["call-1", "{}"],
      ["call-2", "{}"],
    ])
  })

  test("tool results whose call this plugin never made get a user continuation", async () => {
    // after a restart no conversation is known, so the history goes in full;
    // a round must still end with a user turn, not the tool result
    const headers = { "x-session-id": "sess-orphan-tool" }
    const orphan = {
      model: "longcat-2.0",
      stream: false,
      tools,
      messages: [
        ...user("please USE_TOOL"),
        { role: "assistant", content: null, tool_calls: [{ id: "call-1", type: "function", function: { name: "lookup", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "call-1", content: "sunny" },
      ],
    }
    const first = await ask(orphan, { headers })
    expect(first.status).toBe(200)
    const firstBody = await first.json()
    expect(firstBody.choices[0].message.content).toBe("你好，收到")
    expect(fake.state.rounds[0].messages.map((m) => m.type)).toEqual(["user", "assistant", "tool", "user"])
    expect(fake.state.rounds[0].messages.at(-1).content[0].text).toContain("工具调用")
    // the synthetic user turn is the one the gateway answers
    expect(fake.state.turns[0].message.type).toBe("user")
    expect(fake.state.turns[0].message.content[0].text).toContain("工具调用")

    // the synthetic turn stays out of the client-visible fingerprint chain:
    // the next request with the real history still reuses this conversation
    const conversation = fake.state.rounds[0].conversationId
    const second = await ask(
      {
        model: "longcat-2.0",
        stream: false,
        tools,
        messages: [...orphan.messages, { role: "assistant", content: firstBody.choices[0].message.content }, ...user("继续")],
      },
      { headers },
    )
    expect(second.status).toBe(200)
    expect(fake.state.rounds.at(-1).conversationId).toBe(conversation)
    expect(fake.state.rounds.at(-1).messages.map((m) => [m.type, m.content[0].text])).toEqual([["user", "继续"]])
  })

  test("tool_choice shapes the tools the gateway is given", async () => {
    await ask({ model: "longcat-2.0", stream: false, messages: user("hi"), tools, tool_choice: "none" })
    expect(fake.state.turns.at(-1).toolConfigs).toEqual([])
    expect(fake.state.turns.at(-1).availableTools).toEqual([])
    await ask({
      model: "longcat-2.0",
      stream: false,
      messages: user("hi"),
      tools: [...tools, { type: "function", function: { name: "other" } }],
      tool_choice: { type: "function", function: { name: "other" } },
    })
    expect(fake.state.turns.at(-1).availableTools).toEqual(["other"])
  })

  test("a malformed tool definition is refused before anything is sent", async () => {
    const strict = await ask({ model: "longcat-2.0", stream: false, messages: user("hi"), tools: [{ type: "function", function: { name: "bad name!", strict: true } }] })
    expect(strict.status).toBe(400)
    expect((await strict.json()).error.message).toContain("暂不支持")
    expect(fake.state.rounds).toHaveLength(0)
    const danger = JSON.parse('{"type":"object","properties":{"x":{"type":"string"}},"__proto__":{"polluted":true}}')
    const unsafe = await ask({ model: "longcat-2.0", stream: false, messages: user("hi"), tools: [{ type: "function", function: { name: "f", parameters: danger } }] })
    expect(unsafe.status).toBe(400)
    expect((await unsafe.json()).error.message).toContain("不允许的字段")
  })

  test("an image is sent as an image_url block", async () => {
    const r = await ask({
      model: "longcat-2.0",
      stream: false,
      messages: [{ role: "user", content: [{ type: "text", text: "look" }, { type: "image_url", image_url: { url: "data:image/png;base64,QUJD", detail: "low" } }] }],
    })
    expect(r.status).toBe(200)
    expect(fake.state.rounds[0].messages[0].content).toEqual([
      { type: "text", text: "look" },
      { type: "image_url", imageUrl: { url: "data:image/png;base64,QUJD", detail: "low" } },
    ])
  })

  test("an image the gateway cannot take is refused with a reason", async () => {
    const svg = await ask({ model: "longcat-2.0", stream: false, messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "data:image/svg+xml;base64,QUJD" } }] }] })
    expect(svg.status).toBe(400)
    expect((await svg.json()).error.message).toContain("仅支持")
    const ftp = await ask({ model: "longcat-2.0", stream: false, messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "ftp://example.com/x.png" } }] }] })
    expect(ftp.status).toBe(400)
    expect((await ftp.json()).error.message).toContain("http/https")
  })

  test("a session id makes the second turn submit only its new messages", async () => {
    const headers = { "x-session-id": "sess-abc" }
    const first = await ask({ model: "longcat-2.0", stream: false, messages: user("q1") }, { headers })
    const conversation = fake.state.rounds[0].conversationId
    const firstText = (await first.json()).choices[0].message.content
    const second = await ask(
      { model: "longcat-2.0", stream: false, messages: [...user("q1"), { role: "assistant", content: firstText }, ...user("q2")] },
      { headers },
    )
    expect(second.status).toBe(200)
    // the same conversation, and only the new user message in the round
    expect(fake.state.rounds.at(-1).conversationId).toBe(conversation)
    expect(fake.state.rounds.at(-1).messages.map((m) => [m.type, m.content[0].text])).toEqual([["user", "q2"]])
  })

  test("an edited history starts a new conversation with everything in it", async () => {
    const headers = { "x-session-id": "sess-edit" }
    const firstText = (await (await ask({ model: "longcat-2.0", stream: false, messages: user("q1") }, { headers })).json()).choices[0].message.content
    await ask({ model: "longcat-2.0", stream: false, messages: [...user("q1"), { role: "assistant", content: firstText }, ...user("q2")] }, { headers })
    const before = fake.state.rounds.at(-1).conversationId
    await ask({ model: "longcat-2.0", stream: false, messages: [...user("q1"), { role: "assistant", content: "edited" }, ...user("q2")] }, { headers })
    // the history no longer matches what this conversation produced
    expect(fake.state.rounds.at(-1).conversationId).not.toBe(before)
    expect(fake.state.rounds.at(-1).messages).toHaveLength(3)
  })

  test("a different model does not reuse the conversation", async () => {
    const headers = { "x-session-id": "sess-model" }
    const firstText = (await (await ask({ model: "longcat-2.0", stream: false, messages: user("q1") }, { headers })).json()).choices[0].message.content
    await ask({ model: "kimi-k3", stream: false, messages: [...user("q1"), { role: "assistant", content: firstText }, ...user("q2")] }, { headers })
    expect(fake.state.rounds.at(-1).modelType).toBe(83)
    expect(fake.state.rounds.at(-1).messages).toHaveLength(3)
  })

  test("a conversation the gateway still holds as running is rebuilt once", async () => {
    const headers = { "x-session-id": "sess-busy" }
    const first = await ask({ model: "longcat-2.0", stream: false, messages: user("q1") }, { headers })
    const firstText = (await first.json()).choices[0].message.content
    // the gateway's view: that conversation is still running
    fake.state.conversations.get(fake.state.rounds[0].conversationId).status = "running"
    const roundsBefore = fake.state.rounds.length
    const second = await ask(
      { model: "longcat-2.0", stream: false, messages: [...user("q1"), { role: "assistant", content: firstText }, ...user("q2")] },
      { headers },
    )
    expect(second.status).toBe(200)
    // one refused attempt, then one with the whole history in a new conversation
    expect(fake.state.rounds.length).toBe(roundsBefore + 2)
    expect(fake.state.rounds.at(-1).messages).toHaveLength(3)
  })

  test("a turn whose stream ends early is reported, not answered", async () => {
    fake.state.turnError = "truncate"
    const r = await ask({ model: "longcat-2.0", stream: false, messages: user("hi") })
    expect(r.status).toBe(502)
    expect((await r.json()).error.message).toContain("消息完成前结束")
    expect(fake.state.events.at(-1)).toMatchObject({ status: "failed" })
  })

  test("an SSE error frame surfaces as an error", async () => {
    fake.state.turnError = "sse-error"
    const text = await (await ask({ model: "longcat-2.0", stream: true, messages: user("hi") })).text()
    expect(text).toContain('"error"')
    expect(text).toContain("vendor broke")
    expect(fake.state.events.at(-1)).toMatchObject({ status: "failed" })
  })

  test("an unknown model is rejected", async () => {
    expect((await ask({ model: "not-a-model", stream: false, messages: user("hi") })).status).toBe(400)
  })

  test("a numeric model id reaches the gateway as it is", async () => {
    expect((await ask({ model: "55", stream: false, messages: user("hi") })).status).toBe(200)
    expect(fake.state.rounds[0].modelType).toBe(55)
  })

  test("a refused token says 401", async () => {
    saved = { type: "oauth", access: "gone", expires: 0, source: "manual" }
    const r = await ask({ model: "longcat-2.0", stream: false, messages: user("hi") })
    expect(r.status).toBe(401)
    expect((await r.json()).error.message).toContain("已失效")
  })

  test("only chat completions are served", async () => {
    const l = await plugin.auth.loader(getAuth)
    const res = await l.fetch("https://ai.catpaw.meituan.com/v1/embeddings", { method: "POST", body: "{}" })
    expect(res.status).toBe(404)
  })

  test("the account's uid travels with every gateway request", async () => {
    await ask({ model: "longcat-2.0", stream: false, messages: user("hi") })
    // round, running, turn and the closing event
    expect([...fake.state.uids]).toEqual(["u1", "u1", "u1", "u1"])
  })
})


describe("usage", () => {
  // the credit endpoint takes `X-Auth-Token`, not the conversation gateway's
  // `Cookie: X-Passport-Token`: sending the cookie there answers 401 / code
  // 4010, which magpie reads as the sign-in having expired
  test("reads the credit balance with X-Auth-Token", async () => {
    const usage = await plugin.auth.usage(getAuth)
    // a clean read says nothing about the sign-in: that absence is what lets
    // magpie clear a lapse (a "kept" here would leave the mark on forever)
    expect(usage.signIn).toBeUndefined()
    expect(usage.windows[0].display).toBe("1134.67 credit")
    expect(usage.plan).toBe("专业版")
    expect(fake.state.balanceCalls).toBe(1)
  })

  test("a refused token says the sign-in expired", async () => {
    saved = { type: "oauth", access: "not-the-token", expires: 0, source: "manual" }
    const usage = await plugin.auth.usage(getAuth)
    expect(usage.signIn).toBe("expired")
    expect(usage.error).toContain("重新登录")
  })

  test("a missing desktop file is not the sign-in expiring", async () => {
    const was = process.env.CATPAW_AUTH_PATH
    process.env.CATPAW_AUTH_PATH = join(tmpDir, "absent.json")
    try {
      const usage = await plugin.auth.usage(getAuth)
      expect(usage.signIn).toBe("kept")
      expect(usage.error).toContain("未找到妙手登录态文件")
    } finally {
      process.env.CATPAW_AUTH_PATH = was
    }
  })

  test("the plan's expiry and renewal are reported in the shape magpie reads", async () => {
    const usage = await plugin.auth.usage(getAuth)
    // the vendor's "2027-01-01 00:00:00" is Beijing time: 2026-12-31 16:00 UTC
    expect(usage.windows[0].expiresAt).toBe("2026-12-31T16:00:00.000Z")
    expect(usage.windows[0].renews).toBe(true)
  })

  test("a plan expiry that does not parse is left out, not guessed", async () => {
    const realFetch = globalThis.fetch
    globalThis.fetch = (input, init) =>
      String(typeof input === "string" ? input : input?.url ?? input).includes("/credit/balance")
        ? Promise.resolve(
            new Response(JSON.stringify({ code: 0, data: { availableCredits: "5", userPlan: { planName: "体验版", expireTime: "sometime soon", autoRenew: "yes" } } }), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          )
        : realFetch(input, init)
    try {
      const usage = await plugin.auth.usage(getAuth)
      expect(usage.windows[0].expiresAt).toBeUndefined()
      // only a real boolean is reported as the renewal flag
      expect(usage.windows[0].renews).toBeUndefined()
      expect(usage.windows[0].display).toBe("5 credit")
    } finally {
      globalThis.fetch = realFetch
    }
  })
})

describe("sign-in file import", () => {
  const method = () => plugin.auth.methods.find((m) => m.label.includes("auth.json"))

  test("the desktop client's whole auth.json is accepted", async () => {
    const result = await method().authorize({
      credential: JSON.stringify({ auth: { loginType: "passport", accessToken: "tok-1" }, account: { uid: "u-9", name: "小王" } }),
    })
    expect(result).toMatchObject({ type: "success", access: "tok-1", uid: "u-9", accountId: "小王" })
    expect(result.expires).toBe(0)
  })

  test("a small JSON holding just the token is accepted", async () => {
    const result = await method().authorize({ credential: JSON.stringify({ token: "tok-2" }) })
    expect(result).toMatchObject({ type: "success", access: "tok-2" })
  })

  test("content that cannot be used is refused with the reason", async () => {
    const prompt = method().prompts[0]
    expect(prompt.validate("not json")).toContain("JSON")
    expect(prompt.validate(JSON.stringify({ auth: { loginType: "sms", accessToken: "t" } }))).toContain("仅支持 passport")
    expect(prompt.validate(JSON.stringify({ hello: 1 }))).toContain("accessToken")
    expect(prompt.validate(JSON.stringify({ token: "a;b" }))).toContain("格式")
    // a valid file passes the prompt's check
    expect(prompt.validate(JSON.stringify({ token: "ok" }))).toBeUndefined()
  })
})

describe("helpers", () => {
  test("model type mapping", () => {
    expect(_internal.modelTypeOf("longcat-2.0")).toBe(77)
    expect(_internal.modelTypeOf("kimi-k3")).toBe(83)
    // a numeric id is the gateway's own model id
    expect(_internal.modelTypeOf("55")).toBe(55)
    // an unknown name falls back to the default rather than failing
    expect(_internal.modelTypeOf("unknown")).toBe(77)
  })
})
