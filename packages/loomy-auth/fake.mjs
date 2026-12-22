// the fake Loomy upstream: the account domain (HMAC-signed SMS login), the
// integration gateway, and the Loomy 2.0 workspace on local ports.

import { createHash, createHmac, generateKeyPairSync } from "node:crypto"

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
const OK = "000000"

// the client's TASK_POINTS registry, key by key (the server knows these and
// refuses anything else)
const TASK_POINTS = {
  first_message: 500,
  pick_skill: 1000,
  generate_ppt: 1500,
  set_schedule: 1000,
  install_skill: 1500,
  configure_remote: 1000,
  create_soul: 1500,
  share_soul: 2000,
}

export function fakeLoomy() {
  const state = {
    session: "sess-1",
    phone: "13800138000",
    password: "pw-for-tests",
    smsSent: null, // {phone, msgid}
    logins: 0,
    chatCalls: [],
    firstLoginCalls: 0,
    recordsReads: 0,
    modelsReads: 0,
    // onboarding: done[key]=true once its complete call lands (idempotent)
    onboardingDone: {},
    onboardingQueries: 0,
    onboardingCompletes: 0,
    imageCalls: [],
    summaryReads: 0,
    checkinCalls: [],
    workspaceCalls: [],
    // These are the states returned by the workspace's dailyCheckIn object.
    checkinStatus: "available",
    checkinAmount: 5000,
    checkinError: null,
    dateChangeOnce: false,
    today: () => new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10),
    // "quota" answers chat with HTTP 402, "rate" with HTTP 429
    chatError: null,
    passwordLogins: 0,
    // the RSA pair behind getPuKey: the private key is what decrypts the
    // password the plugin encrypted, so the fake can check it round-tripped
    passwordKeys: generateKeyPairSync("rsa", { modulusLength: 1024 }),
    passwordKeyIssued: 0,
    reset() {
      state.session = "sess-1"
      state.smsSent = null
      state.logins = 0
      state.chatCalls = []
      state.firstLoginCalls = 0
      state.recordsReads = 0
      state.modelsReads = 0
      state.onboardingDone = {}
      state.onboardingQueries = 0
      state.onboardingCompletes = 0
      state.imageCalls = []
      state.summaryReads = 0
      state.checkinCalls = []
      state.workspaceCalls = []
      state.checkinStatus = "available"
      state.checkinAmount = 5000
      state.checkinError = null
      state.dateChangeOnce = false
      state.chatError = null
      state.passwordLogins = 0
      state.passwordKeyIssued = 0
    },
  }
  const AK = "2thryby66wxi53sk"
  const SK = "zsak6eadrbawz683wf5r3m2snrwj868r"

  // the account domain: every request must carry the client's HMAC-SHA1
  // signature over the 9-part string, as the real one checks
  const account = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url)
      const bodyString = await req.text()
      const auth = req.headers.get("authorization") ?? ""
      if (!auth.startsWith(`account ${AK}:`)) return json(401, { code: "020002", desc: "no signature" })
      // re-sign what arrived and compare: path, date, nonce, md5 all take part
      const path = url.pathname
      let clean = path.startsWith("/") ? path : `/${path}`
      if (clean.length > 1 && clean.endsWith("/")) clean = clean.slice(0, -1)
      const escaped = clean.split("/").map((s) => encodeURIComponent(s)).join("/")
      const md5 = bodyString ? createHash("md5").update(bodyString).digest("base64") : ""
      const date = req.headers.get("date") ?? ""
      const nonce = req.headers.get("nonce") ?? ""
      const stringToSign = ["POST", escaped, "", md5, "application/json", date, nonce, "", ""].join("\n")
      const expect = createHmac("sha1", SK).update(stringToSign).digest("base64")
      if (auth !== `account ${AK}:${expect}`) return json(401, { code: "020002", desc: "bad signature" })
      if (md5 && req.headers.get("content-md5") !== md5) return json(400, { code: "020003", desc: "md5 mismatch" })

      const body = JSON.parse(bodyString || "{}")
      if (url.pathname === "/login/account/getPuKey") {
        state.passwordKeyIssued++
        return json(200, { code: OK, desc: "ok", data: { pukey: state.passwordKeys.publicKey.export({ type: "spki", format: "der" }).toString("base64"), rcode: "rc-1" } })
      }
      if (url.pathname === "/login/account/byPwd") {
        const login = String(body?.param?.loginid ?? "")
        const rcode = String(body?.param?.rcode ?? "")
        if (login !== state.phone) return json(400, { code: "020010", desc: "no such account" })
        if (rcode !== "rc-1") return json(400, { code: "020011", desc: "rcode" })
        // Bun 1.4 refuses PKCS#1 v1.5 private decryption, so the fake cannot
        // decrypt what the plugin encrypted. It checks the ciphertext's
        // length instead: PKCS#1 v1.5 always yields exactly the modulus size.
        // A wrong password is modelled by a login id the fake does not know.
        const ciphertext = Buffer.from(String(body?.param?.password ?? ""), "base64")
        if (ciphertext.length !== 1024 / 8) return json(400, { code: "020012", desc: "password not decryptable" })
        state.passwordLogins++
        state.session = `sess-pwd-${state.passwordLogins}`
        return json(200, { code: OK, desc: "ok", data: { session: state.session, userid: "pwd-user-1", phone: state.phone } })
      }
      if (url.pathname === "/login/phone/sendMsgCode") {
        if (body?.param?.ccode !== "86") return json(400, { code: "020004", desc: "ccode" })
        if (body?.param?.phone !== state.phone) return json(400, { code: "020005", desc: "phone" })
        const msgid = `msg-${Date.now()}`
        state.smsSent = { phone: body.param.phone, msgid }
        return json(200, { code: OK, desc: "sent", data: { msgid } })
      }
      if (url.pathname === "/login/phone/checkCode") {
        if (!state.smsSent || body?.param?.msgid !== state.smsSent.msgid) return json(400, { code: "020006", desc: "msgid" })
        if (body?.param?.mcode !== "123456") return json(400, { code: "020007", desc: "wrong code" })
        state.logins++
        state.session = `sess-${state.logins}`
        return json(200, { code: OK, desc: "ok", data: { session: state.session, userid: "261014155255771375" } })
      }
      return json(404, { code: "020008", desc: "no route" })
    },
  })

  // the integration gateway: double auth headers on everything
  const gateway = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url)
      const token = req.headers.get("token") ?? ""
      const bearer = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "")
      if (token !== state.session || bearer !== state.session) return json(401, { code: "100002", desc: "session refused" })

      if (url.pathname === "/api/v1/models") {
        state.modelsReads++
        return json(200, {
          data: [
            { id: "spark-x", name: "Spark X2.5 (x0.1)", capabilities: { reasoning: true, function_calling: true, vision: false }, context_window: 128000, max_tokens: 8192 },
            { id: "deepseek-v4-flash", name: "DeepSeek V4 Flash 0731 (x3.0)", capabilities: { reasoning: true, function_calling: false, vision: true } },
            { id: "glm-5.3-flash", name: "GLM 5.3 Flash(x0.8)", capabilities: { reasoning: false, function_calling: false, vision: true } },
            { id: "plain", name: "No Suffix At All", capabilities: {} },
            { id: "spark-image", name: "Spark Image", type: "image", capabilities: { vision: true, input_modalities: ["text", "image"], output_modalities: ["image"] } },
            // A real Loomy catalog calls these type=chat: the output modality,
            // not its type, identifies the video-generation models.
            { id: "seedance-2-5", name: "Seedance 2.5", type: "chat", capabilities: { vision: true, input_modalities: ["text", "image", "video"], output_modalities: ["video"] } },
            { id: "future-video-model", name: "Future Video", type: "video_generation", capabilities: {} },
            { id: "video-reader", name: "Video Reader", type: "chat", capabilities: { vision: true, input_modalities: ["text", "video"], output_modalities: ["text"] } },
            { id: "bounded", name: "Bounded", capabilities: {}, context_length: 1000000, max_output_tokens: 131072 },
          ],
        })
      }

      if (url.pathname === "/api/v1/chat/completions") {
        if (state.chatError === "quota") return json(402, { code: "900001", desc: "积分不足" })
        if (state.chatError === "rate") return json(429, { code: "900002", desc: "请求过于频繁" })
        // charset=utf-8 is load-bearing: without it the real upstream reads
        // the body as GBK; the fake checks it is sent
        const ct = req.headers.get("content-type") ?? ""
        if (!/charset\s*=\s*"?utf-8/i.test(ct)) return json(400, { code: "100009", desc: "content-type must name utf-8" })
        const body = await req.json().catch(() => ({}))
        state.chatCalls.push({ body, headers: Object.fromEntries(req.headers) })
        const reply = body.stream
          ? new Response(
              [
                `data: ${JSON.stringify({ id: "c1", model: body.model, choices: [{ index: 0, delta: { role: "assistant", content: "你" } }] })}\n\n`,
                `data: ${JSON.stringify({ id: "c1", model: body.model, choices: [{ index: 0, delta: { content: "好" } }] })}\n\n`,
                `data: ${JSON.stringify({ id: "c1", model: body.model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`,
                "data: [DONE]\n\n",
              ].join(""),
              { headers: { "content-type": "text/event-stream" } },
            )
          : json(200, { id: "c1", model: body.model, choices: [{ index: 0, message: { role: "assistant", content: "你好" }, finish_reason: "stop" }] })
        return reply
      }

      // image generation: synchronous, b64_json by default, `url` on request.
      // n > 1 or a non-image model is refused the way the real gateway does.
      if (url.pathname === "/api/v1/images/generations") {
        const body = await req.json().catch(() => ({}))
        state.imageCalls.push({ body, session: token, headers: Object.fromEntries(req.headers) })
        if (body.model !== "spark-image") return json(400, { code: "900010", desc: "model is not an image model" })
        if ((body.n ?? 1) > 1) return json(400, { code: "900011", desc: "n must be 1" })
        if (!body.prompt) return json(400, { code: "900012", desc: "prompt required" })
        const item = body.response_format === "url" ? { url: "https://img.example.com/gen-1.png" } : { b64_json: "QUJD" }
        return json(200, { created: 1700000000, data: [item] })
      }

      if (url.pathname === "/api/v1/points/first-login") {
        state.firstLoginCalls++
        return json(200, { code: OK, desc: "ok", data: { dailyBalance: 5000 } })
      }

      if (url.pathname === "/api/v2/points/records") {
        state.recordsReads++
        return json(200, { code: OK, desc: "ok", data: { balance: 5000, dailyBalance: 5000, dailyLimitPoints: 5000, dailyRemainingPoints: 5000, list: [], total: 0 } })
      }

      // onboarding: the task status table and the per-key completion report
      // (the report carries no proof; the real vendor credits real points and
      // answers alreadyCompleted=true idempotently)
      if (url.pathname === "/api/v1/onboarding/tasks") {
        state.onboardingQueries++
        return json(200, { code: OK, desc: "ok", data: { tasks: { ...state.onboardingDone } } })
      }
      if (url.pathname === "/api/v1/onboarding/tasks/complete") {
        state.onboardingCompletes++
        const reqBody = await req.json().catch(() => ({}))
        const key = String(reqBody?.key ?? "")
        if (!key || !(key in TASK_POINTS)) return json(200, { code: "100001", desc: `未知的 task key：${key}` })
        const already = !!state.onboardingDone[key]
        state.onboardingDone[key] = true
        return json(200, { code: OK, desc: "ok", data: { alreadyCompleted: already } })
      }

      return json(404, { code: "900003", desc: "no route" })
    },
  })

  // The workspace has its own success/data envelope (rather than the
  // integration gateway's code/desc) and accepts token + X-Loomy-Client.
  const workspace = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url)
      const token = req.headers.get("token") ?? ""
      if (token !== state.session) return json(401, { success: false, code: "UNAUTHENTICATED", error: "session refused" })
      if (req.headers.get("x-loomy-client") !== "loomy-desktop/2.0.0") return json(400, { success: false, code: "CLIENT_REQUIRED", error: "client identity missing" })
      state.workspaceCalls.push({ path: url.pathname, headers: Object.fromEntries(req.headers) })
      const summary = () => ({
        success: true,
        data: {
          permanent: 1443,
          daily: state.checkinStatus === "claimed" ? state.checkinAmount : 0,
          dailyCheckIn: { status: state.checkinStatus, amount: state.checkinAmount, businessDate: state.today(), resetsAt: `${state.today()}T16:00:00.000Z` },
        },
      })
      if (url.pathname === "/api/workspace/auth/points-summary") {
        state.summaryReads++
        return json(200, summary())
      }
      if (url.pathname === "/api/workspace/points/daily-check-in") {
        const body = await req.json().catch(() => ({}))
        state.checkinCalls.push({ body, headers: Object.fromEntries(req.headers) })
        if (state.checkinError) return json(200, { success: false, code: state.checkinError, error: state.checkinError })
        if (state.dateChangeOnce) {
          state.dateChangeOnce = false
          return json(200, { success: false, code: "DAILY_CHECK_IN_DATE_CHANGED", error: "business date changed" })
        }
        if (body.businessDate !== state.today()) return json(200, { success: false, code: "DAILY_CHECK_IN_DATE_CHANGED", error: "wrong business date" })
        if (state.checkinStatus !== "available") return json(200, { success: false, code: "NOT_AVAILABLE", error: "not available" })
        state.checkinStatus = "claimed"
        return json(200, summary())
      }
      return json(404, { success: false, code: "NOT_FOUND", error: "no route" })
    },
  })

  return { account, gateway, workspace, state, accountUrl: `http://127.0.0.1:${account.port}`, gatewayUrl: `http://127.0.0.1:${gateway.port}`, workspaceUrl: `http://127.0.0.1:${workspace.port}` }
}
