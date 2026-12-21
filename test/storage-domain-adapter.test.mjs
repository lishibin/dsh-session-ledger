import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BackendRegistry } from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { sessionLedgerDomainSpec } from '../src/domain-spec.mjs'
import { createStorageDomainAdapter } from '../src/storage-domain-adapter.mjs'

function fakeDomain() {
  const tables = new Map(['candidates', 'memories', 'audit', 'forgotten'].map((name) => [name, new Map()]))
  return {
    name: 'session_ledger',
    table(name) {
      const records = tables.get(name)
      return {
        get: (key) => records.get(key),
        entries: () => records.entries(),
        put: async (key, value) => { records.set(key, value) },
        delete: async (key) => records.delete(key),
      }
    },
  }
}

test('storage-domain adapter maps durable table operations', async () => {
  const adapter = createStorageDomainAdapter(fakeDomain())
  await adapter.put('memories', 'memory-1', { id: 'memory-1', text: 'rule' })
  assert.deepEqual(await adapter.get('memories', 'memory-1'), { id: 'memory-1', text: 'rule' })
  assert.deepEqual(await adapter.list('memories'), [{ id: 'memory-1', text: 'rule' }])
  await adapter.appendAudit({ id: 'audit-1', action: 'memory.created' })
  assert.equal((await adapter.list('audit'))[0].id, 'audit-1')
  assert.equal(await adapter.delete('memories', 'memory-1'), true)
  assert.equal(await adapter.get('memories', 'memory-1'), undefined)
})

test('source snapshots isolate workspaces and leave wording and confirmations in storage', async () => {
  const adapter = createStorageDomainAdapter(fakeDomain())
  for (const table of ['candidates', 'memories']) {
    for (const workspaceId of ['atlas', 'boreal']) {
      await adapter.put(table, workspaceId, {
        id: workspaceId, workspaceId, proposedText: 'private draft', text: 'private memory',
        confirmation: { confirmationId: 'private confirmation' }, evidence: [{ workspaceId, eventSeq: 3 }],
      })
    }
    const rows = await adapter.listSourceSnapshots(table, 'atlas')
    assert.deepEqual(rows.map(row => row.id), ['atlas'])
    assert.doesNotMatch(JSON.stringify(rows), /private|confirmation|proposedText/)
    rows[0].evidence[0].eventSeq = 999
    assert.equal((await adapter.get(table, 'atlas')).evidence[0].eventSeq, 3)
  }
})

test('inconsistent backup keys cannot redirect a review or restore to another record', async () => {
  const adapter = createStorageDomainAdapter(fakeDomain())
  for (const table of ['candidates', 'memories']) {
    const target = { id: 'target', workspaceId: 'boreal', evidence: [] }
    await adapter.put(table, 'target', target)
    await adapter.put(table, 'wrong', { ...target, workspaceId: 'atlas' })
    await assert.rejects(adapter.list(table, 'atlas'), { code: 'invalid_store' })
    await assert.rejects(adapter.listSourceSnapshots(table), { code: 'invalid_store' })
    assert.deepEqual(await adapter.list(table, 'boreal'), [target])
  }
})

test('storage domain refuses to open when its routed backend is missing', async () => {
  const ctx = {
    storage: { backend: new BackendRegistry() },
    emit() {},
    logger: { warn() {} },
  }
  const facility = new DomainFacility(ctx, { backend: 'json' })
  await assert.rejects(
    facility.open(sessionLedgerDomainSpec),
    (error) => error.code === 'backend-not-found',
  )
})
