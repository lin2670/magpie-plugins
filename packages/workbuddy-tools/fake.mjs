// the fake WorkBuddy upstream: agentic_search (an SSE stream), webfetch
// (JSON) and the billing meter, on one Bun.serve. Every call is recorded, so
// the tests assert what the plugin actually sent (headers, bodies, which
// account's token went out) rather than only the tool's answer.
//
// Behaviour is changed per test through `state`:
//   searchMode:  "full"    — the whole agent loop, `done` with synthesis
//                "truncate" — half the stream, then the connection closes
//                "garbage"  — a bad JSON frame in the middle, then `done`
//   searchStatus: a number makes agentic_search answer it instead (401/403)
//   fetchFor:    { "<access>": 401 } fails webfetch with that status for a
//                token, 200 otherwise; the JSON names the account it answered
//   credits:     the TotalCredits the meter reports
//   meterFails:  the meter answers 500

const json = (status, body) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

// sse is a hand-written agent loop: progress, a synthesis delta, the done
// frame whose synthesis.content is the answer.
const sse = (query) =>
  [
    "event: iteration",
    'data: {"iteration":1,"max_iterations":3}',
    "",
    "event: tool_result",
    'data: {"tool":"web_search","status":"success","items_count":8}',
    "",
    "event: tool_result",
    'data: {"tool":"web_fetch","status":"success","items_count":1}',
    "",
    "event: tool_result",
    'data: {"tool":"web_search","status":"success","items_count":5}',
    "",
    "event: synthesis_delta",
    'data: {"delta":"答案前半段。"}',
    "",
    'event: synthesis_delta',
    'data: {"delta":"答案后半段。"}',
    "",
    "event: done",
    `data: ${JSON.stringify({ synthesis: { content: `关于「${query}」的综合答案。` }, sources: ["example.com", "example.com", "openai.com"] })}`,
    "",
  ].join("\n")

export function fakeWorkBuddy() {
  const state = {
    searchMode: "full",
    searchStatus: 0,
    searchBody: null,
    fetchFor: {},
    fetchStatus: 0,
    fetchBody: null,
    credits: 100,
    meterFails: false,
    calls: { search: [], fetch: [], meter: [] },
    reset() {
      state.searchMode = "full"
      state.searchStatus = 0
      state.searchBody = null
      state.fetchFor = {}
      state.fetchStatus = 0
      state.fetchBody = null
      state.credits = 100
      state.meterFails = false
      state.calls = { search: [], fetch: [], meter: [] }
    },
  }

  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url)
      const auth = req.headers.get("authorization") ?? ""
      const access = auth.replace(/^Bearer\s+/i, "")
      const body = req.method === "POST" ? await req.text() : ""

      if (url.pathname === "/agenttool/v1/agentic_search") {
        state.calls.search.push({ access, headers: Object.fromEntries(req.headers), body })
        if (state.searchStatus) return json(state.searchStatus, { code: state.searchStatus, msg: "refused" })
        let parsed = {}
        try {
          parsed = JSON.parse(body)
        } catch {}
        state.searchBody = parsed
        if (state.searchMode === "truncate") {
          const frames = sse(parsed.query ?? "")
          const half = frames.slice(0, Math.floor(frames.length / 2))
          return new Response(half, { status: 200, headers: { "content-type": "text/event-stream" } })
        }
        if (state.searchMode === "garbage") {
          const frames = sse(parsed.query ?? "").replace('data: {"delta":"答案前半段。"}', "data: not-json{{")
          return new Response(frames, { status: 200, headers: { "content-type": "text/event-stream" } })
        }
        return new Response(sse(parsed.query ?? ""), { status: 200, headers: { "content-type": "text/event-stream" } })
      }

      if (url.pathname === "/agenttool/v1/webfetch") {
        state.calls.fetch.push({ access, headers: Object.fromEntries(req.headers), body })
        if (state.fetchStatus) return json(state.fetchStatus, { code: state.fetchStatus, msg: "refused" })
        const refused = state.fetchFor[access] ?? 200
        if (refused !== 200) return json(refused, { code: refused, msg: "unauthorized" })
        let parsed = {}
        try {
          parsed = JSON.parse(body)
        } catch {}
        state.fetchBody = parsed
        return json(200, { code: 0, data: { title: `Fetched by ${access}`, content: `正文 of ${parsed.url}` } })
      }

      if (url.pathname === "/billing/meter/get-user-resource-summary") {
        state.calls.meter.push({ access, headers: Object.fromEntries(req.headers), body })
        if (state.meterFails) return json(500, { code: 500, msg: "meter down" })
        return json(200, { code: 0, data: { TotalCredits: state.credits, Packages: [] } })
      }

      return json(404, { code: 404, msg: "not found" })
    },
  })

  return { state, server, url: `http://127.0.0.1:${server.port}` }
}
