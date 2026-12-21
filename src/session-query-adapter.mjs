import { LedgerError } from './errors.mjs'
import { sha256 } from './hash.mjs'

function workspaceKey(header) {
  return String(header?.cwd ?? 'unscoped')
}

function isoTime(value) {
  return new Date(Number(value)).toISOString()
}

const messages = { kind: 'type', values: ['user/message', 'assistant/message'] }
const alternativesLimit = 12

async function firstVisible(matches, sessionId, isHidden, signal) {
  for (const match of matches) {
    signal?.throwIfAborted()
    if (!isHidden || !await isHidden(sessionId, match.seq)) return match
  }
}

async function searchPage(sessionQuery, request, signal) {
  const exec = signal && { signal }
  try {
    return await sessionQuery.searchSessions(request, exec)
  } catch (error) {
    signal?.throwIfAborted()
    // Opening a Web profile may create a new session during the first index
    // snapshot. Retry that read once. Never replay cursor or storage I/O errors.
    if (!request.eventFilters || request.cursor !== undefined
      || error?.code !== 'SESSION_QUERY_PERSISTENCE_FAILED' || error.cause !== undefined) throw error
    return sessionQuery.searchSessions(request, exec)
  }
}

// listSessions is newest first. Only an explicit Web search may opt into
// scanning, and each click reads at most one page of scoped sessions.
async function scanMessages(sessionQuery, workspaceId, query, limit, cursor, isHidden, signal) {
  if (typeof sessionQuery.listSessions !== 'function') {
    throw new LedgerError('session_query_unavailable', 'ctx.sessionQuery.listSessions is required for a scoped scan')
  }
  const records = await sessionQuery.listSessions(signal)
  signal?.throwIfAborted()
  const ids = records
    .filter(record => workspaceKey(record.header) === workspaceId)
    .map(record => record.header.id)
  const snapshot = sha256(JSON.stringify([query, ids]))
  if (cursor && cursor.snapshot !== snapshot) throw new LedgerError('stale_search', 'Search scope changed')
  const start = cursor?.offset ?? 0
  const batch = ids.slice(start, start + limit)
  const items = []
  for (const sessionId of batch) {
    // filterEvents has no cancellation parameter on older or current Hosts.
    signal?.throwIfAborted()
    const matches = await sessionQuery.filterEvents(sessionId, [messages, { kind: 'text', text: query }])
    const latest = await firstVisible(matches.slice(-alternativesLimit).reverse(), sessionId, isHidden, signal)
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
 * contract. Filter the canonical cwd before ranking, then check it again
 * against the source. Only the unindexed fallback needs to enumerate IDs.
 */
export function createHarnessSessionQueryAdapter(sessionQuery, { extractText = defaultExtractText, getProjections } = {}) {
  if (!sessionQuery || typeof sessionQuery.searchSessions !== 'function' || typeof sessionQuery.readEvent !== 'function') {
    throw new LedgerError('invalid_session_query', 'ctx.sessionQuery is not available')
  }
  let degraded
  // Older Hosts can have observeSession but no asynchronous range reader.
  // Establish support with one serial read before overlapping observations.
  let rangeReads = typeof sessionQuery.observeSession === 'function' ? undefined : false

  function readProjectedTitle(view) {
    // Only request the title. Older Hosts may have no registered title
    // projection. Keep title failures separate from evidence failures.
    let snapshot
    try {
      snapshot = getProjections?.(view.data, ['title'])
    } catch {
      return undefined
    }
    const meta = snapshot?.meta?.title
    if (!meta || meta.error || meta.seq !== view.cursor || snapshot.asOfSeq !== view.cursor) return undefined
    const title = snapshot.values?.title
    return title === null || typeof title === 'string' ? title : undefined
  }

  // On recent Hosts readEvent enumerates the corpus for each result. An
  // observation resolves just the matched session and pins its revision.
  // Keep candidate creation and promotion on their independent exact reads.
  async function readSource({ sessionId, seq, workspaceId, forSearch, onSessionTitle, signal }) {
    signal?.throwIfAborted()
    if (forSearch && rangeReads !== false) {
      const view = await sessionQuery.observeSession(sessionId, { projectionMode: 'none', ...(signal && { signal }) })
      try {
        signal?.throwIfAborted()
        if (view.header.id !== sessionId || workspaceKey(view.header) !== workspaceId) return
        if (typeof view.data?.readEvents === 'function') {
          rangeReads = true
          if (seq > view.cursor) return
          const [target] = await view.data.readEvents(seq, seq + 1)
          signal?.throwIfAborted()
          // A null title is definitive. An unavailable or stale projection
          // leaves the Web service free to use its regular batch title read.
          if (target?.seq === seq && onSessionTitle) {
            const title = readProjectedTitle(view)
            if (title !== undefined) onSessionTitle(sessionId, title)
          }
          return target && { session: view.header, target }
        }
        // Older observation leases have no asynchronous range reader.
        rangeReads = false
      } finally {
        view[Symbol.dispose]()
      }
    }
    return sessionQuery.readEvent({ sessionId, seq }, signal)
  }

  return {
    get concurrentSearchReads() { return rangeReads === true },
    async searchSessions({ query, limit = 20, workspaceId, cursor, messagesOnly = false, isHidden, signal }) {
      signal?.throwIfAborted()
      const scan = () => scanMessages(sessionQuery, workspaceId, query, limit, cursor, isHidden, signal)
      if (messagesOnly && cursor?.snapshot) return scan()
      const values = workspaceId === 'unscoped' ? [null, workspaceId] : [workspaceId]
      let page
      try {
        page = await searchPage(sessionQuery, {
          query,
          limit,
          ...(cursor === undefined ? {} : { cursor }),
          ...(messagesOnly ? { eventFilters: [messages] } : {}),
          sessionFilters: [{ kind: 'cwd', values }],
        }, signal)
      } catch (error) {
        signal?.throwIfAborted()
        if (messagesOnly && !cursor && error?.code === 'SESSION_QUERY_SEARCH_DISABLED'
          && typeof sessionQuery.filterEvents === 'function') {
          return scan()
        }
        if (['SESSION_QUERY_STALE_CURSOR', 'SESSION_QUERY_INVALID_CURSOR', 'SESSION_QUERY_INDEX_FAILED'].includes(error?.code)) {
          degraded = { code: error.code, reason: error.message }
        }
        throw error
      }
      const items = []
      for (const { header, bestMatch } of page.items) {
        signal?.throwIfAborted()
        if (workspaceKey(header) !== workspaceId) continue
        const sessionId = header.id
        let match = bestMatch
        if (messagesOnly && isHidden && await isHidden(sessionId, match.seq)) {
          // Grouped search returns one event per session. Only a suppressed
          // winner needs an extra bounded lookup in the same indexed session.
          if (typeof sessionQuery.searchEvents !== 'function') continue
          signal?.throwIfAborted()
          const alternatives = await sessionQuery.searchEvents({
            sessionId, query, filters: [messages], limit: alternativesLimit,
          }, signal && { signal })
          if (alternatives.session?.id !== sessionId || workspaceKey(alternatives.session) !== workspaceId) continue
          match = await firstVisible(alternatives.items, sessionId, isHidden, signal)
          if (!match) continue
        }
        items.push({ workspaceId, sessionId, eventSeq: match.seq, timestamp: isoTime(match.time), snippet: match.snippet })
      }
      return { items, nextCursor: page.nextCursor }
    },
    async readEvent(request) {
      const { workspaceId } = request
      const window = await readSource(request)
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
