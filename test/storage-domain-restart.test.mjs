import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { BackendRegistry } from '@deepseek-ai/dsh-storage'
import { defineDomain, DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { JsonStorageBackend } from '@deepseek-ai/dsh-storage-json'
import { sha256 } from '../src/hash.mjs'
import { sessionLedgerDomainSpec } from '../src/domain-spec.mjs'
import { createSessionLedger } from '../src/session-ledger.mjs'
import { createStorageDomainAdapter } from '../src/storage-domain-adapter.mjs'

function createSessionQuery() {
  const event = {
    workspaceId: 'workspace-a',
    sessionId: 'session-a',
    eventSeq: 7,
    eventTime: '2026-01-01T00:00:00.000Z',
    text: 'Keep the previous image available for deployment rollback.',
  }
  return {
    async searchSessions() {
      return [{ ...event }]
    },
    async readEvent() {
      return { ...event }
    },
    async health() {
      return { status: 'ready', backend: 'fixture' }
    },
  }
}

async function openRealDomain(root, spec = sessionLedgerDomainSpec) {
  const backend = new JsonStorageBackend(root)
  const registry = new BackendRegistry()
  registry.register('json', backend)
  const ctx = {
    storage: { backend: registry },
    emit() {},
    logger: { warn() {} },
  }
  const facility = new DomainFacility(ctx, { backend: 'json' })
  const domain = await facility.open(spec)
  return { backend, domain }
}

async function closeRealDomain({ backend, domain }) {
  await domain.close()
  await backend.close()
}

test('real storage domain restores promoted memories after a process restart', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-session-ledger-'))
  let first
  let second
  try {
    first = await openRealDomain(root)
    const firstLedger = createSessionLedger({
      store: createStorageDomainAdapter(first.domain),
      sessionQuery: createSessionQuery(),
      confirmationSecret: 'restart-test-secret',
      now: () => Date.parse('2026-02-01T00:00:00.000Z'),
    })
    const evidence = (await firstLedger.searchEvidence({
      workspaceId: 'workspace-a',
      query: 'rollback',
    })).items
    assert.equal(evidence[0].contentHash, sha256('Keep the previous image available for deployment rollback.'))
    const candidate = await firstLedger.createCandidate({
      workspaceId: 'workspace-a',
      proposedText: 'Keep the previous image available for deployment rollback.',
      evidence,
    })
    const confirmation = await firstLedger.issueConfirmation(candidate.id)
    const memory = await firstLedger.promote(candidate.id, confirmation.token, { kind: 'workflow-rule' })
    await closeRealDomain(first)
    first = undefined

    second = await openRealDomain(root)
    const secondLedger = createSessionLedger({
      store: createStorageDomainAdapter(second.domain),
      sessionQuery: createSessionQuery(),
      confirmationSecret: 'restart-test-secret',
      now: () => Date.parse('2026-02-01T00:00:00.000Z'),
    })
    const restored = await secondLedger.listMemories({ workspaceId: 'workspace-a' })
    assert.deepEqual(restored, [memory])
    restored[0].text = 'modified by caller'
    restored[0].evidence[0].snippet = 'modified source'
    restored[0].evidence.push({ sessionId: 'unexpected' })
    assert.deepEqual(await secondLedger.listMemories({ workspaceId: 'workspace-a' }), [memory])
    assert.deepEqual(await secondLedger.listMemories({ workspaceId: 'workspace-b' }), [])
    assert.equal((await secondLedger.health()).status, 'ready')
    assert.equal((await createStorageDomainAdapter(second.domain).list('audit')).length, 3)
    await secondLedger.revoke(memory.id)
    assert.deepEqual(await secondLedger.listMemories({ workspaceId: 'workspace-a', includeRevoked: false }), [])
    await secondLedger.delete(memory.id)
    assert.deepEqual(await secondLedger.listMemories({ workspaceId: 'workspace-a' }), [])
    const [deleted] = await secondLedger.listMemories({ workspaceId: 'workspace-a', includeDeleted: true })
    assert.equal(deleted.text, '')
    assert.deepEqual(deleted.evidence, [])
  } finally {
    if (first) await closeRealDomain(first)
    if (second) await closeRealDomain(second)
    await rm(root, { recursive: true, force: true })
  }
})

test('a retained draft can be forgotten after a restart without a saved memory or an original session', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-ledger-draft-'))
  const workspaceId = 'workspace-a'
  let opened
  async function restart(sessionQuery) {
    if (opened) await closeRealDomain(opened)
    opened = await openRealDomain(root)
    return createSessionLedger({
      store: createStorageDomainAdapter(opened.domain), sessionQuery, confirmationSecret: 'fixture',
    })
  }
  try {
    const first = await restart(createSessionQuery())
    const evidence = (await first.searchEvidence({ workspaceId, query: 'rollback' })).items
    const { id } = await first.createCandidate({ workspaceId, proposedText: 'discarded rule', evidence })
    await first.dismiss(id)
    const missing = await restart({
      searchSessions() { return [] },
      readEvent() { assert.fail('no original event is available') },
    })
    assert.deepEqual((await missing.searchEvidence({ workspaceId, query: 'rollback' })).items, [])
    assert.deepEqual(await missing.listMemories({ workspaceId }), [])
    const [item] = (await missing.listCandidateSources({ workspaceId })).items
    assert.deepEqual(item.source, evidence[0])
    const plan = await missing.previewForget({ workspaceId, candidateSource: item.locator })
    assert.deepEqual(await plan.confirm(), { candidates: 1, memories: 0, cleared: 0 })

    const restored = await restart(createSessionQuery())
    assert.deepEqual((await restored.listCandidateSources({ workspaceId })).items, [])
    assert.deepEqual((await restored.searchEvidence({ workspaceId, query: 'rollback' })).items, [])
    await assert.rejects(restored.getCandidate(id), { code: 'not_found' })
  } finally {
    if (opened) await closeRealDomain(opened)
    await rm(root, { recursive: true, force: true })
  }
})

test('a three-table v1 domain upgrades in place and finishes an interrupted forget across restarts', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-ledger-forget-'))
  const { candidates, memories, audit } = sessionLedgerDomainSpec.tables
  const original = defineDomain({ name: 'session_ledger', version: 1, tables: { candidates, memories, audit } })
  const workspaceId = 'workspace-a'
  const search = { workspaceId, query: 'rollback' }
  let opened
  async function restart(spec) {
    if (opened) await closeRealDomain(opened)
    opened = await openRealDomain(root, spec)
    return createSessionLedger({
      store: createStorageDomainAdapter(opened.domain),
      sessionQuery: createSessionQuery(),
      confirmationSecret: 'fixture',
    })
  }
  try {
    const legacy = await restart(original)
    // Use the old three-table interface when seeding the pre-upgrade profile.
    const get = legacy.store.get
    legacy.store.get = (table, key) => table === 'forgotten' ? undefined : get(table, key)
    const evidence = (await legacy.searchEvidence(search)).items
    const { id } = await legacy.createCandidate({ workspaceId, proposedText: 'old draft', evidence })
    const { token } = await legacy.issueConfirmation(id)
    const memory = await legacy.promote(id, token)

    const upgraded = await restart()
    assert.deepEqual(await upgraded.listMemories({ workspaceId }), [memory])
    const review = await upgraded.previewForget({ workspaceId, memoryId: memory.id, sourceIndex: 0 })
    const remove = upgraded.store.delete
    upgraded.store.delete = async (table, key) => {
      if (table === 'candidates') throw new Error('simulated interruption')
      return remove(table, key)
    }
    await assert.rejects(review.confirm(), /simulated interruption/)
    assert.ok(await upgraded.store.get('forgotten', 'pending'))
    assert.equal((await upgraded.store.list('memories')).length, 0)
    assert.equal((await upgraded.store.list('candidates')).length, 1)

    const resumed = await restart()
    await resumed.recover()
    assert.equal(await resumed.store.get('forgotten', 'pending'), undefined)
    assert.equal((await resumed.store.list('forgotten')).length, 1)
    assert.deepEqual(await resumed.store.list('candidates'), [])
    assert.deepEqual(await resumed.listMemories({ workspaceId, includeDeleted: true }), [])
    assert.equal((await resumed.store.list('audit')).length, 3)

    const restored = await restart()
    assert.deepEqual((await restored.searchEvidence(search)).items, [])
    await assert.rejects(restored.createCandidate({ workspaceId, proposedText: 'stale', evidence }),
      { code: 'source_forgotten' })
    assert.equal((await restored.sessionQuery.readEvent()).text, 'Keep the previous image available for deployment rollback.')
  } finally {
    if (opened) await closeRealDomain(opened)
    await rm(root, { recursive: true, force: true })
  }
})
