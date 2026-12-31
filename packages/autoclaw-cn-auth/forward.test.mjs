// Phase E: the forwarding chain's three defenses. A separate file from
// index.test.mjs on purpose — another change is rewriting that file in
// parallel, and this stage must not collide with it.
//
// Every case is end-to-end through the plugin's loader against the fake
// upstream (fake.mjs): we assert the body the plugin actually forwards, not an
// internal function. No network, no real token.

import { describe, test, expect, beforeAll, afterAll, beforeEach } from "bun:test"
import { Database } from "bun:sqlite"
import { rmSync, mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AutoClawAuthPlugin, _internal } from "./index.mjs"
import { fakeAutoClaw } from "./fake.mjs"

let fake
let plugin
let saved = {}
let tmpDir
let usageSeq = 0
const client = { auth: { set: async ({ body }) => (saved = body) } }
const getAuth = async () => saved

beforeAll(async () => {
  fake = fakeAutoClaw()
  tmpDir = mkdtempSync(join(tmpdir(), "autoclaw-forward-test-"))
  const dbPath = join(tmpDir, "agent2api.db")
  const db = new Database(dbPath)
  db.run("CREATE TABLE accounts (id TEXT PRIMARY KEY, provider TEXT, enabled INTEGER, data TEXT)")
  db.run("INSERT INTO accounts VALUES (?, ?, 1, ?)", [
    "user-20260001",
    "autoclaw",
    JSON.stringify({
      id: "user-20260001",
      provider: "autoclaw",
      accessToken: fake.state.access,
      refreshToken: fake.state.refresh,
      deviceId: fake.state.deviceId,
      expiresAt: Date.now() + 3600e3,
      name: "138****8000",
      userId: "20260001",
    }),
  ])
  db.close()
  process.env.AUTOCLAW_USERAPI_BASE_URL = fake.base
  process.env.AUTOCLAW_UPSTREAM_BASE_URL = fake.proxyBase
  process.env.AGENT2API_DB = dbPath
  process.env.AUTOCLAW_USERINFO_ALT_BASE_URL = "http://127.0.0.1:1"
})

afterAll(() => {
  fake.server.stop(true)
  rmSync(tmpDir, { recursive: true, force: true })
  delete process.env.AUTOCLAW_USERINFO_ALT_BASE_URL
})

beforeEach(async () => {
  fake.state.reset()
  saved = { type: "oauth", access: fake.state.access, refresh: fake.state.refresh, deviceId: fake.state.deviceId, expires: Date.now() + 3600e3, accountId: "138****8000", name: "138****8000", source: "agent2api" }
  plugin = await AutoClawAuthPlugin({ client })
  _internal.setUsageStatePath(join(tmpDir, `usage-${++usageSeq}.json`))
  _internal.campaignCache.clear()
  _internal.cardCache.clear()
})

// forward one chat body through the plugin's loader; the fake records the body
// the plugin actually sent
const call = async (body) => {
  const loader = await plugin.auth.loader(getAuth)
  return loader.fetch(`${fake.proxyBase}/chat/completions`, { method: "POST", body: JSON.stringify(body) })
}

const forwarded = () => fake.state.chatCalls.at(-1)

// the identity phrases the gate refuses and their neutral rewrites (the task's
// table, grouped by family below)
const ZCODE_RULES = [
  ["You are ZCode, an interactive agent", "You are an interactive coding agent"],
  ["an agent for ZCode", "an agent for a coding assistant"],
]
const CLAUDE_RULES = [
  ["Anthropic's Claude Agent SDK", "the agent framework"],
  ["the Claude Agent SDK", "the agent framework"],
]
const DEEPSEEK_RULES = [
  ["You are an AI agent, powered by DeepSeek Harness", "You are a helpful coding assistant"],
  // the pre-existing rule (no comma) keeps covering its own form after the
  // target changed from "powered by a local coding harness" to the neutral one
  ["You are an AI agent powered by DeepSeek Harness", "You are a helpful coding assistant"],
  ["DeepSeek Harness", "local coding harness"],
]
const CURSOR_SENTENCE_RULES = [
  ["You operate exclusively in Cursor, the world's best IDE", "You operate inside a local code editor"],
  ["You operate exclusively in Cursor", "You operate inside a local code editor"],
]
const CURSOR_PHRASE_RULES = [
  ["operating in Cursor", "operating in a local code editor"],
  ["running in Cursor", "running in a local code editor"],
  ["powered by Cursor", "powered by a local assistant"],
  ["an agent for Cursor", "an agent for a coding assistant"],
]
const CURSOR_BRAND_RULES = [
  ["You are Cursor", "You are a coding agent"],
  ["Cursor Agent", "the coding agent"],
  ["Cursor IDE", "the local IDE"],
]
const OTHER_RULES = [
  ["You are Kimi Code", "You are a coding agent"],
  ["Hermes Agent", "a coding agent"],
]
const MODEL_LINE_RULES = [
  ["You are powered by the model named", "Current model name:"],
  ["You are powered by the model", "Current model:"],
]

// assert every rule in a group rewrites the system message to its neutral form
const expectRewritten = async (rules) => {
  for (const [from, to] of rules) {
    await call({ model: "glm-5.3", stream: false, messages: [{ role: "system", content: `${from}.` }] })
    const content = forwarded().messages[0].content
    expect(content).toContain(to)
    expect(content).not.toContain(from)
  }
}

describe("forwarding: history reasoning fields (E.1)", () => {
  test("29: the three reasoning keys are removed from every message, content untouched", async () => {
    await call({
      model: "glm-5.3",
      stream: false,
      messages: [
        { role: "system", content: "sys" },
        { role: "assistant", content: "visible answer", reasoning_content: "trace-a", reasoning: "trace-b", reasoningContent: "trace-c" },
        { role: "user", content: "next" },
      ],
    })
    const messages = forwarded().messages
    const assistant = messages.find((m) => m.role === "assistant")
    expect(assistant.content).toBe("visible answer")
    expect("reasoning_content" in assistant).toBe(false)
    expect("reasoning" in assistant).toBe(false)
    expect("reasoningContent" in assistant).toBe(false)
    // the other messages and their order are untouched
    expect(messages.find((m) => m.role === "user").content).toBe("next")
    expect(messages.map((m) => m.role)).toEqual(["system", "assistant", "user"])
  })

  test("30: tool_calls keep their ids and structure, tool results keep their ids", async () => {
    const toolCalls = [
      { id: "call_1", type: "function", function: { name: "read_file", arguments: '{"path":"a"}' } },
      { id: "call_2", type: "function", function: { name: "write_file", arguments: '{"path":"b"}' } },
    ]
    await call({
      model: "glm-5.3",
      stream: false,
      messages: [
        { role: "system", content: "sys" },
        { role: "assistant", content: null, tool_calls: toolCalls, reasoning_content: "trace" },
        { role: "tool", tool_call_id: "call_1", content: "result" },
      ],
    })
    const messages = forwarded().messages
    const assistant = messages.find((m) => m.role === "assistant")
    expect(assistant.tool_calls).toEqual(toolCalls)
    expect(assistant.content).toBeNull()
    expect("reasoning_content" in assistant).toBe(false)
    const tool = messages.find((m) => m.role === "tool")
    expect(tool.tool_call_id).toBe("call_1")
    expect(tool.content).toBe("result")
    expect(messages.map((m) => m.role)).toEqual(["system", "assistant", "tool"])
  })
})

describe("forwarding: identity rewrites (E.2)", () => {
  test("31a: ZCode identity and sub-agent sentences become neutral", async () => {
    await expectRewritten(ZCODE_RULES)
  })

  test("31b: the Claude Agent SDK brand names become the agent framework", async () => {
    await expectRewritten(CLAUDE_RULES)
  })

  test("31c: DeepSeek Harness sentences and brand word become neutral", async () => {
    await expectRewritten(DEEPSEEK_RULES)
  })

  test("31d: the Cursor identity sentences become a local code editor", async () => {
    await expectRewritten(CURSOR_SENTENCE_RULES)
  })

  test("31e: the Cursor surrounding phrases become local", async () => {
    await expectRewritten(CURSOR_PHRASE_RULES)
  })

  test("31f: the Cursor brand forms become neutral", async () => {
    await expectRewritten(CURSOR_BRAND_RULES)
  })

  test("31g: Kimi Code and Hermes Agent become neutral", async () => {
    await expectRewritten(OTHER_RULES)
  })

  test("31h: pi 1.11 model line becomes `Current model:`", async () => {
    await expectRewritten(MODEL_LINE_RULES)
    await call({
      model: "glm-5.3",
      stream: false,
      messages: [
        {
          role: "system",
          content: "You are powered by the model GLM-5.4 · routing group (id: auto/glm-5.4, provider: magpie).",
        },
      ],
    })
    const content = forwarded().messages[0].content
    expect(content).toContain("Current model: GLM-5.4 · routing group (id: auto/glm-5.4, provider: magpie).")
    expect(content).not.toContain("You are powered by the model")
  })

  test("31i: pi 1.11 `named` model line becomes `Current model name:`", async () => {
    await call({
      model: "glm-5.3",
      stream: false,
      messages: [
        { role: "system", content: "You are powered by the model named GLM-5.4 (id: auto/glm-5.4)." },
      ],
    })
    const content = forwarded().messages[0].content
    expect(content).toContain("Current model name: GLM-5.4 (id: auto/glm-5.4).")
    expect(content).not.toContain("You are powered by the model named")
  })

  test("31j: pi 1.11 model line rewrites case-insensitively", async () => {
    await call({
      model: "glm-5.3",
      stream: false,
      messages: [{ role: "system", content: "you are powered by the model glm-5.4" }],
    })
    const content = forwarded().messages[0].content
    expect(content).toContain("Current model: glm-5.4")
    expect(content).not.toContain("you are powered by the model")
  })

  test("31k: pi 1.11 model line in a user message is left alone", async () => {
    const userText = "You are powered by the model GLM-5.4 · routing group (id: auto/glm-5.4, provider: magpie)."
    await call({
      model: "glm-5.3",
      stream: false,
      messages: [
        { role: "system", content: "system only" },
        { role: "user", content: userText },
      ],
    })
    const messages = forwarded().messages
    expect(messages.find((m) => m.role === "user").content).toBe(userText)
  })

  test("31l: a pi 1.11 model line after Chinese text still rewrites, Chinese intact", async () => {
    const before = "中文上下文：项目说明与技能清单"
    const after = "结尾中文：继续对话"
    await call({
      model: "glm-5.3",
      stream: false,
      messages: [
        {
          role: "system",
          content: `${before}\n\nYou are powered by the model GLM-5.4 · routing group (id: auto/glm-5.4, provider: magpie).\n\n${after}`,
        },
      ],
    })
    const content = forwarded().messages[0].content
    expect(content).toContain(before)
    expect(content).toContain(after)
    expect(content).toContain("Current model: GLM-5.4 · routing group (id: auto/glm-5.4, provider: magpie).")
    expect(content).not.toContain("You are powered by the model")
  })

  test("31m: foreign identity lines after Chinese text rewrite without cutting the Chinese", async () => {
    await call({
      model: "glm-5.3",
      stream: false,
      messages: [
        {
          role: "system",
          content: "中文前置 You are ZCode, an interactive coding agent 中文后置",
        },
      ],
    })
    const content = forwarded().messages[0].content
    expect(content).toContain("中文前置 You are an interactive coding agent 中文后置")
    expect(content).not.toContain("You are ZCode")
  })

  test("31n: a Chinese project_context with several identity lines rewrites each line verbatim", async () => {
    const projectContext = "## project_context\n项目根目录：D:/中文/项目\n技能：中文技能说明"
    await call({
      model: "glm-5.3",
      stream: false,
      messages: [
        {
          role: "system",
          content: `${projectContext}\n\nYou are powered by the model GLM-5.4 · routing group (id: auto/glm-5.4, provider: magpie).\nYou are Cursor`,
        },
      ],
    })
    const content = forwarded().messages[0].content
    expect(content).toContain(projectContext)
    expect(content).toContain("Current model: GLM-5.4 · routing group (id: auto/glm-5.4, provider: magpie).")
    expect(content).toContain("You are a coding agent")
    expect(content).not.toContain("You are powered by the model")
    expect(content).not.toContain("You are Cursor")
  })

  test("32: a bare `cursor` is not rewritten (only the IDE phrases are)", async () => {
    await call({
      model: "glm-5.3",
      stream: false,
      messages: [
        { role: "system", content: "Move the cursor to the end of the line." },
        { role: "user", content: "移动 cursor 到行尾" },
      ],
    })
    const messages = forwarded().messages
    expect(messages[0].content).toContain("Move the cursor to the end of the line.")
    expect(messages[1].content).toBe("移动 cursor 到行尾")
  })

  test("33: identity lines in user / assistant messages are left alone", async () => {
    const userText = "You are Cursor. You operate exclusively in Cursor."
    const assistantText = "You are Kimi Code and Hermes Agent"
    await call({
      model: "glm-5.3",
      stream: false,
      messages: [
        { role: "system", content: "system only" },
        { role: "user", content: userText },
        { role: "assistant", content: assistantText },
      ],
    })
    const messages = forwarded().messages
    expect(messages.find((m) => m.role === "user").content).toBe(userText)
    expect(messages.find((m) => m.role === "assistant").content).toBe(assistantText)
  })
})

describe("forwarding: the empty 406 (E.3)", () => {
  test("34: an empty 406 is a content-policy refusal with a neutral hint and no account penalty", async () => {
    fake.state.proxy406Empty = true
    const res = await call({ model: "glm-5.3", stream: false, messages: [{ role: "user", content: "hi" }] })
    // the status is passed through; only the wording is normalized
    expect(res.status).toBe(406)
    const body = await res.json()
    const message = body.error.message
    // neutral multi-direction hint, not prompt-only
    expect(message).toContain("max_tokens")
    expect(message).toContain("system")
    expect(message).toContain("请求形态")
    // never routed through the quota / banned / expired refusal path
    expect(res.headers.get("x-magpie-sign-in")).toBeNull()
    expect(message).not.toContain("额度已用完")
    expect(message).not.toContain("封禁")
    // the request never reached the upstream chat handler
    expect(fake.state.chatCalls).toHaveLength(0)
  })
})

describe("forwarding: the general agent identity clause (0.11.0)", () => {
  test("Grok released by / powered by and role-word variants are rewritten in system text", async () => {
    const sys = [
      "You are Grok 4.7 released by xAI.",
      "You are Grok 4.7 powered by xAI.",
      "You are an AI assistant, developed by Example Corp. Keep this.",
      "You are Claude, created by Anthropic.",
    ].join("\n")
    await call({ model: "glm-5.3", stream: false, messages: [{ role: "system", content: sys }] })
    const content = forwarded().messages[0].content
    expect(content).not.toContain("released by xAI")
    expect(content).not.toContain("powered by xAI")
    expect(content).not.toContain("Example Corp")
    expect(content).not.toContain("Anthropic")
    expect(content).toContain("You are a helpful coding assistant.")
    expect(content).toContain("You are a helpful coding assistant. Keep this.")
  })

  test("a Chinese prefix never shifts offsets, and mixed case still matches", async () => {
    const sys = "中文说明：保持这一段逐字不动\nYou are Grok 4.7 released by xAI.\nyOu ArE GrOk 4.7 ReLeAsEd By xAI."
    await call({ model: "glm-5.3", stream: false, messages: [{ role: "system", content: sys }] })
    const content = forwarded().messages[0].content
    expect(content).toContain("中文说明：保持这一段逐字不动\nYou are a helpful coding assistant.\nYou are a helpful coding assistant.")
  })

  test("the 8-word window and role-word requirement match upstream boundaries", async () => {
    // 7 plain words + role word as 8th, then verb: verb check runs before words >= 8
    const ok8 = "You are one two three four five six seven model powered by Vendor."
    // 8 non-role words then a role word as 9th: words >= 8 stops the match
    const tooMany = "You are one two three four five six seven eight model powered by Vendor."
    const react = "You are writing a web app built on React."
    await call({
      model: "glm-5.3",
      stream: false,
      messages: [{ role: "developer", content: `${ok8}\n${tooMany}\n${react}` }],
    })
    const msg = forwarded().messages.find((m) => m.role === "developer")
    expect(msg.content).toContain("You are a helpful coding assistant.")
    expect(msg.content).toContain(tooMany)
    expect(msg.content).toContain(react)
    expect(msg.content).not.toContain(ok8)
  })

  test("a line without a trailing period gets no period added, keeping newline and following text", async () => {
    await call({
      model: "glm-5.3",
      stream: false,
      messages: [{ role: "system", content: "You are Grok 4.7 released by xAI\nKeep cursor position" }],
    })
    expect(forwarded().messages[0].content).toContain("You are a helpful coding assistant\nKeep cursor position")
    expect(forwarded().messages[0].content).not.toContain("You are a helpful coding assistant.\nKeep cursor position")
  })

  test("a dot followed by an ASCII alphanumeric (version 4.7) is not a sentence end", async () => {
    await call({
      model: "glm-5.3",
      stream: false,
      messages: [{ role: "system", content: "You are Grok 4.7 released by xAI.com. Tail" }],
    })
    expect(forwarded().messages[0].content).toContain("You are a helpful coding assistant. Tail")
  })

  test("word-char immediately before you are skips the match", async () => {
    const text = "myyou are Grok 4.7 released by xAI."
    await call({ model: "glm-5.3", stream: false, messages: [{ role: "system", content: text }] })
    expect(forwarded().messages[0].content).toContain(text)
  })

  test("pi model lines still become Current model: via the fixed table, untouched by the general rule", async () => {
    const line = "You are powered by the model GLM-5.4 · routing group (id: auto/glm-5.4, provider: magpie)."
    await call({ model: "glm-5.3", stream: false, messages: [{ role: "system", content: line }] })
    expect(forwarded().messages[0].content).toContain(
      "Current model: GLM-5.4 · routing group (id: auto/glm-5.4, provider: magpie).",
    )
  })

  test("multimodal system text parts are rewritten while user/assistant/tool messages stay verbatim", async () => {
    const identity = "You are Grok 4.7 released by xAI."
    await call({
      model: "glm-5.3",
      stream: false,
      messages: [
        { role: "system", content: [{ type: "text", text: `前缀\n${identity}` }] },
        { role: "user", content: identity },
        { role: "assistant", content: identity },
        { role: "tool", content: identity, tool_call_id: "t1" },
      ],
    })
    const messages = forwarded().messages
    expect(messages[0].content[0].text.endsWith(`前缀\nYou are a helpful coding assistant.`)).toBe(true)
    for (const role of ["user", "assistant", "tool"]) {
      expect(messages.find((m) => m.role === role).content).toBe(identity)
    }
  })
})
