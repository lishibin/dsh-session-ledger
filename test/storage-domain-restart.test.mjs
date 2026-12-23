import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { BackendRegistry } from '@deepseek-ai/dsh-storage'
import { defineDomain, DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { JsonStorageBackend } from '@deepseek-ai/dsh-storage-json'
import { sha256 } from '../src/hash.mjs'
import { initializeLedger } from '../src/forget-checkpoint.mjs'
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

test('an independent checkpoint rejects rolled-back markers and permits a newer ledger', async t => {
  const home = await mkdtemp(join(tmpdir(), 'ledger-checkpoint-'))
  let opened
  t.after(async () => {
    if (opened) await closeRealDomain(opened)
    await rm(home, { recursive: true, force: true })
  })
  const checkpoint = join(home, 'markers.json')
  const workspaceId = 'workspace-a'
  async function restart() {
    if (opened) await closeRealDomain(opened)
    opened = await openRealDomain(join(home, 'store'))
    return createSessionLedger({
      store: createStorageDomainAdapter(opened.domain),
      sessionQuery: createSessionQuery(), confirmationSecret: 'fixture',
    })
  }
  const original = await restart()
  const evidence = (await original.searchEvidence({ workspaceId, query: 'rollback' })).items
  const draft = await original.createCandidate({ workspaceId, proposedText: 'original rule', evidence })
  const { token } = await original.issueConfirmation(draft.id)
  const saved = await original.promote(draft.id, token)
  const candidate = await original.getCandidate(draft.id)
  await (await original.previewForget({ workspaceId, source: evidence[0] })).confirm()
  const recorded = await restart()
  await initializeLedger(recorded, { exportForgottenTo: checkpoint })
  const text = await readFile(checkpoint, 'utf8')
  const [marker] = await recorded.store.list('forgotten')
  assert.deepEqual(JSON.parse(text).keys, [marker.id])
  assert.doesNotMatch(text, /workspace-a|session-a|original rule|rollback|createdAt|confirmation/i)
  if (process.platform !== 'win32') assert.equal((await stat(checkpoint)).mode & 0o077, 0)

  // Simulate an old backup through public Domain operations only.
  await recorded.store.delete('forgotten', marker.id)
  await recorded.store.put('candidates', candidate.id, candidate)
  await recorded.store.put('memories', saved.id, saved)
  const rolledBack = await restart()
  const noOutput = join(home, 'should-not-exist')
  await assert.rejects(initializeLedger(rolledBack, { verifyForgottenFrom: checkpoint, exportForgottenTo: noOutput }),
    { code: 'incomplete_restore' })
  await assert.rejects(stat(noOutput), { code: 'ENOENT' })
  assert.deepEqual(await rolledBack.store.get('memories', saved.id), saved)
  assert.deepEqual(await rolledBack.store.list('forgotten'), [])
  const audits = await rolledBack.store.list('audit')
  assert.equal(audits.filter(row => row.action === 'source.forgotten').length, 1)

  // Bring back the authoritative markers plus another, newer choice.
  await rolledBack.store.put('forgotten', marker.id, marker)
  const newer = { ...marker, id: 'f'.repeat(64) }
  await rolledBack.store.put('forgotten', newer.id, newer)
  const mixed = await restart()
  await initializeLedger(mixed, { verifyForgottenFrom: checkpoint })
  assert.deepEqual((await mixed.exportMemories({ workspaceId })).memories, [])
  assert.equal((await mixed.listCandidateSources({ workspaceId })).total, 0)
  assert.deepEqual((await mixed.searchEvidence({ workspaceId, query: 'rollback' })).items, [])
  assert.equal((await mixed.store.list('forgotten')).length, 2)
  await assert.rejects(initializeLedger(mixed, { exportForgottenTo: checkpoint }), { code: 'checkpoint_write_failed' })
  assert.equal(await readFile(checkpoint, 'utf8'), text)
  const again = await restart()
  assert.deepEqual(await again.store.list('candidates'), [])
  assert.deepEqual(await again.store.list('memories'), [])
  await initializeLedger(again, { verifyForgottenFrom: checkpoint })
  assert.deepEqual(await again.store.list('audit'), audits)
})

test('checkpoint verification rejects malformed, corrupted and ambiguous files without a purge', async t => {
  const home = await mkdtemp(join(tmpdir(), 'ledger-invalid-checkpoint-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const path = join(home, 'check.json')
  const ledger = { recover() { assert.fail('cannot begin cleanup') } }
  const rejected = verifyForgottenFrom => assert.rejects(initializeLedger(ledger, { verifyForgottenFrom }), error => {
    assert.equal(error.code, 'invalid_checkpoint')
    assert.ok(!error.message.includes(home))
    return true
  })
  await rejected('relative.json')
  await rejected(path)
  const format = 'session_ledger/forgotten/v1'
  const id = 'a'.repeat(64)
  const json = (keys, extra) => JSON.stringify({ format, keys, checksum: sha256(JSON.stringify([format, keys])), ...extra })
  for (const data of ['{', 'null', json([id, id]), json(['f'.repeat(64), id]), json(['pending']),
    json([id], { keys: [] }), json([], { format: 'other' }), json([], { text: 'unexpected' })]) {
    await writeFile(path, data)
    await rejected(path)
  }
})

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
    const [event] = (await restored.store.list('audit', workspaceId)).filter(row => row.action === 'source.forgotten')
    assert.equal(event.targetId, (await restored.store.list('forgotten'))[0].id)
    assert.deepEqual(await restored.store.list('audit', 'workspace-b'), [])
    assert.doesNotMatch(JSON.stringify(event), /discarded rule|workspace-a|session-a|rollback/)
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
    legacy.store.forgottenEntries = async () => []
    const evidence = (await legacy.searchEvidence(search)).items
    const { id } = await legacy.createCandidate({ workspaceId, proposedText: 'old draft', evidence })
    const { token } = await legacy.issueConfirmation(id)
    const memory = await legacy.promote(id, token)

    const upgraded = await restart()
    assert.deepEqual(await upgraded.listMemories({ workspaceId }), [memory])
    const prior = await upgraded.store.list('audit')
    assert.equal(prior.length, 3)
    const review = await upgraded.previewForget({ workspaceId, memoryId: memory.id, sourceIndex: 0 })
    const remove = upgraded.store.delete
    upgraded.store.delete = async (table, key) => {
      if (table === 'candidates') throw new Error('simulated interruption')
      return remove(table, key)
    }
    await assert.rejects(review.confirm(), /simulated interruption/)
    const intent = await upgraded.store.get('forgotten', 'pending')
    assert.equal(intent.schemaVersion, 2)
    assert.doesNotMatch(JSON.stringify(intent), /workspace-a|session-a|old draft|rollback|confirmation/)
    assert.deepEqual(await upgraded.store.list('audit'), prior)
    assert.equal((await upgraded.store.list('memories')).length, 0)
    assert.equal((await upgraded.store.list('candidates')).length, 1)

    // Simulate a second outage after the event landed, before clearing the intent.
    const retry = await restart()
    const finish = retry.store.delete
    retry.store.delete = (table, key) => {
      if (table === 'forgotten' && key === 'pending') throw new Error('interrupted after audit')
      return finish(table, key)
    }
    await assert.rejects(retry.recover(), /interrupted after audit/)
    assert.deepEqual(await retry.store.get('forgotten', 'pending'), intent)
    const durableAudit = await retry.store.list('audit')
    assert.equal(durableAudit.length, prior.length + 1)

    const resumed = await restart()
    resumed.store.put = () => assert.fail('existing marker and event must not be rewritten')
    await resumed.recover()
    assert.equal(await resumed.store.get('forgotten', 'pending'), undefined)
    assert.equal((await resumed.store.list('forgotten')).length, 1)
    assert.deepEqual(await resumed.store.list('candidates'), [])
    assert.deepEqual(await resumed.listMemories({ workspaceId, includeDeleted: true }), [])
    const audit = await resumed.store.list('audit', workspaceId)
    assert.deepEqual(audit, durableAudit)
    assert.deepEqual(audit.filter(row => row.action !== 'source.forgotten'), prior)
    const recorded = audit.filter(row => row.action === 'source.forgotten')
    assert.equal(recorded.length, 1)
    assert.equal(recorded[0].id, 'forget-' + intent.auditId)
    assert.equal(recorded[0].targetId, intent.id)
    assert.equal(recorded[0].createdAt, intent.createdAt)
    assert.deepEqual(await resumed.store.get('forgotten', intent.id),
      { schemaVersion: 1, id: intent.id, createdAt: intent.createdAt })

    const restored = await restart()
    assert.deepEqual((await restored.searchEvidence(search)).items, [])
    assert.deepEqual(await restored.store.list('audit'), audit)
    await assert.rejects(restored.createCandidate({ workspaceId, proposedText: 'stale', evidence }),
      { code: 'source_forgotten' })
    assert.equal((await restored.sessionQuery.readEvent()).text, 'Keep the previous image available for deployment rollback.')
  } finally {
    if (opened) await closeRealDomain(opened)
    await rm(root, { recursive: true, force: true })
  }
})
