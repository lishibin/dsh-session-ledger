import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { parseArgs } from 'node:util'
import { BackendRegistry } from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { sessionLedgerDomainSpec } from '../src/domain-spec.mjs'
import { createSessionLedger } from '../src/session-ledger.mjs'
import { createStorageDomainAdapter } from '../src/storage-domain-adapter.mjs'
import { timings } from './host/report.mjs'

// Time listMemories on the real DomainFacility after loading a synthetic
// KV snapshot. Disk writes, hydration and Web serialization are out of scope.
const { values } = parseArgs({ options: { enforce: { type: 'boolean' } } })
const measurements = []
for (const workspaces of [10, 1]) {
  const count = 10000
  const memories = {}
  for (let i = 0; i < count; i++) {
    const id = 'memory-' + randomUUID()
    const workspaceId = '/demo/' + i % workspaces
    const createdAt = new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString()
    memories[id] = { id, workspaceId, text: 'The rollback image is preserved for 48 hours ' + i,
      kind: 'decision', status: 'active', sourceCandidateId: 'candidate-' + randomUUID(),
      createdAt, updatedAt: createdAt, schemaVersion: 1, evidence: [{ workspaceId,
        sessionId: 'session-' + i, eventSeq: 3, eventTime: createdAt, sourceKind: 'session-event',
        snippet: 'Preserve last deployment for 48 hours.', contentHash: '1'.repeat(64) }] }
  }
  const registry = new BackendRegistry()
  const snapshot = {
    async loadAll() { return { tables: { candidates: {}, audit: {}, memories }, global: null } },
    async close() {},
  }
  registry.register('demo', { kv: { async open() { return snapshot } }, async close() {} })
  const ctx = { storage: { backend: registry }, emit() {}, logger: { warn() {} } }
  const facility = new DomainFacility(ctx, { backend: 'demo' })
  const domain = await facility.open(sessionLedgerDomainSpec)
  try {
    const ledger = createSessionLedger({ store: createStorageDomainAdapter(domain),
      sessionQuery: { searchSessions() {}, readEvent() {} }, confirmationSecret: randomUUID() })
    const results = []
    for (let i = 0; i < 20; i++) {
      const workspaceId = '/demo/' + i % workspaces
      const started = performance.now()
      const items = await ledger.listMemories({ workspaceId })
      results.push({ ms: performance.now() - started })
      assert.equal(items.length, count / workspaces)
      assert.ok(items.every(item => item.workspaceId === workspaceId && item.evidence[0].workspaceId === workspaceId))
      // Subsequent reads must not see a caller's edits.
      items[0].evidence[0].workspaceId = 'changed by caller'
    }
    const listMs = timings(results, 'ms')
    console.log({ workspaces, count, listMs })
    measurements.push({ workspaces, count, listMs, samples: results.map(r => r.ms) })
  } finally { await domain.close() }
}

await mkdir('bench/results', { recursive: true })
const report = { generatedAt: new Date().toISOString(), node: process.version, measurements }
await writeFile('bench/results/m7-memory.json', JSON.stringify(report, null, 2) + '\n')
if (values.enforce) {
  for (const row of measurements) assert.ok(row.listMs.p95 < 100, 'Memory listing exceeded 100 ms at 10,000 records')
}
