import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createSessionLedger, InMemoryLedgerStore } from '../src/index.mjs'
import { sourceKey } from '../src/forgetting.mjs'

const workspaceId = 'atlas'
const other = 'boreal'
function fixture() {
  let now = Date.UTC(2026, 11, 18)
  const store = new InMemoryLedgerStore()
  const events = [1, 2].map(eventSeq => ({
    sessionId: 'same-session', eventSeq, eventTime: new Date(now).toISOString(),
    text: 'identical source text', sourceGeneration: 'original',
  }))
  const reads = []
  const sessionQuery = {
    async searchSessions() {
      return { items: events, nextCursor: 'continue', coverage: { scanned: 2, total: 3 } }
    },
    async readEvent({ workspaceId, seq }) {
      reads.push(seq)
      return { workspaceId, ...events.find(row => row.eventSeq === Number(seq)) }
    },
  }
  const start = () => createSessionLedger({ store, sessionQuery, confirmationSecret: 'fixture', now: () => now })
  const ledger = start()
  const search = (scope = workspaceId) => ledger.searchEvidence({ workspaceId: scope, query: 'source' })
  const draft = (evidence, proposedText = 'derived rule') =>
    ledger.createCandidate({ workspaceId: evidence[0].workspaceId, proposedText, evidence })
  async function save(evidence, text) {
    const candidate = await draft(evidence, text)
    const { token } = await ledger.issueConfirmation(candidate.id)
    return ledger.promote(candidate.id, token)
  }
  return { ledger, store, start, search, draft, save, sessionQuery, events, reads, tick(ms) { now += ms } }
}

test('a confirmed forget appends one content-free event scoped to the reviewed source', async () => {
  const { ledger, store, search, start, tick } = fixture()
  const [first, second] = (await search()).items
  const [foreign] = (await search(other)).items
  const { confirm } = await ledger.previewForget({ workspaceId, source: first })
  const stale = await ledger.previewForget({ workspaceId, source: first })
  assert.deepEqual(await store.list('audit'), [])
  tick(1000)
  await confirm()
  await assert.rejects(confirm(), { code: 'expired_reference' })
  await assert.rejects(stale.confirm(), { code: 'source_forgotten' })
  const [event] = await store.list('audit', workspaceId)
  assert.match(event.id, /^forget-[0-9a-f-]{36}$/)
  assert.match(event.workspaceId, /^sha256:[0-9a-f]{64}$/)
  assert.deepEqual(event, {
    id: event.id, action: 'source.forgotten', targetId: sourceKey(first), workspaceId: event.workspaceId,
    createdAt: '2026-12-18T00:00:01.000Z',
    details: { schemaVersion: 1, scope: 'workspace-event', primitive: 'ledger-forget', authorizer: 'local-reviewer' },
  })
  assert.deepEqual(await store.list('audit'), [event])
  assert.deepEqual(await store.list('audit', other), [])
  assert.doesNotMatch(JSON.stringify(event), /atlas|same-session|identical source text|original/)
  assert.ok(!JSON.stringify(event).includes(first.contentHash))

  // Identical text at another event or in another workspace is a distinct decision.
  await (await ledger.previewForget({ workspaceId, source: second })).confirm()
  await (await ledger.previewForget({ workspaceId: other, source: foreign })).confirm()
  await start().recover()
  const all = await store.list('audit')
  assert.deepEqual(all[0], event)
  assert.deepEqual(all.map(row => row.targetId), [first, second, foreign].map(sourceKey))
  assert.equal(new Set(all.map(row => row.id)).size, 3)
  assert.deepEqual(await store.list('audit', workspaceId), all.slice(0, 2))
  assert.deepEqual(await store.list('audit', other), [all[2]])
})

test('forget removes whole linked records in every state, keeps unrelated sources and blocks stale evidence', async () => {
  const { store, search, ledger, draft, save, events, reads, tick } = fixture()
  const { items: [source, another] } = await search()
  const [foreign] = (await search(other)).items
  const active = await save([source, another])
  const revoked = await save([source])
  await ledger.revoke(revoked.id)
  const deleted = await save([source])
  await ledger.delete(deleted.id)
  assert.equal((await ledger.getCandidate(deleted.sourceCandidateId)).proposedText, 'derived rule')
  const expired = await draft([source])
  tick(86_400_000)
  await assert.rejects(ledger.issueConfirmation(expired.id), { code: 'candidate_expired' })
  await ledger.dismiss((await draft([source])).id)
  const stale = await draft([source])
  const { token } = await ledger.issueConfirmation(stale.id)
  await draft([source, source])
  const retained = await save([another], 'keep this')
  const elsewhere = await save([foreign], 'foreign rule')

  const plan = await ledger.previewForget({ workspaceId, source })
  assert.deepEqual(plan.counts, { candidates: 7, memories: 3, cleared: 1 })
  assert.equal(plan.multipleSources, true)
  assert.equal((await ledger.listMemories({ workspaceId, includeDeleted: true })).length, 4)
  assert.deepEqual(await store.list('forgotten'), [])
  const prior = await store.list('audit')
  reads.length = 0
  assert.deepEqual(await plan.confirm(), plan.counts)
  await assert.rejects(plan.confirm(), { code: 'expired_reference' })
  await assert.rejects(ledger.getCandidate(active.sourceCandidateId), { code: 'not_found' })
  await assert.rejects(ledger.promote(stale.id, token), { code: 'not_found' })
  await assert.rejects(draft([{ ...source, eventSeq: '1' }]), { code: 'source_forgotten' })
  await assert.rejects(ledger.previewForget({ workspaceId, source }), { code: 'source_forgotten' })
  assert.deepEqual(reads, [])
  assert.deepEqual((await ledger.exportMemories({ workspaceId, includeDeleted: true })).memories, [retained])
  assert.deepEqual(await ledger.listMemories({ workspaceId: other }), [elsewhere])
  assert.equal((await store.list('candidates')).length, 2)
  const markers = await store.list('forgotten')
  assert.equal(markers.length, 1)
  assert.deepEqual(Object.keys(markers[0]).sort(), ['createdAt', 'id', 'schemaVersion'])
  assert.match(markers[0].id, /^[a-f0-9]{64}$/)
  const audit = await store.list('audit')
  assert.deepEqual(audit.slice(0, -1), prior)
  assert.equal(audit.at(-1).action, 'source.forgotten')
  assert.equal(audit.at(-1).targetId, markers[0].id)
  assert.doesNotMatch(JSON.stringify([markers, await store.list('audit')]), /derived rule|same-session|identical source text/)

  // A fresh index can return the event under a new generation with different text.
  assert.equal(events[0].text, 'identical source text')
  Object.assign(events[0], { text: 'edited source', sourceGeneration: 'reindexed' })
  const page = await search()
  assert.deepEqual(page.items, [another])
  assert.deepEqual(page.coverage, { scanned: 2, total: 3 })
  assert.equal(page.nextCursor, 'continue')
  assert.deepEqual(reads, [2])
  assert.equal((await search(other)).items.length, 2)
})

test('draft sources group by event, use the latest excerpt and count distinct records only in this workspace', async () => {
  const { search, ledger, draft, save, events, tick, store } = fixture()
  const { items: [first, second] } = await search()
  await save([(await search(other)).items[0]])
  const revoked = await save([first, first, second])
  await ledger.revoke(revoked.id)
  const deleted = await save([first])
  await ledger.delete(deleted.id)
  const expired = await draft([first])
  tick(86_400_000)
  await assert.rejects(ledger.issueConfirmation(expired.id), { code: 'candidate_expired' })
  events[0].text = 'new source text'
  const [latest] = (await search()).items
  await ledger.dismiss((await draft([latest, latest])).id)

  // A minimal store can ignore the optional workspace filter.
  const list = store.list.bind(store)
  store.list = table => list(table)
  const { items, total } = await ledger.listCandidateSources({ workspaceId })
  assert.equal(total, 2)
  assert.deepEqual(items.map(item => item.source), [latest, second])
  assert.deepEqual(items.map(item => item.counts), [
    { candidates: 4, memories: 2, cleared: 1 }, { candidates: 1, memories: 1, cleared: 0 },
  ])
  const target = { workspaceId, candidateSource: items[1].locator }
  await assert.rejects(ledger.previewForget({ ...target, workspaceId: other }), { code: 'expired_reference' })
  await assert.rejects(ledger.previewForget({ ...target, candidateSource: { ...target.candidateSource, index: 0 } }),
    { code: 'expired_reference' })
  const plan = await ledger.previewForget({ workspaceId, candidateSource: items[0].locator })
  assert.deepEqual(plan.counts, items[0].counts)
  assert.equal(plan.multipleSources, true)
  await plan.confirm()
  await assert.rejects(ledger.previewForget(target), { code: 'expired_reference' })
  assert.equal((await ledger.listCandidateSources({ workspaceId })).total, 0)
  assert.equal((await ledger.listCandidateSources({ workspaceId: other })).total, 1)
  assert.deepEqual((await search()).items, [second])
})

test('review scope, age and affected records are checked before any destructive write', async () => {
  const { search, ledger, draft, tick, store } = fixture()
  const [source] = (await search()).items
  await assert.rejects(ledger.previewForget({ workspaceId: other, source }), { code: 'workspace_forbidden' })
  const expired = await ledger.previewForget({ workspaceId, source })
  tick(300_000)
  await assert.rejects(expired.confirm(), { code: 'expired_reference' })
  const empty = await ledger.previewForget({ workspaceId, source })
  const candidate = await draft([source])
  await assert.rejects(empty.confirm(), { code: 'forget_changed' })
  const changed = await ledger.previewForget({ workspaceId, source })
  await ledger.issueConfirmation(candidate.id)
  await assert.rejects(changed.confirm(), { code: 'forget_changed' })
  assert.equal((await ledger.getCandidate(candidate.id)).state, 'presented')
  assert.deepEqual(await store.list('forgotten'), [])
  assert.deepEqual((await store.list('audit')).map(row => row.action), ['candidate.created', 'candidate.presented'])
})

test('a failure before the intent leaves all data untouched', async () => {
  const { search, ledger, save, store } = fixture()
  const [source] = (await search()).items
  const memory = await save([source])
  const plan = await ledger.previewForget({ workspaceId, source })
  store.put = async () => { throw new Error('storage error') }
  await assert.rejects(plan.confirm(), /storage error/)
  assert.deepEqual(await ledger.listMemories({ workspaceId }), [memory])
  assert.deepEqual(await store.list('forgotten'), [])
  assert.equal((await store.list('audit')).length, 3)
})

test('interrupted cleanup blocks reads, then resumes before the next operation', async () => {
  const { search, ledger, save, store } = fixture()
  const [source] = (await search()).items
  const memory = await save([source])
  const plan = await ledger.previewForget({ workspaceId, source })
  const remove = store.delete.bind(store)
  store.delete = async (table, key) => {
    if (table === 'candidates') throw new Error('storage error')
    return remove(table, key)
  }
  await assert.rejects(plan.confirm(), /storage error/)
  assert.ok(await store.get('forgotten', 'pending'))
  assert.equal((await store.list('memories')).length, 0)
  assert.equal((await store.list('candidates')).length, 1)
  await assert.rejects(ledger.getCandidate(memory.sourceCandidateId), /storage error/)
  await assert.rejects(search(), /storage error/)
  await assert.rejects(ledger.listCandidateSources({ workspaceId }), /storage error/)
  store.delete = remove
  assert.deepEqual((await ledger.listCandidateSources({ workspaceId })).items, [])
  await assert.rejects(ledger.getCandidate(memory.sourceCandidateId), { code: 'not_found' })
  assert.equal(await store.get('forgotten', 'pending'), undefined)
  assert.equal((await search()).items.length, 1)
})

test('a search that is already reading the source cannot repopulate a forgotten result', async () => {
  const { ledger, search, sessionQuery } = fixture()
  const [source] = (await search()).items
  const plan = await ledger.previewForget({ workspaceId, source })
  const read = sessionQuery.readEvent
  sessionQuery.readEvent = async request => {
    if (request.seq === 1) await plan.confirm()
    return read(request)
  }
  assert.deepEqual((await search()).items.map(item => item.eventSeq), [2])
})

test('competing saves and forget confirmations never leave a newly promoted memory hidden from review', async () => {
  for (const forgetFirst of [true, false]) {
    const { ledger, search, draft } = fixture()
    const [source] = (await search()).items
    const { id } = await draft([source])
    const { token } = await ledger.issueConfirmation(id)
    const { confirm } = await ledger.previewForget({ workspaceId, source })
    const promote = () => ledger.promote(id, token)
    const [winner, loser] = await Promise.allSettled(forgetFirst ? [confirm(), promote()] : [promote(), confirm()])
    assert.equal(winner.status, 'fulfilled')
    assert.equal(loser.reason.code, forgetFirst ? 'not_found' : 'forget_changed')
    assert.equal((await ledger.listMemories({ workspaceId })).length, forgetFirst ? 0 : 1)
  }
})

test('a restart is safe after each durable write in a confirmed forget', async () => {
  // Intent, memory, candidate, marker, audit, clear intent.
  for (let stop = 1; stop <= 6; stop++) {
    const { search, save, store, ledger, start, tick } = fixture()
    const [source, unaffected] = (await search()).items
    const memory = await save([source])
    await ledger.delete(memory.id)
    const otherMemory = await save([unaffected])
    const { confirm } = await ledger.previewForget({ workspaceId, source })
    const prior = await store.list('audit')
    let completed = 0
    let auditWrites = 0
    for (const method of ['put', 'delete']) {
      const write = store[method].bind(store)
      store[method] = async (...args) => {
        const result = await write(...args)
        if (args[0] === 'audit') auditWrites++
        if (++completed === stop) throw new Error('interrupted after durable write')
        return result
      }
    }
    await assert.rejects(confirm(), /interrupted after durable write/)
    tick(86400000)
    const next = start()
    await next.recover()
    await next.recover()
    assert.deepEqual((await next.searchEvidence({ workspaceId, query: 'source' })).items, [unaffected])
    assert.deepEqual(await next.listMemories({ workspaceId, includeDeleted: true }), [otherMemory])
    assert.equal((await store.list('forgotten')).length, 1)
    assert.equal(await store.get('forgotten', 'pending'), undefined)
    const audit = await store.list('audit')
    assert.equal(auditWrites, 1)
    assert.deepEqual(audit.slice(0, -1), prior)
    assert.equal(audit.at(-1).action, 'source.forgotten')
    assert.equal(audit.at(-1).createdAt, '2026-12-18T00:00:00.000Z')
    assert.equal(audit.at(-1).targetId, sourceKey(source))
    await assert.rejects(next.getCandidate(memory.sourceCandidateId), { code: 'not_found' })
  }
})

test('an unavailable audit store blocks reads until the original decision is recorded', async () => {
  const { search, store, ledger, start, tick } = fixture()
  const [source, remaining] = (await search()).items
  const plan = await ledger.previewForget({ workspaceId, source })
  const put = store.put.bind(store)
  store.put = (table, ...args) => {
    if (table === 'audit') throw new Error('audit offline')
    return put(table, ...args)
  }
  await assert.rejects(plan.confirm(), /audit offline/)
  const pending = await store.get('forgotten', 'pending')
  assert.equal(pending.id, sourceKey(source))
  assert.deepEqual(await store.list('audit'), [])
  await assert.rejects(search(), /audit offline/)
  await assert.rejects(ledger.exportMemories({ workspaceId }), /audit offline/)
  // A minimal adapter lists values without exposing table keys.
  store.forgottenEntries = undefined
  const restart = start()
  await assert.rejects(restart.recover(), /audit offline/)
  store.put = put
  tick(900000)
  assert.deepEqual((await restart.searchEvidence({ workspaceId, query: 'source' })).items, [remaining])
  const events = await store.list('audit')
  assert.equal(events.length, 1)
  assert.equal(events[0].id, 'forget-' + pending.auditId)
  assert.equal(events[0].createdAt, pending.createdAt)
  assert.equal(await store.get('forgotten', 'pending'), undefined)
})

test('a silently dropped write never acknowledges a forget or loses a durable intent', async () => {
  for (const lost of ['intent', 'memories', 'candidates', 'marker', 'audit', 'clear']) {
    const { search, save, store, ledger, start } = fixture()
    const [source] = (await search()).items
    const memory = await save([source])
    const candidate = await store.get('candidates', memory.sourceCandidateId)
    const prior = await store.list('audit')
    const { confirm } = await ledger.previewForget({ workspaceId, source })
    const put = store.put.bind(store)
    const remove = store.delete.bind(store)
    store.put = (table, key, value) => {
      const step = table === 'audit' ? 'audit' : key === 'pending' ? 'intent' : 'marker'
      return step === lost ? value : put(table, key, value)
    }
    store.delete = (table, key) => (key === 'pending' ? 'clear' : table) === lost ? true : remove(table, key)
    await assert.rejects(confirm(), { code: 'invalid_store' }, lost)
    const pending = await store.get('forgotten', 'pending')
    if (lost === 'intent') {
      assert.equal(pending, undefined)
      assert.deepEqual(await store.get('memories', memory.id), memory)
      assert.deepEqual(await store.get('candidates', candidate.id), candidate)
      assert.deepEqual(await store.list('forgotten'), [])
      assert.deepEqual(await store.list('audit'), prior)
      continue
    }
    assert.equal(pending.id, sourceKey(source))
    store.put = put
    store.delete = remove
    await start().recover()
    assert.deepEqual(await store.list('candidates'), [])
    assert.deepEqual(await store.list('memories'), [])
    assert.equal(await store.get('forgotten', 'pending'), undefined)
    assert.equal((await store.get('forgotten', pending.id)).id, pending.id)
    const events = (await store.list('audit')).filter(row => row.action === 'source.forgotten')
    assert.deepEqual(events.map(row => row.id), ['forget-' + pending.auditId])
  }
})

test('recovery rejects an invalid intent or a conflicting audit without overwriting history', async () => {
  const { search, draft, store, ledger, start } = fixture()
  const [source] = (await search()).items
  const candidate = await draft([source])
  const plan = await ledger.previewForget({ workspaceId, source })
  const remove = store.delete.bind(store)
  store.delete = (table, key) => key === 'pending' ? false : remove(table, key)
  await assert.rejects(plan.confirm(), { code: 'invalid_store' })
  store.delete = remove
  const pending = await store.get('forgotten', 'pending')
  const id = 'forget-' + pending.auditId
  const event = await store.get('audit', id)
  // An older candidate table must remain untouched until the intent is valid.
  await store.put('candidates', candidate.id, candidate)
  for (const bad of [
    { ...pending, schemaVersion: 1 }, { ...pending, createdAt: 'private text' },
    { ...pending, workspaceKey: workspaceId }, { ...pending, auditId: candidate.id + '/unsafe' },
    { ...pending, text: source.snippet },
  ]) {
    await store.put('forgotten', 'pending', bad)
    await assert.rejects(start().recover(), { code: 'invalid_store' })
    assert.deepEqual(await store.get('candidates', candidate.id), candidate)
  }
  await store.put('forgotten', 'pending', pending)
  const marker = await store.get('forgotten', pending.id)
  await store.put('forgotten', pending.id, pending)
  await assert.rejects(start().recover(), { code: 'invalid_store' })
  assert.deepEqual(await store.get('candidates', candidate.id), candidate)
  await store.put('forgotten', pending.id, marker)
  const conflict = { ...event, targetId: '0'.repeat(64) }
  await store.put('audit', id, conflict)
  await assert.rejects(start().recover(), { code: 'invalid_store' })
  assert.deepEqual(await store.get('audit', id), conflict)
  assert.deepEqual(await store.get('candidates', candidate.id), candidate)
  await store.put('audit', id, event)
  await start().recover()
  assert.equal(await store.get('candidates', candidate.id), undefined)
  assert.deepEqual(await store.get('audit', id), event)
})

test('an old pending marker finishes without inventing an audit or attributing it to a new reviewer', async () => {
  const { search, draft, start, store } = fixture()
  const [source] = (await search()).items
  const candidate = await draft([source])
  const prior = await store.list('audit')
  const marker = { schemaVersion: 1, id: sourceKey(source), createdAt: candidate.createdAt }
  await store.put('forgotten', 'pending', marker)
  await start().recover()
  await start().recover()
  assert.deepEqual(await store.list('forgotten'), [marker])
  assert.deepEqual(await store.list('audit'), prior)
  assert.equal(await store.get('candidates', candidate.id), undefined)
})

test('an audit row alone cannot authorize deletion when restoring a backup', async () => {
  const { search, draft, start, store, ledger } = fixture()
  const [source] = (await search()).items
  const candidate = await draft([source])
  await (await ledger.previewForget({ workspaceId, source })).confirm()
  const prior = await store.list('audit')
  await store.delete('forgotten', sourceKey(source))
  await store.put('candidates', candidate.id, candidate)
  assert.deepEqual(await start().getCandidate(candidate.id), candidate)
  assert.deepEqual(await store.list('forgotten'), [])
  assert.deepEqual(await store.list('audit'), prior)
})

test('first access reconciles a mixed backup once across markers and workspaces', async () => {
  const { ledger, start, store, search, save, draft, reads } = fixture()
  const [first, second] = (await search()).items
  const saved = await save([first, second])
  const cleared = await save([first])
  await ledger.delete(cleared.id)
  const old = await draft([second])
  const { token } = await ledger.issueConfirmation(old.id)
  const elsewhere = await save([(await search(other)).items[0]])
  const candidates = await store.list('candidates', workspaceId)
  const memories = await store.list('memories', workspaceId)
  for (const source of [first, second]) await (await ledger.previewForget({ workspaceId, source })).confirm()
  for (const row of candidates) await store.put('candidates', row.id, row)
  for (const row of memories) await store.put('memories', row.id, row)

  const list = store.list.bind(store)
  const scans = []
  store.list = (table, scope) => {
    if (!scope) scans.push(table)
    return list(table, scope)
  }
  reads.length = 0
  const next = start()
  await assert.rejects(next.promote(old.id, token), { code: 'not_found' })
  await next.recover()
  assert.deepEqual(scans, ['candidates', 'memories'])
  assert.deepEqual((await next.listCandidateSources({ workspaceId })).items, [])
  assert.deepEqual((await next.exportMemories({ workspaceId, includeDeleted: true })).memories, [])
  assert.deepEqual(await next.listMemories({ workspaceId: other }), [elsewhere])
  assert.equal(await store.get('memories', saved.id), undefined)
  assert.equal((await list('forgotten')).length, 2)
  assert.deepEqual(reads, [])
})

test('failed mixed-backup cleanup blocks reads and retries on the same instance or on restart', async () => {
  for (const restart of [true, false]) {
    const { ledger, start, store, search, save } = fixture()
    const [source, otherSource] = (await search()).items
    const memory = await save([source, otherSource])
    const candidate = await ledger.getCandidate(memory.sourceCandidateId)
    await (await ledger.previewForget({ workspaceId, source })).confirm()
    await store.put('candidates', candidate.id, candidate)
    await store.put('memories', memory.id, memory)
    const remove = store.delete.bind(store)
    store.delete = (table, id) => table === 'candidates' ? false : remove(table, id)
    const next = start()
    await assert.rejects(next.listCandidateSources({ workspaceId }), { code: 'invalid_store' })
    await assert.rejects(next.exportMemories({ workspaceId }), { code: 'invalid_store' })
    assert.equal(await store.get('memories', memory.id), undefined)
    assert.deepEqual(await store.get('candidates', candidate.id), candidate)
    store.delete = remove
    const recovered = restart ? start() : next
    assert.deepEqual((await recovered.searchEvidence({ workspaceId, query: 'source' })).items, [otherSource])
    assert.equal(await store.get('candidates', candidate.id), undefined)
  }
})

test('a miskeyed marker cannot authorize cleanup', async () => {
  const { ledger, start, store, search, draft } = fixture()
  const [source] = (await search()).items
  const candidate = await draft([source])
  await (await ledger.previewForget({ workspaceId, source })).confirm()
  const [marker] = await store.list('forgotten')
  await store.delete('forgotten', marker.id)
  await store.put('forgotten', '0'.repeat(64), marker)
  await store.put('candidates', candidate.id, candidate)
  await assert.rejects(start().recover(), { code: 'invalid_store' })
  assert.deepEqual(await store.get('candidates', candidate.id), candidate)
})
