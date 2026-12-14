// The conversation forwarder: decides whether a request starts a new
// conversation, continues a session's conversation, or answers a pending tool
// call; runs the request sequence the gateway expects; and turns its
// cumulative SSE frames into OpenAI chat-completion deltas.
//
// Request sequences (docs/specs/2026-12-12-catpaw-upstream-state-machine.md):
//   new conversation     round(full history) → event(running) → turn → terminal
//   session continuation  round(new messages) → event(running) → turn → terminal
//   tool continuation     turn(tool results) → terminal     (no round, no running)

import { fingerprintOf, prepareMessages, buildToolConfigs, RequestError } from "./shape.mjs"

const REQUEST_TIMEOUT_MS = 30 * 1000
const STOP_TIMEOUT_MS = 3 * 1000

const SOURCE = "CatX"
const MODE = "CATX_APP"
const TOOL_VERSION = "2.0.2"
const PERMISSION_MODE = "unsafeBypassPermissions"
const ROUND_PATH = "/api/agent/conversation/round"
const EVENT_PATH = "/api/agent/conversation/event"
const TURN_PATH = "/api/agent/conversation/turn"
const STOP_PATH = "/api/agent/conversation/turn/stop"

// A failure with the status the client should see
export class UpstreamError extends Error {
  constructor(status, message, code) {
    super(message)
    this.status = status
    this.code = code
  }
}

const isUpstreamError = (error) => error instanceof UpstreamError || error instanceof RequestError

// a status from the gateway is passed on only when it is a usable HTTP status
const errorStatus = (status) => (Number.isInteger(status) && status >= 100 && status < 600 ? status : 502)

const textOf = (value) => (typeof value === "string" ? value.trim() : "")

// ── the gateway calls ───────────────────────────────────────────────────────

async function postJson(client, path, body, timeout = REQUEST_TIMEOUT_MS) {
  const { status, text } = await client.request(path, body, "application/json", timeout)
  let payload
  try {
    payload = JSON.parse(text || "{}")
  } catch {
    throw new UpstreamError(502, `妙手 ${path} 返回了无法解析的内容（HTTP ${status}）`)
  }
  const message = textOf(payload?.msg) || textOf(payload?.message) || textOf(payload?.error?.message)
  if (status < 200 || status >= 300)
    throw new UpstreamError(status >= 400 && status < 500 ? status : 502, `妙手 ${path} 失败：HTTP ${status}${message ? ` ${message}` : ""}`, payload?.code)
  // a JSON answer may carry a business failure on HTTP 200
  const code = payload?.code
  if (typeof code === "number" && code !== 0 && code !== 200)
    throw new UpstreamError(errorStatus(payload.httpStatus), `妙手 ${path} 失败：${message || `code=${code}`}`, code)
  return payload
}

// the conversation's terminal state. A report the gateway does not take must
// not fail an answer that is already made.
async function reportTerminal(client, conversationId, status, extra = {}) {
  if (!conversationId) return
  try {
    await client.request(EVENT_PATH, { conversationId, eventType: "conversation", data: { status, ...extra } }, "application/json", REQUEST_TIMEOUT_MS)
  } catch {}
}

async function stopTurn(client, conversationId, turnRequestId) {
  if (!conversationId || !turnRequestId) return
  try {
    await client.request(STOP_PATH, { conversationId, turnRequestId }, "application/json", STOP_TIMEOUT_MS)
  } catch {}
}

// ── deciding what this request is ───────────────────────────────────────────

// When the history ends with an assistant tool call and the results that
// answer it, and those calls belong to a conversation this process started,
// the request continues that conversation.
export function continuationOf(history, registry, accountId) {
  let assistantAt = -1
  for (let index = history.length - 1; index >= 0; index--) {
    const message = history[index]
    if (message.role === "tool") continue
    if (message.role === "assistant" && Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
      assistantAt = index
      break
    }
    return null
  }
  if (assistantAt < 0) return null
  const callIds = history[assistantAt].tool_calls.map((call) => String(call.id ?? ""))
  const answered = new Set(history.slice(assistantAt + 1).map((message) => String(message.tool_call_id ?? "")))
  if (callIds.some((callId) => !answered.has(callId))) return null
  const record = registry.byToolCallIds(callIds, accountId)
  if (!record) return null
  // only the calls this record is still waiting for are continued here
  const pending = callIds.filter((callId) => record.pendingCallIds.includes(callId))
  return pending.length > 0 ? { record, callIds: pending, assistantAt } : null
}

// ── reading one turn's stream ───────────────────────────────────────────────

// the part a cumulative value adds over the one before it; null when nothing
// is new, the whole value when the gateway replaced what it had sent
function deltaSince(previous, current) {
  if (current === previous) return null
  return current.startsWith(previous) ? current.slice(previous.length) : current
}

function usageOf(frame) {
  const raw = frame?.usage ?? frame?.contextInfo?.usage
  if (!raw || typeof raw !== "object") return null
  const count = (...keys) => {
    for (const key of keys) if (typeof raw[key] === "number") return Math.round(raw[key])
    return 0
  }
  const completion = count("completion_tokens", "completionTokens")
  const reported = count("prompt_tokens", "promptTokens")
  const reportedTotal = count("total_tokens", "totalTokens")
  // the reported prompt count leaves out part of the context: total minus
  // completion is the fuller figure whenever a total was reported
  const prompt = reportedTotal > 0 ? Math.max(reported, reportedTotal - completion) : reported
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion }
}

// Reads a turn's SSE stream. Yields `{ text }`, `{ reasoning }` and
// `{ toolCalls }` deltas; when the stream ends without a failure the
// generator's return value is the assembled answer:
// `{ text, reasoning, calls, usage }`.
export async function* readTurn(stream) {
  const reader = stream.body.getReader()
  const decoder = new TextDecoder()
  let buffered = ""
  let text = ""
  let reasoning = ""
  let sawMessage = false
  let finished = false
  let latest = null
  const callIndex = new Map() // tool call id → its index in the answer
  const callArguments = new Map()
  const callNames = new Map()

  // where a data frame carries its message, and its error if it is one
  const unwrap = (frame) => {
    for (const source of [frame, frame?.data, frame?.result]) {
      const error = source?.error
      if (error && typeof error === "object") {
        const message = textOf(error.message) || textOf(error.msg) || `上游返回错误 code=${error.code ?? "?"}`
        throw new UpstreamError(errorStatus(error.httpStatus), `妙手 SSE 错误：${message}`, error.code)
      }
    }
    const code = frame?.code
    if (typeof code === "number" && code !== 0 && code !== 200)
      throw new UpstreamError(errorStatus(frame.httpStatus), `妙手 SSE 错误：${textOf(frame.msg) || textOf(frame.message) || `code=${code}`}`, code)
    for (const source of [frame, frame?.data, frame?.result]) if (source?.message && typeof source.message === "object") return source.message
    return null
  }

  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    buffered += decoder.decode(value, { stream: true })
    const lines = buffered.split("\n")
    buffered = lines.pop() ?? ""
    for (const line of lines) {
      if (!line.startsWith("data:")) continue
      const data = line.slice(5).trim()
      if (!data || data === "[DONE]") continue
      let frame
      try {
        frame = JSON.parse(data)
      } catch {
        continue
      }
      latest = frame
      const message = unwrap(frame)
      if (!message || !Array.isArray(message.content)) continue
      sawMessage = true
      if (message.finished === true) finished = true
      // this frame's cumulative values: its text blocks joined
      let textNow = ""
      let reasoningNow = ""
      for (const block of message.content) {
        if (block.type === "text") {
          textNow += block.text ?? ""
          reasoningNow += block.reasoningContent ?? block.reasoning_content ?? ""
        } else if (block.type === "tool_use" && typeof block.toolCallId === "string" && typeof block.toolName === "string") {
          const callId = block.toolCallId
          const argumentsText = typeof block.toolParams === "string" ? block.toolParams : JSON.stringify(block.toolParams ?? {})
          if (!callIndex.has(callId)) {
            callIndex.set(callId, callIndex.size)
            callNames.set(callId, block.toolName)
            yield { toolCalls: [{ index: callIndex.get(callId), id: callId, type: "function", function: { name: block.toolName, arguments: "" } }] }
          }
          // the gateway repeats the whole argument text each time
          const added = deltaSince(callArguments.get(callId) ?? "", argumentsText)
          if (added !== null) {
            callArguments.set(callId, argumentsText)
            if (added) yield { toolCalls: [{ index: callIndex.get(callId), function: { arguments: added } }] }
          }
        }
      }
      // `message.finished` closes the message, not the turn: keep reading
      // until the gateway closes the stream
      const textDelta = deltaSince(text, textNow)
      const reasoningDelta = deltaSince(reasoning, reasoningNow)
      text = textNow
      reasoning = reasoningNow
      if (textDelta) yield { text: textDelta }
      if (reasoningDelta) yield { reasoning: reasoningDelta }
    }
  }
  if (!sawMessage) throw new UpstreamError(502, "妙手上游没有返回消息")
  if (!finished) throw new UpstreamError(502, "妙手上游 SSE 在消息完成前结束")
  return {
    text,
    reasoning,
    calls: [...callIndex].map(([id, index]) => ({ index, id, name: callNames.get(id), arguments: callArguments.get(id) ?? "" })),
    usage: usageOf(latest),
  }
}

// ── running a turn and closing the conversation state ───────────────────────

// Posts one turn, reads it to the end while `onDelta` forwards each piece,
// then records what the turn left behind. `onDelta` may be a no-op.
async function runTurn(client, turn, signal, onDelta, record, registry, choice) {
  let stream
  try {
    stream = await client.stream(TURN_PATH, turn, signal)
  } catch (error) {
    await reportTerminal(client, turn.conversationId, "failed", { failReason: String(error?.message ?? error) })
    throw isUpstreamError(error) ? error : new UpstreamError(502, String(error?.message ?? error))
  }
  const iterator = readTurn(stream)
  let answer
  try {
    for (;;) {
      const { value, done } = await iterator.next()
      if (done) {
        answer = value
        break
      }
      await onDelta(value)
    }
  } catch (error) {
    await reportTerminal(client, turn.conversationId, "failed", { failReason: String(error?.message ?? error) })
    throw isUpstreamError(error) ? error : new UpstreamError(502, String(error?.message ?? error))
  }
  const calls = answer.calls
  if (choice.kind === "none" && calls.length > 0) {
    await reportTerminal(client, turn.conversationId, "failed", { failReason: "tool_choice=none 时上游仍返回了 tool_call" })
    throw new UpstreamError(502, "tool_choice=none 时上游仍返回了 tool_call")
  }
  if (choice.kind === "required" && calls.length === 0)
    throw new UpstreamError(502, "tool_choice=required 时上游未返回 tool_call")
  if (choice.kind === "function" && calls.some((call) => call.name !== choice.name))
    throw new UpstreamError(502, `tool_choice 指定了 ${choice.name}，上游却返回了其它工具`)
  if (calls.length > 0) {
    // the turn is not over upstream: it waits for the tool results
    registry.setPending(record, calls.map((call) => call.id))
  } else {
    registry.setPending(record, [])
    await reportTerminal(client, turn.conversationId, "completed")
  }
  return answer
}

// ── the request body shapes ─────────────────────────────────────────────────

const lifted = (prepared) => ({
  ...(prepared.system ? { systemPromptContext: { systemPromptOverride: prepared.system } } : {}),
  ...(prepared.rules ? { rulesMessage: prepared.rules } : {}),
})

function roundBody(conversationId, messages, modelType, prepared) {
  return {
    conversationId,
    source: SOURCE,
    messages,
    modelType,
    mode: MODE,
    permissionMode: PERMISSION_MODE,
    toolVersion: TOOL_VERSION,
    ...lifted(prepared),
  }
}

// A round's last message must be a user turn. When a tool result arrives after
// the conversation record was lost, there is no turn to continue; add one
// explicit user prompt after the result so the history is still a valid round.
const TOOL_CONTINUATION_PROMPT =
  "以上是本轮工具调用的结果。请根据这些结果继续回答用户最初的问题；如果需要继续调用工具，请直接调用。"

function roundPlan(conversation, start = 0) {
  const messages = conversation.slice(start)
  const selected = messages.length > 0 ? messages : [conversation.at(-1)]
  if (selected.at(-1)?.type === "tool") {
    const prompt = {
      type: "user",
      messageId: crypto.randomUUID(),
      content: [{ type: "text", text: TOOL_CONTINUATION_PROMPT }],
      finished: true,
    }
    return { messages: [...selected, prompt], finalMessage: prompt }
  }
  return { messages: selected, finalMessage: selected.at(-1) }
}

function turnBody(conversationId, turnRequestId, message, modelType, configs, prepared) {
  return {
    conversationId,
    turnRequestId,
    source: SOURCE,
    action: "turn",
    message,
    modelType,
    mode: MODE,
    permissionMode: PERMISSION_MODE,
    toolVersion: TOOL_VERSION,
    toolConfigs: configs,
    availableTools: configs.map((config) => config.name),
    ...lifted(prepared),
  }
}

// ── one request ─────────────────────────────────────────────────────────────

// the assistant message a finished turn amounts to, in the same shape
// `prepareMessages` gives an assistant message, so its fingerprint matches
// the one computed from the client's next request
function answerMessage(answer) {
  const content = []
  if (answer.text !== "" || answer.reasoning) content.push({ type: "text", text: answer.text, ...(answer.reasoning ? { reasoningContent: answer.reasoning } : {}) })
  for (const call of answer.calls) content.push({ type: "tool_use", toolCallId: call.id, toolName: call.name, toolParams: call.arguments })
  return { type: "assistant", content, finished: true }
}

// `client` supplies:
//   request(path, body, accept, timeout) → { status, text }
//   stream(path, body, signal)            → a Response with a body
//   modelTypeOf(modelId)                  → the gateway's numeric model id
// both already carrying the account's headers.
//
// Returns `{ answer, onDelta }`: `onDelta` forwards one stream piece at a
// time, and `answer` is the assembled result once the stream is complete.
// A caller that does not need the pieces awaits `answer` alone.
export async function converse(client, chat, registry, accountId, uid, sessionHeader, signal, onDelta = async () => {}) {
  const prepared = prepareMessages(chat.messages)
  const { configs, choice } = buildToolConfigs(chat.tools, chat.tool_choice)
  const modelType = client.modelTypeOf(chat.model)
  const sessionId = registry.normalizeSessionId(sessionHeader)
  registry.reconcile(accountId, uid)

  // a session whose turn is already running gets a conversation of its own
  const persistent = registry.claim(sessionId)
  try {
    // rule 1: answer the pending tool call in its own conversation
    const continuation = continuationOf(chat.messages, registry, accountId)
    if (continuation) {
      const record = continuation.record
      const toolMessages = prepared.conversation.filter((message) => message.type === "tool" && message.content.some((block) => continuation.callIds.includes(block.toolCallId)))
      if (toolMessages.length === 0) throw new UpstreamError(502, "工具续接没有找到对应的工具结果")
      record.pendingCallIds = record.pendingCallIds.filter((callId) => !continuation.callIds.includes(callId))
      registry.setPending(record, record.pendingCallIds)
      const turn = turnBody(record.conversationId, crypto.randomUUID(), toolMessages.at(-1), modelType, configs, prepared)
      const answer = await runTurn(client, turn, signal, onDelta, record, registry, choice)
      return { answer, mode: "tool-continuation" }
    }

    // rules 2 and 3: a round carrying only the new messages, or all of them
    let record = registry.resolve(sessionId, accountId, uid, modelType)
    if (record?.pendingCallIds.length > 0) {
      // the earlier turn still waits for results this request does not bring
      await stopTurn(client, record.conversationId, record.turnRequestId)
      await reportTerminal(client, record.conversationId, "canceled")
      registry.forget(record)
      record = null
    }
    let start = 0
    if (record) {
      const last = record.fingerprints.at(-1)
      if (last) {
        const chain = prepared.conversation.map(fingerprintOf)
        const found = chain.lastIndexOf(last)
        if (found < 0) {
          registry.forget(record)
          record = null
        } else {
          start = found + 1
        }
      }
    }
    const conversationId = record?.conversationId ?? crypto.randomUUID()
    const plan = roundPlan(prepared.conversation, record ? start : 0)
    let round
    try {
      round = await postJson(client, ROUND_PATH, roundBody(conversationId, plan.messages, modelType, prepared))
    } catch (error) {
      // a reused conversation the gateway still holds as running: drop it
      // and send the whole history to a new one, once
      if (!record || !String(error?.message ?? "").includes("执行中")) throw error
      registry.forget(record)
      const freshId = crypto.randomUUID()
      const retry = roundPlan(prepared.conversation)
      round = await postJson(client, ROUND_PATH, roundBody(freshId, retry.messages, modelType, prepared))
      record = null
      return await startTurn(freshId, null, retry.finalMessage)
    }
    return await startTurn(conversationId, record, plan.finalMessage)

    async function startTurn(id, existing, finalMessage) {
      await postJson(client, EVENT_PATH, { conversationId: id, eventType: "conversation", data: { status: "running" } })
      // a reused conversation keeps its record; a new one gets a record
      const stored = existing ?? registry.remember(persistent ? sessionId : null, id, accountId, uid, modelType)
      const turnRequestId = crypto.randomUUID()
      stored.turnRequestId = turnRequestId
      const turn = turnBody(id, turnRequestId, finalMessage, modelType, configs, prepared)
      const answer = await runTurn(client, turn, signal, onDelta, stored, registry, choice)
      // the chain: what this request sent, then the assistant answer the
      // gateway gave. The next request's history ends with that same answer,
      // so it matches the chain and only its new messages are submitted.
      stored.fingerprints = [...prepared.conversation.map(fingerprintOf), fingerprintOf(answerMessage(answer))]
      return { answer, mode: existing ? "session" : "new" }
    }
  } finally {
    registry.release(sessionId)
  }
}
