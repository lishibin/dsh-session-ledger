import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createSessionLedger, InMemoryLedgerStore } from '../src/index.mjs'
import { createHarnessSessionQueryAdapter } from '../src/session-query-adapter.mjs'
import { createWebService } from '../src/web-service.mjs'

function fixture(overrides = {}, adapterOptions) {
  let now = Date.UTC(2026, 10, 1)
  const entries = [
    { id: 'atlas', path: '/private/atlas', title: 'Atlas' },
    { id: 'boreal', path: '/private/boreal', title: 'Boreal' },
  ]
  const records = entries.map(({ path, id }) => ({ header: { id: id + '-release', cwd: path } }))
  const event = { type: 'user/message', seq: 42, time: now, text: 'Keep rollback images. password=do-not-return' }
  const sessionQuery = {
    async listSessions() { return records },
    async searchSessions({ sessionFilters, eventFilters, limit }) {
      const cwd = sessionFilters[0].values[0]
      assert.equal(sessionFilters[0].kind, 'cwd')
      assert.equal(limit, 12)
      assert.deepEqual(eventFilters, [{ kind: 'type', values: ['user/message', 'assistant/message'] }])
      const { header } = records.find(r => r.header.cwd === cwd)
      return { items: [{ header, bestMatch: { ...event, snippet: 'untrusted' } }] }
    },
    async readEvent({ sessionId }) {
      const record = records.find(r => r.header.id === sessionId)
      return record && { session: record.header, target: event }
    },
    async readTitleSnapshots(ids) {
      return ids.map(id => ({
        status: 'fulfilled',
        value: { session: records.find(r => r.header.id === id).header, title: { title: 'Release policy' } },
      }))
    },
  }
  Object.assign(sessionQuery, overrides)
  const ledger = createSessionLedger({
    store: new InMemoryLedgerStore(), sessionQuery: createHarnessSessionQueryAdapter(sessionQuery, adapterOptions),
    confirmationSecret: 'host-only', now: () => now,
  })
  const registry = { list: () => entries, get: id => entries.find(item => item.id === id) }
  const start = () => createWebService({ ledger, workspaceRegistry: registry, sessionQuery, now: () => now })
  const dispatch = start()
  const call = (action, options = {}) => dispatch({ action, workspace: 'atlas', ...options })
  const search = async () => (await call('search', { query: 'rollback' })).items[0]
  const draft = async () => call('preview', {
    source: (await search()).source, text: 'Use rollback images. secret=nope', kind: 'decision',
  })
  return { event, sessionQuery, records, dispatch, call, search, draft, ledger, start, tick(ms) { now += ms } }
}

test('Web responses expose only safe sources and the reviewed memory', async () => {
  const { dispatch, call, draft, search, ledger } = fixture()
  const workspaces = await dispatch({ action: 'workspaces' })
  assert.deepEqual(workspaces.items[0], { id: 'atlas', title: 'Atlas' })
  const hit = await search()
  assert.equal(hit.title, 'Release policy')
  assert.match(hit.snippet, /REDACTED_SECRET/)
  const preview = await draft()
  assert.match(preview.text, /REDACTED_SECRET/)
  assert.deepEqual((await call('memories')).items, [])
  const memory = await call('confirm', { review: preview.review })
  assert.equal(memory.kind, preview.kind)
  assert.equal(memory.text, preview.text)
  assert.deepEqual(memory.sources, preview.sources)
  assert.equal(memory.sources[0].eventSeq, 42)
  const list = await call('memories')
  assert.deepEqual(list.items, [memory])
  assert.doesNotMatch(JSON.stringify([workspaces, hit, preview, list]), /private|nope|do-not-return|untrusted|contentHash|candidateId|token|host-only/i)
  assert.equal((await ledger.store.list('candidates'))[0].state, 'promoted')
})

test('cancellation, replay, restart and timeout cannot promote a draft', async () => {
  const { draft, start, call, tick, ledger } = fixture()
  const { review } = await draft()
  await assert.rejects(start()({ action: 'confirm', workspace: 'atlas', review }), { code: 'expired_reference' })
  await call('dismiss', { review })
  assert.equal((await ledger.store.list('candidates'))[0].state, 'dismissed')
  await assert.rejects(call('confirm', { review }), { code: 'expired_reference' })
  const next = await draft()
  tick(10 * 60_000)
  await assert.rejects(call('confirm', { review: next.review }), { code: 'expired_reference' })
  assert.deepEqual((await call('memories')).items, [])
})

test('two concurrent decisions can only consume one review', async () => {
  const { draft, call } = fixture()
  const { review } = await draft()
  const result = await Promise.allSettled(['confirm', 'dismiss', 'confirm'].map(action => call(action, { review })))
  assert.equal(result[0].status, 'fulfilled')
  for (const failure of result.slice(1)) assert.equal(failure.reason.code, 'expired_reference')
  assert.equal((await call('memories')).items.length, 1)
})

test('browser scopes isolate temporary references while saved memories stay in the workspace', async () => {
  const { dispatch } = fixture()
  const run = (scope, action, data = {}) => dispatch({ action, workspace: 'atlas', ...data }, scope)
  const result = await run('first', 'search', { query: 'rollback' })
  const proposal = { source: result.items[0].source, kind: 'decision', text: 'Keep images' }
  await assert.rejects(run('second', 'preview', proposal), { code: 'expired_reference' })
  const { review } = await run('first', 'preview', proposal)
  for (const action of ['confirm', 'dismiss']) {
    await assert.rejects(run('second', action, { review }), { code: 'expired_reference' })
  }
  const saved = await run('first', 'confirm', { review })
  assert.deepEqual((await run('second', 'memories')).items, [saved])
})

test('no user-provided workspace path, source metadata or post-preview edits are accepted', async () => {
  const { call, search, draft } = fixture()
  await assert.rejects(call('memories', { workspace: '/private/atlas' }), { code: 'workspace_missing' })
  const { source } = await search()
  const input = { source, text: 'rule', kind: 'preference' }
  await assert.rejects(call('preview', { ...input, evidence: [] }), { code: 'invalid_input' })
  await assert.rejects(call('preview', { ...input, workspace: 'boreal' }), { code: 'expired_reference' })
  await assert.rejects(call('preview', { ...input, text: ' ' }), { code: 'invalid_input' })
  const { review } = await draft()
  await assert.rejects(call('confirm', { review, text: 'edited' }), { code: 'invalid_input' })
  await assert.rejects(call('confirm', { review, workspace: 'boreal' }), { code: 'expired_reference' })
  const { id: memoryId } = await call('confirm', { review })
  assert.equal((await call('memories', { workspace: 'boreal' })).items.length, 0)
  for (const action of ['revoke', 'delete']) {
    await assert.rejects(call(action, { memoryId, workspace: 'boreal' }), { code: 'not_found' })
  }
  assert.equal((await call('memories')).items[0].status, 'active')
  await Promise.allSettled([call('delete', { memoryId }), call('revoke', { memoryId })])
  assert.deepEqual((await call('memories')).items, [])
})

test('stale content before preview and after review is rejected without a memory', async () => {
  const { event, call, search, draft } = fixture()
  const { source } = await search()
  event.text = 'Changed rollback policy.'
  await assert.rejects(call('preview', { source, kind: 'decision', text: 'rule' }), { code: 'evidence_changed' })
  const { review } = await draft()
  event.time++
  await assert.rejects(call('confirm', { review }), { code: 'evidence_changed' })
  assert.deepEqual((await call('memories')).items, [])
})

test('default Web search scans one scoped batch per click and guards continuation', async () => {
  const { sessionQuery, records, call, dispatch } = fixture()
  const scanned = []
  for (let i = 0; i < 12; i++) {
    records.unshift({ header: { id: 'session-' + i, cwd: '/private/atlas' } })
  }
  sessionQuery.searchSessions = async () => { throw Object.assign(new Error(), { code: 'SESSION_QUERY_SEARCH_DISABLED' }) }
  sessionQuery.filterEvents = async (id, filters) => {
    scanned.push(id)
    assert.deepEqual(filters, [
      { kind: 'type', values: ['user/message', 'assistant/message'] },
      { kind: 'text', text: 'rollback' },
    ])
    return id === 'atlas-release' ? [{ seq: 10 }, { seq: 42 }] : []
  }
  const first = await call('search', { query: 'rollback' })
  assert.deepEqual(first.coverage, { scanned: 12, total: 13 })
  assert.deepEqual(first.items, [])
  assert.equal(scanned.length, 12)
  await assert.rejects(dispatch({ action: 'more', page: first.next, workspace: 'atlas' }, 'different'), { code: 'expired_reference' })
  await assert.rejects(call('more', { page: first.next, workspace: 'boreal' }), { code: 'expired_reference' })
  const second = await call('more', { page: first.next })
  assert.deepEqual(second.coverage, { scanned: 13, total: 13 })
  assert.equal(second.next, undefined)
  assert.equal(second.items[0].eventSeq, 42)
  assert.equal(scanned.length, 13)
  assert.ok(!scanned.includes('boreal-release'))
  records.shift()
  await assert.rejects(call('more', { page: first.next }), { code: 'stale_search' })
})

test('query failures do not silently fall back to scanning', async () => {
  const { sessionQuery, call, ledger } = fixture()
  sessionQuery.filterEvents = async () => assert.fail('unexpected scan')
  for (const code of ['SESSION_QUERY_INDEX_FAILED', 'SESSION_QUERY_INVALID_CURSOR']) {
    sessionQuery.searchSessions = async () => { throw Object.assign(new Error(), { code }) }
    await assert.rejects(call('search', { query: 'hello' }), { code })
  }
  const code = 'SESSION_QUERY_SEARCH_DISABLED'
  sessionQuery.searchSessions = async () => { throw Object.assign(new Error(), { code }) }
  await assert.rejects(ledger.searchEvidence({ query: 'hello', workspaceId: '/private/atlas' }), { code })
})

test('long history is redacted before clipping and retains the matching text', async () => {
  const { event, search, call } = fixture()
  event.text = '测试'.repeat(400) + '🔎'.repeat(130) + ' rollback password=' + 's'.repeat(1800)
  const source = await search()
  assert.ok([...source.snippet].length <= 600)
  assert.match(source.snippet, /rollback password=\[REDACTED_SECRET\]/)
  assert.doesNotMatch(source.snippet, /s{10}|\uFFFD|[\uD800-\uDFFF]/u)
  event.type = 'tool/result'
  assert.deepEqual((await call('search', { query: 'rollback' })).items, [])
})

test('a foreign indexed hit is dropped before accessing the source or title', async () => {
  const { call } = fixture({
    async searchSessions() {
      return { items: [{ header: { id: 'other', cwd: '/private/boreal' },
        bestMatch: { seq: 0, time: 1000, snippet: 'other workspace' } }] }
    },
    async observeSession() { assert.fail('foreign observation') },
    async readEvent() { assert.fail('foreign event') },
    async readTitleSnapshots() { assert.fail('foreign title') },
  })
  assert.deepEqual((await call('search', { query: 'policy' })).items, [])
})

test('Web reads current titles with the evidence and falls back only for missing snapshots', async () => {
  const reads = []
  const observed = []
  let title = 'Plan password=hide-this'
  let cursor = 42
  let failed = false
  const { call, event, draft, ledger } = fixture({
    async observeSession(id) {
      return {
        header: { id, cwd: '/private/atlas' }, cursor: 42,
        data: { id, async readEvents() { return [event] } },
        [Symbol.dispose]() {},
      }
    },
    async readTitleSnapshots(ids) {
      reads.push(ids)
      return ids.map(id => ({ status: 'fulfilled', value: {
        session: { cwd: '/private/atlas', id }, title: { title: 'Batch title' },
      } }))
    },
  }, {
    getProjections(data, keys) {
      observed.push([data.id, keys])
      if (failed) throw new Error('projection unavailable')
      return { asOfSeq: cursor, meta: { title: { seq: cursor, error: false } }, values: { title } }
    },
  })
  const searchTitle = async () => (await call('search', { query: 'rollback' })).items[0].title
  assert.equal(await searchTitle(), 'Plan password=[REDACTED_SECRET]')
  assert.deepEqual(observed, [['atlas-release', ['title']]])
  await draft()
  assert.doesNotMatch(JSON.stringify(await ledger.store.list('candidates')), /hide-this|Plan password/)
  title = null
  assert.equal(await searchTitle(), undefined)
  assert.equal(reads.length, 0)
  cursor--
  assert.equal(await searchTitle(), 'Batch title')
  failed = true
  assert.equal(await searchTitle(), 'Batch title')
  assert.deepEqual(reads, [['atlas-release'], ['atlas-release']])
})

test('a pinned search result never substitutes for fresh source checks on preview and confirm', async () => {
  let observations = 0
  let disposed = 0
  const { event, call, draft, search } = fixture({
    async observeSession(id) {
      observations++
      return {
        header: { id, cwd: '/private/atlas' }, cursor: 42,
        data: { async readEvents() { return [{ ...event, text: 'original rollback policy' }] } },
        [Symbol.dispose]() { disposed++ },
      }
    },
  })
  const hit = await search()
  await assert.rejects(call('preview', { source: hit.source, text: 'policy', kind: 'decision' }),
    { code: 'evidence_changed' })
  event.text = 'original rollback policy'
  const review = await draft()
  event.text = 'edited since review'
  await assert.rejects(call('confirm', { review: review.review }), { code: 'evidence_changed' })
  assert.equal(observations, 2)
  assert.equal(disposed, 2)
  assert.deepEqual((await call('memories')).items, [])
})
