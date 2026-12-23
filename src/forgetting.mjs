import { isDeepStrictEqual } from 'node:util'
import { LedgerError } from './errors.mjs'
import { forgetAudit, forgetIntent, forgottenRecordSchema } from './forget-audit.mjs'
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
  const { candidates, memories } = await linkedRecords(store, new Set([id]), workspaceId)
  const versions = rows => rows.map(row => sha256(JSON.stringify(row))).sort()
  return {
    ...recordIds({ candidates, memories }),
    counts: {
      candidates: candidates.length, memories: memories.length,
      cleared: memories.filter(row => row.status === 'deleted').length,
    },
    multipleSources: [...candidates, ...memories].some(row => row.evidence.some(source => sourceKey(source) !== id)),
    fingerprint: sha256(JSON.stringify([id, versions(candidates), versions(memories)])),
  }
}

function recordIds({ candidates, memories }) {
  return { candidates: candidates.map(row => row.id), memories: memories.map(row => row.id) }
}

async function linkedRecords(store, keys, workspaceId) {
  // Recovery needs only the links. Reviews fingerprint the full records.
  const list = workspaceId === undefined && store.listSourceSnapshots
    ? store.listSourceSnapshots : store.list
  const linked = row => (workspaceId === undefined || row.workspaceId === workspaceId)
    && row.evidence.some(source => source.workspaceId === row.workspaceId && keys.has(sourceKey(source)))
  const candidates = (await list.call(store, 'candidates', workspaceId)).filter(linked)
  const parents = new Map(candidates.map(row => [row.id, row.workspaceId]))
  // A previously deleted memory has no evidence but still points at its draft.
  const memories = (await list.call(store, 'memories', workspaceId)).filter(row =>
    linked(row) || (parents.has(row.sourceCandidateId) && parents.get(row.sourceCandidateId) === row.workspaceId))
  return { candidates, memories }
}

// Verify each transition through the adapter before taking the next step.
// In particular a lost intent must never be followed by a destructive write.
async function putChecked(store, table, key, value) {
  await store.put(table, key, value)
  if (!isDeepStrictEqual(await store.get(table, key), value)) {
    throw new LedgerError('invalid_store', 'Could not persist a forget record')
  }
}

async function deleteChecked(store, table, key) {
  if (await store.delete(table, key) === false || await store.get(table, key) !== undefined) {
    throw new LedgerError('invalid_store', 'Could not remove a ledger record')
  }
}

// Delete children first so even a memory with cleared evidence stays reachable.
async function removeLinked(store, { memories, candidates }) {
  for (const [table, ids] of [['memories', memories], ['candidates', candidates]]) {
    for (const id of ids) await deleteChecked(store, table, id)
  }
}

// All calls run in one Host write queue. Keep the intent until the marker
// and audit entry are durable. A crash after either write must not rewrite it.
async function finishForget(store, intent, records) {
  const marker = { schemaVersion: 1, id: intent.id, createdAt: intent.createdAt }
  const saved = await store.get('forgotten', marker.id)
  // Pre-audit v1 intents have no attribution. Finish them without inventing it.
  const audit = intent.schemaVersion === 2 ? forgetAudit(intent) : undefined
  const recorded = audit && await store.get('audit', audit.id)
  if ((saved !== undefined && !isDeepStrictEqual(saved, marker))
    || (recorded !== undefined && !isDeepStrictEqual(recorded, audit))) {
    throw new LedgerError('invalid_store', 'Conflicting forget records')
  }
  await removeLinked(store, records)
  if (!saved) await putChecked(store, 'forgotten', marker.id, marker)
  // Use the intent's exact key for both adapters and the minimal get/put store.
  if (audit && !recorded) await putChecked(store, 'audit', audit.id, audit)
  await deleteChecked(store, 'forgotten', 'pending')
}

function checkedKey(key, row) {
  if (!forgottenRecordSchema.safeParse(row).success
    || (key !== 'pending' && (row.schemaVersion !== 1 || key !== row.id))) {
    throw new LedgerError('invalid_store', 'Invalid forgotten source marker')
  }
  return row.id
}

export async function forgottenKeys(store) {
  const keys = new Set()
  if (store.forgottenEntries) {
    for (const [key, row] of await store.forgottenEntries()) keys.add(checkedKey(key, row))
  } else if (store.list) {
    // A minimal store exposes values only. Confirm each key before acting.
    const pending = await store.get('forgotten', 'pending')
    for (const row of await store.list('forgotten')) {
      const isPending = pending && isDeepStrictEqual(pending, row)
      const key = checkedKey(isPending ? 'pending' : row?.id, row)
      if (!isPending) checkedKey(key, await store.get('forgotten', key))
      keys.add(key)
    }
  }
  return keys
}

export async function resumeForgetting(store, firstUse) {
  const marker = await store.get('forgotten', 'pending')
  if (!firstUse && !marker) return
  // Restoring tables from different dates can reintroduce an already purged
  // draft. Check all markers in one pass on first use. If a delete fails,
  // the markers are still durable and the next operation retries the pass.
  const keys = firstUse ? await forgottenKeys(store) : new Set()
  if (marker) keys.add(checkedKey('pending', marker))
  if (!keys.size) return
  const records = recordIds(await linkedRecords(store, keys))
  if (marker) await finishForget(store, marker, records)
  else await removeLinked(store, records)
}

export async function commitForget(store, workspaceId, id, fingerprint, createdAt) {
  const plan = await planForget(store, workspaceId, id)
  if (plan.fingerprint !== fingerprint) {
    throw new LedgerError('forget_changed', 'Linked records changed. Review the impact again.')
  }
  const intent = forgetIntent(workspaceId, id, createdAt)
  checkedKey('pending', intent)
  await putChecked(store, 'forgotten', 'pending', intent)
  await finishForget(store, intent, plan)
  return plan.counts
}
