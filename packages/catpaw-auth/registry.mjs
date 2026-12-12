// The conversation registry: which upstream conversation belongs to which
// client session, and which tool calls are still waiting for a result.
//
// It lives in this plugin process only. A session is reused while its
// account and model stay the same and the new history still ends with the
// messages already sent; anything else starts a fresh conversation.

const SESSION_TTL_MS = 2 * 60 * 60 * 1000
const ANONYMOUS_TTL_MS = 10 * 60 * 1000
const MAX_SESSIONS = 200
const MAX_SESSION_ID_LENGTH = 256

export function createRegistry() {
  const bySession = new Map() // session id -> record
  const byCallId = new Map() // tool_call_id -> record
  const anonymous = new Map() // conversation id -> record
  const identityOf = new Map() // account id -> uid seen last
  let inflight = new Set() // session ids with a turn running
  let clock = Date.now
  let sequence = 0

  const expired = (record) => clock() >= record.lastActiveAt + record.ttlMs

  const forget = (record) => {
    bySession.delete(record.sessionId)
    anonymous.delete(record.conversationId)
    for (const callId of record.pendingCallIds) byCallId.delete(callId)
  }

  function sweepExpired() {
    for (const record of [...bySession.values(), ...anonymous.values()]) if (expired(record)) forget(record)
  }

  // the session id a request carries, or null when it carries none
  function normalizeSessionId(raw) {
    if (typeof raw !== "string") return null
    const trimmed = raw.trim()
    if (!trimmed || trimmed.length > MAX_SESSION_ID_LENGTH) return null
    return trimmed
  }

  // whether this request may reuse its session's conversation. A session
  // that already has a turn running gets a conversation of its own.
  function claim(sessionId) {
    if (!sessionId) return true
    if (inflight.has(sessionId)) return false
    inflight.add(sessionId)
    return true
  }

  function release(sessionId) {
    if (sessionId) inflight.delete(sessionId)
  }

  // the record a request may continue, or null (with the old record dropped
  // when it no longer applies)
  function resolve(sessionId, accountId, uid, modelType) {
    sweepExpired()
    if (!sessionId) return null
    const record = bySession.get(sessionId)
    if (!record) return null
    if (record.modelType !== modelType || record.accountId !== accountId || (identityOf.get(accountId) ?? uid) !== uid) {
      forget(record)
      return null
    }
    record.lastActiveAt = clock()
    return record
  }

  function remember(sessionId, conversationId, accountId, uid, modelType) {
    const now = clock()
    const persistent = Boolean(sessionId)
    const record = {
      sessionId: sessionId ?? "",
      conversationId,
      accountId,
      uid,
      modelType,
      createdAt: now,
      lastActiveAt: now,
      ttlMs: persistent ? SESSION_TTL_MS : ANONYMOUS_TTL_MS,
      sequence: ++sequence,
      fingerprints: [],
      pendingCallIds: [],
      turnRequestId: "",
    }
    if (persistent) {
      const previous = bySession.get(sessionId)
      if (previous) forget(previous)
      bySession.set(sessionId, record)
      while (bySession.size > MAX_SESSIONS) {
        const oldest = bySession.values().next().value
        forget(oldest)
      }
    } else {
      anonymous.set(conversationId, record)
    }
    return record
  }

  // the conversation a tool result continues, found by the tool call ids it
  // answers
  function byToolCallIds(callIds, accountId) {
    sweepExpired()
    const found = new Set()
    for (const callId of callIds) {
      const record = byCallId.get(callId)
      if (record && record.accountId === accountId) found.add(record)
    }
    return found.size === 1 ? [...found][0] : null
  }

  function setPending(record, callIds) {
    for (const callId of record.pendingCallIds) byCallId.delete(callId)
    record.pendingCallIds = [...callIds]
    for (const callId of callIds) byCallId.set(callId, record)
  }

  // the account's uid changed: its conversations belong to someone else now
  function reconcile(accountId, uid) {
    const known = identityOf.get(accountId)
    identityOf.set(accountId, uid)
    if (known === undefined || known === uid) return
    for (const record of [...bySession.values(), ...anonymous.values()]) {
      if (record.accountId === accountId && record.uid !== uid) forget(record)
    }
  }

  function clearAccount(accountId) {
    for (const record of [...bySession.values(), ...anonymous.values()]) if (record.accountId === accountId) forget(record)
    identityOf.delete(accountId)
  }

  const size = () => bySession.size + anonymous.size

  return { claim, release, resolve, remember, byToolCallIds, setPending, reconcile, clearAccount, normalizeSessionId, forget, size, setClock: (fn) => (clock = fn), SESSION_TTL_MS, ANONYMOUS_TTL_MS, MAX_SESSIONS }
}
