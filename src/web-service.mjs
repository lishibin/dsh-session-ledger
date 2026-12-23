import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { LedgerError } from './errors.mjs'
import { sourceKey } from './forgetting.mjs'
import { limitText, redactSensitiveText } from './redact.mjs'

const workspace = z.string().min(1).max(256)
const id = z.uuid()
const memoryId = z.string().regex(/^memory-[a-f0-9-]{36}$/)
const kind = z.enum(['decision', 'preference', 'project-fact', 'workflow-rule', 'other'])
const command = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('workspaces') }),
  z.strictObject({ action: z.literal('search'), workspace, query: z.string().trim().min(1).max(200) }),
  z.strictObject({ action: z.literal('more'), workspace, page: id }),
  z.strictObject({ action: z.literal('preview'), workspace, source: id, text: z.string().trim().min(1).max(2000), kind }),
  z.strictObject({ action: z.literal('confirm'), workspace, review: id }),
  z.strictObject({ action: z.literal('dismiss'), workspace, review: id }),
  z.strictObject({ action: z.literal('memories'), workspace }),
  z.strictObject({ action: z.literal('candidateSources'), workspace, page: z.number().int().positive().optional() }),
  z.strictObject({
    action: z.literal('previewForget'), workspace,
    target: z.union([
      z.strictObject({ source: id }),
      z.strictObject({ candidateSource: id }),
      z.strictObject({ memoryId, sourceIndex: z.number().int().nonnegative() }),
    ]),
  }),
  z.strictObject({ action: z.literal('confirmForget'), workspace, review: id }),
  z.strictObject({ action: z.literal('cancelForget'), workspace, review: id }),
  z.strictObject({ action: z.literal('revoke'), workspace, memoryId }),
  z.strictObject({ action: z.literal('delete'), workspace, memoryId }),
])

// Keep cursors, evidence hashes and signed confirmation tokens on the Host.
// A reference is useful only to the authenticated owner in the original workspace.
function references(now, capacity) {
  const values = new Map()
  return {
    put(scope, value, expires = now() + 15 * 60_000) {
      const key = randomUUID()
      while (values.size >= capacity) values.delete(values.keys().next().value)
      values.set(key, { scope, value, expires })
      return key
    },
    discard(matches) {
      for (const [key, entry] of values) if (matches(entry.value)) values.delete(key)
    },
    get(scope, key, consume = false) {
      const entry = values.get(key)
      if (!entry || entry.scope !== scope || entry.expires <= now()) {
        throw new LedgerError('expired_reference', 'Search or review expired')
      }
      // Claim the answer before the first await. Competing clicks cannot both win.
      if (consume) values.delete(key)
      return entry.value
    },
  }
}

function sourceView({ sessionId, eventSeq, eventTime, snippet }) {
  return { sessionId, eventSeq, eventTime, snippet: redactSensitiveText(snippet) }
}

function memoryView({ id, text, kind, status, createdAt, evidence }) {
  return { id, text: redactSensitiveText(text), kind, status, createdAt, sources: evidence.map(sourceView) }
}

function displayTitle(title) {
  return title ? limitText(redactSensitiveText(title), 120) : undefined
}

async function readMissingTitles(sessionQuery, items, workspaceId, titles, signal) {
  const missing = items.map(item => item.sessionId).filter(id => !titles.has(id))
  if (!missing.length || !sessionQuery?.readTitleSnapshots) return
  const results = await sessionQuery.readTitleSnapshots(missing, signal)
  for (const result of results) {
    if (result.status !== 'fulfilled') continue
    const { session, title } = result.value
    if (session.cwd === workspaceId && missing.includes(session.id) && title?.title) titles.set(session.id, title.title)
  }
}

export function createWebService({ ledger, workspaceRegistry, sessionQuery, now = Date.now }) {
  const sources = references(now, 512)
  // Retained excerpts are for removal only. Never accept them as search hits.
  const candidateSources = references(now, 512)
  const pages = references(now, 64)
  const reviews = references(now, 64)
  const forgetReviews = references(now, 64)
  return async function dispatch(input, webSession, signal, onFirstSource) {
    const parsed = command.safeParse(input)
    if (!parsed.success) throw new LedgerError('invalid_input', 'Invalid request')
    const data = parsed.data
    if (data.action === 'workspaces') {
      return { items: workspaceRegistry.list().map(({ id, title }) => ({ id, title })) }
    }

    const record = workspaceRegistry.get(data.workspace)
    if (!record?.path) throw new LedgerError('workspace_missing', 'Select an available workspace')
    const workspaceId = record.path
    const scope = JSON.stringify([webSession, record.id, workspaceId])
    switch (data.action) {
      case 'search':
      case 'more': {
        const { query, cursor } = data.action === 'more' ? pages.get(scope, data.page) : data
        const titles = new Map()
        function checkWorkspace() {
          if (workspaceRegistry.get(data.workspace)?.path !== workspaceId) {
            throw new LedgerError('workspace_missing', 'The selected workspace changed')
          }
        }
        const result = await ledger.searchEvidence({
          workspaceId, query, cursor, limit: 12, messagesOnly: true, signal,
          onSessionTitle: (id, title) => titles.set(id, title),
          // The early excerpt can open the original, but carries no reference
          // for drafting or forgetting. Only the complete page issues those.
          onFirstSource: data.action === 'search' && onFirstSource ? (item, title) => {
            checkWorkspace()
            onFirstSource({ ...sourceView(item), title: displayTitle(title) })
          } : undefined,
        })
        signal?.throwIfAborted()
        await readMissingTitles(sessionQuery, result.items, workspaceId, titles, signal)
        signal?.throwIfAborted()
        const visible = await ledger.visibleEvidence(result.items)
        signal?.throwIfAborted()
        checkWorkspace()
        return {
          items: visible.map(item => ({
            ...sourceView(item),
            title: displayTitle(titles.get(item.sessionId)),
            source: sources.put(scope, item),
          })),
          coverage: result.coverage,
          next: result.nextCursor === undefined ? undefined : pages.put(scope, { query, cursor: result.nextCursor }),
        }
      }
      case 'preview': {
        const evidence = [sources.get(scope, data.source)]
        const candidate = await ledger.createCandidate({ workspaceId, evidence, proposedText: data.text })
        const issued = await ledger.issueConfirmation(candidate.id)
        const expires = Math.min(Date.parse(issued.expiresAt), now() + 10 * 60_000)
        const review = reviews.put(scope, {
          id: candidate.id, token: issued.token, kind: data.kind, key: sourceKey(evidence[0]),
        }, expires)
        return {
          review, expires, kind: data.kind, text: issued.candidate.proposedText,
          sources: issued.candidate.evidence.map(sourceView),
        }
      }
      case 'confirm':
      case 'dismiss': {
        const answer = reviews.get(scope, data.review, true)
        if (data.action === 'dismiss') {
          await ledger.dismiss(answer.id)
          return { status: 'dismissed' }
        }
        const memory = await ledger.promote(answer.id, answer.token, { kind: answer.kind })
        return memoryView(memory)
      }
      case 'memories': {
        const items = await ledger.listMemories({ workspaceId, includeRevoked: true })
        return { items: items.map(memoryView).sort((a, b) => b.createdAt.localeCompare(a.createdAt)) }
      }
      case 'candidateSources': {
        const { items, page, pages, total } = await ledger.listCandidateSources({ workspaceId, page: data.page })
        return {
          page, pages, total,
          items: items.map(({ locator, source, counts }) => ({
            ...sourceView(source), counts, candidateSource: candidateSources.put(scope, locator),
          })),
        }
      }
      case 'previewForget': {
        let target = data.target
        if (target.source) target = { source: sources.get(scope, target.source) }
        else if (target.candidateSource) target = { candidateSource: candidateSources.get(scope, target.candidateSource) }
        const { source, counts, multipleSources, confirm, expires } = await ledger.previewForget({ workspaceId, ...target })
        const review = forgetReviews.put(scope, { key: sourceKey(source), confirm }, expires)
        return { review, expires, counts, multipleSources, source: sourceView(source) }
      }
      case 'cancelForget':
      case 'confirmForget': {
        const { key, confirm } = forgetReviews.get(scope, data.review, true)
        if (data.action === 'cancelForget') return { status: 'canceled' }
        const counts = await confirm()
        sources.discard(item => sourceKey(item) === key)
        candidateSources.discard(item => item.key === key)
        reviews.discard(item => item.key === key)
        forgetReviews.discard(item => item.key === key)
        return { status: 'forgotten', counts }
      }
      case 'revoke':
      case 'delete': {
        const memory = await ledger[data.action](data.memoryId, { workspaceId })
        return { status: memory.status }
      }
    }
  }
}
