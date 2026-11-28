import assert from 'node:assert/strict'
import { test } from 'node:test'
import { resolveConfirmationSecret } from '../src/confirmation-secret.mjs'
import { createSessionLedger } from '../src/session-ledger.mjs'
import { InMemoryLedgerStore } from '../src/store.mjs'
import { sha256 } from '../src/hash.mjs'

test('unconfigured Hosts get distinct 256-bit keys; explicit keys are preserved', () => {
  const first = resolveConfirmationSecret()
  assert.match(first, /^[a-f0-9]{64}$/)
  assert.notEqual(first, resolveConfirmationSecret())
  assert.match(resolveConfirmationSecret(''), /^[a-f0-9]{64}$/)
  assert.equal(resolveConfirmationSecret('configured-key'), 'configured-key')
  assert.throws(() => resolveConfirmationSecret('  '))
})

test('ephemeral key rotation rejects pending confirmations without removing durable memories', async () => {
  const store = new InMemoryLedgerStore()
  const sessionQuery = {
    async searchSessions() { return [] },
    async readEvent() { return { workspaceId: 'w', sessionId: 's', eventSeq: 1, text: 'source' } },
  }
  const create = () => createSessionLedger({ store, sessionQuery, confirmationSecret: resolveConfirmationSecret() })
  const first = create()
  const input = { workspaceId: 'w', proposedText: 'Memory', evidence: [
    { workspaceId: 'w', sessionId: 's', eventSeq: 1, eventTime: '', snippet: 'source', contentHash: sha256('source') },
  ] }
  const saved = await first.createCandidate(input)
  const approved = await first.issueConfirmation(saved.id)
  await first.promote(saved.id, approved.token)
  const pending = await first.createCandidate(input)
  const old = await first.issueConfirmation(pending.id)
  const restarted = create()
  await assert.rejects(restarted.promote(pending.id, old.token), { code: 'invalid_confirmation' })
  assert.equal((await restarted.listMemories({ workspaceId: 'w' })).length, 1)
  const fresh = await restarted.issueConfirmation(pending.id)
  await restarted.promote(pending.id, fresh.token)
})
