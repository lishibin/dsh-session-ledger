import { LedgerError } from './errors.mjs'
import { sha256 } from './hash.mjs'

function workspaceKey(header) {
  return String(header?.cwd ?? 'unscoped')
}

function isoTime(value) {
  return new Date(Number(value)).toISOString()
}

const messages = { kind: 'type', values: ['user/message', 'assistant/message'] }

// listSessions is newest first. Only an explicit Web search may opt into
// scanning, and each click reads at most one page of scoped sessions.
async function scanMessages(sessionQuery, ids, query, limit, cursor) {
  const snapshot = sha256(JSON.stringify([query, ids]))
  if (cursor && cursor.snapshot !== snapshot) throw new LedgerError('stale_search', 'Search scope changed')
  const start = cursor?.offset ?? 0
  const batch = ids.slice(start, start + limit)
  const items = []
  for (const sessionId of batch) {
    const matches = await sessionQuery.filterEvents(sessionId, [messages, { kind: 'text', text: query }])
    const latest = matches.at(-1)
    if (latest) items.push({ sessionId, eventSeq: latest.seq })
  }
  const scanned = start + batch.length
  return {
    items,
    coverage: { scanned, total: ids.length },
    nextCursor: scanned < ids.length ? { snapshot, offset: scanned } : undefined,
  }
}

/**
 * Adapt the official ctx.sessionQuery shape to the core's explicit workspace
 * contract. The durable scope remains the canonical session cwd. The
 * adapter constrains search with session id filters
 * before querying, rather than trusting a result-side field that the official
 * SessionRecord does not expose.
 */
export function createHarnessSessionQueryAdapter(sessionQuery, { extractText = defaultExtractText } = {}) {
  if (!sessionQuery || typeof sessionQuery.searchSessions !== 'function' || typeof sessionQuery.readEvent !== 'function') {
    throw new LedgerError('invalid_session_query', 'ctx.sessionQuery is not available')
  }
  let degraded
  return {
    async searchSessions({ query, limit = 20, workspaceId, cursor, messagesOnly = false }) {
      if (typeof sessionQuery.listSessions !== 'function') {
        throw new LedgerError('session_query_unavailable', 'ctx.sessionQuery.listSessions is required for workspace scoping')
      }
      const records = await sessionQuery.listSessions()
      const sessionIds = records
        .filter((record) => workspaceKey(record.header) === workspaceId)
        .map((record) => record.header.id)
      if (messagesOnly && cursor?.snapshot) return scanMessages(sessionQuery, sessionIds, query, limit, cursor)
      if (sessionIds.length === 0) return { items: [] }
      let page
      try {
        page = await sessionQuery.searchSessions({
          query,
          limit,
          ...(cursor === undefined ? {} : { cursor }),
          ...(messagesOnly ? { eventFilters: [messages] } : {}),
          sessionFilters: [{ kind: 'id', values: sessionIds }],
        })
      } catch (error) {
        if (messagesOnly && !cursor && error?.code === 'SESSION_QUERY_SEARCH_DISABLED'
          && typeof sessionQuery.filterEvents === 'function') {
          return scanMessages(sessionQuery, sessionIds, query, limit)
        }
        if (['SESSION_QUERY_STALE_CURSOR', 'SESSION_QUERY_INVALID_CURSOR', 'SESSION_QUERY_INDEX_FAILED'].includes(error?.code)) {
          degraded = { code: error.code, reason: error.message }
        }
        throw error
      }
      return {
        items: page.items.map((hit) => ({
          workspaceId: workspaceKey(hit.header),
          sessionId: hit.header.id,
          eventSeq: hit.bestMatch.seq,
          timestamp: isoTime(hit.bestMatch.time),
          snippet: hit.bestMatch.snippet,
        })),
        nextCursor: page.nextCursor,
      }
    },
    async readEvent({ sessionId, seq, workspaceId }) {
      const window = await sessionQuery.readEvent({ sessionId, seq })
      if (!window || workspaceKey(window.session) !== workspaceId) return undefined
      const event = window.target
      return {
        workspaceId,
        sessionId: window.session.id,
        eventSeq: event.seq,
        eventTime: isoTime(event.time),
        eventType: event.type,
        text: extractText(event),
      }
    },
    async health() {
      return {
        status: degraded ? 'degraded' : 'ready',
        backend: 'ctx.sessionQuery',
        workspaceScope: 'cwd',
        ...(degraded ?? {}),
      }
    },
  }
}

function defaultExtractText(event) {
  return String(event?.text ?? event?.data?.text ?? '')
}

export { workspaceKey }
