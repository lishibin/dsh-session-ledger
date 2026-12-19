import { LedgerError } from './errors.mjs'
import { sha256 } from './hash.mjs'

// The event address survives edits and index rebuilds. Never key suppression
// by message text, a generation, or a search result's position.
function sourceAddress({ workspaceId, sessionId, eventSeq }) {
  return JSON.stringify([workspaceId, sessionId, Number(eventSeq)])
}

export function sourceKey(source) {
  return sha256(sourceAddress(source))
}

// Drafts can outlive both the original session and a deleted memory. Group
// local evidence by event address, counting each record only once per address.
export async function candidateSourcePage(store, workspaceId, page, limit) {
  const list = store.listSourceSnapshots ?? store.list
  if (typeof list !== 'function') throw new LedgerError('invalid_store', 'Listing sources requires list()')
  const scoped = async table => (await list.call(store, table, workspaceId)).filter(row => row.workspaceId === workspaceId)
  const groups = new Map()
  const parents = new Map()
  const rows = await scoped('candidates')
  rows.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id))
  for (const row of rows) {
    const seen = new Set()
    parents.set(row.id, seen)
    for (const [index, source] of row.evidence.entries()) {
      if (source.workspaceId !== workspaceId) continue
      const key = sourceAddress(source)
      if (seen.has(key)) continue
      seen.add(key)
      // The newest retained excerpt represents this address, even after edits.
      if (!groups.has(key)) {
        const locator = { candidateId: row.id, index }
        groups.set(key, { locator, source, counts: { candidates: 0, memories: 0, cleared: 0 } })
      }
      groups.get(key).counts.candidates++
    }
  }

  const total = groups.size
  const pages = Math.max(1, Math.ceil(total / limit))
  page = Math.min(page, pages)
  const visible = new Map([...groups].slice((page - 1) * limit, page * limit))
  if (visible.size) {
    for (const row of await scoped('memories')) {
      // Mirror the review's parent link, including memories whose text and
      // evidence were already cleared by an ordinary delete.
      const keys = new Set(parents.get(row.sourceCandidateId))
      for (const source of row.evidence) if (source.workspaceId === workspaceId) keys.add(sourceAddress(source))
      for (const key of keys) {
        const item = visible.get(key)
        if (!item) continue
        item.counts.memories++
        if (row.status === 'deleted') item.counts.cleared++
      }
    }
  }
  const items = [...visible.values()]
  for (const { locator, source } of items) locator.key = sourceKey(source)
  return { items, page, pages, total }
}

export async function planForget(store, workspaceId, id) {
  if (typeof store.list !== 'function' || typeof store.delete !== 'function') {
    throw new LedgerError('invalid_store', 'Forgetting requires list() and delete()')
  }
  if (await store.get('forgotten', id)) {
    throw new LedgerError('source_forgotten', 'This source has already been forgotten')
  }
  return linkedRecords(store, id, workspaceId)
}

async function linkedRecords(store, id, workspaceId) {
  // Normal reviews read only the selected workspace. On recovery the intent
  // carries only a digest, so we match across scopes using the full address.
  const inScope = row => workspaceId === undefined || row.workspaceId === workspaceId
  const linked = row => inScope(row) && row.evidence.some(source =>
    source.workspaceId === row.workspaceId && sourceKey(source) === id)
  const candidates = (await store.list('candidates', workspaceId)).filter(linked)
  const parents = new Map(candidates.map(row => [row.id, row.workspaceId]))
  // A previously deleted memory has no evidence but still points at its draft.
  const memories = (await store.list('memories', workspaceId)).filter(row =>
    linked(row) || (parents.has(row.sourceCandidateId) && parents.get(row.sourceCandidateId) === row.workspaceId))
  const versions = rows => rows.map(row => sha256(JSON.stringify(row))).sort()
  return {
    candidates: candidates.map(row => row.id),
    memories: memories.map(row => row.id),
    counts: {
      candidates: candidates.length, memories: memories.length,
      cleared: memories.filter(row => row.status === 'deleted').length,
    },
    multipleSources: [...candidates, ...memories].some(row => row.evidence.some(source => sourceKey(source) !== id)),
    fingerprint: sha256(JSON.stringify([id, versions(candidates), versions(memories)])),
  }
}

// All calls run in one Host write queue. The single pending slot is a
// write-ahead intent: a restart can finish it without retaining any text.
// Delete children first so even a memory with cleared evidence stays reachable.
async function purge(store, marker, plan) {
  for (const id of plan.memories) await store.delete('memories', id)
  for (const id of plan.candidates) await store.delete('candidates', id)
  await store.put('forgotten', marker.id, marker)
  await store.delete('forgotten', 'pending')
}

export async function resumeForgetting(store) {
  const marker = await store.get('forgotten', 'pending')
  if (marker) await purge(store, marker, await linkedRecords(store, marker.id))
}

export async function commitForget(store, workspaceId, id, fingerprint, createdAt) {
  const plan = await planForget(store, workspaceId, id)
  if (plan.fingerprint !== fingerprint) {
    throw new LedgerError('forget_changed', 'Linked records changed. Review the impact again.')
  }
  const marker = { schemaVersion: 1, id, createdAt }
  await store.put('forgotten', 'pending', marker)
  await purge(store, marker, plan)
  return plan.counts
}
