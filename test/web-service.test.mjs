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
  return { event, sessionQuery, records, entries, dispatch, call, search, draft, ledger, start, tick(ms) { now += ms } }
}

function multipleHits() {
  const f = fixture()
  const [first] = f.records
  const extra = ['second', 'third'].map(id => ({ header: { ...first.header, id } }))
  f.records.push(...extra)
  f.sessionQuery.searchSessions = async () => ({
    items: [first, ...extra].map(({ header }) => ({ header, bestMatch: { seq: 42, time: f.event.time, snippet: 'unverified' } })),
  })
  const input = { action: 'search', workspace: 'atlas', query: 'rollback' }
  f.progressive = (show, signal) => f.dispatch(input, 'owner', signal, show)
  return f
}

test('the first excerpt comes from the original event and carries no authority to write', async () => {
  const { progressive, sessionQuery } = multipleHits()
  const order = []
  const read = sessionQuery.readEvent
  sessionQuery.readEvent = req => {
    order.push(req.sessionId)
    return read(req)
  }
  let first
  const page = await progressive(item => {
    first = item
    order.push('show')
  })
  assert.deepEqual(order, ['atlas-release', 'show', 'second', 'third'])
  assert.equal(first.sessionId, 'atlas-release')
  assert.equal(first.eventSeq, 42)
  assert.match(first.snippet, /Keep rollback/)
  assert.doesNotMatch(JSON.stringify(first), /unverified|do-not-return|private/)
  assert.deepEqual(Object.keys(first).sort(), ['eventSeq', 'eventTime', 'sessionId', 'snippet', 'title'])
  assert.equal(page.items[0].snippet, first.snippet)
  assert.equal(page.items[0].title, 'Release policy')
  assert.ok(page.items.every(item => item.source))
})

test('unindexed progress follows scan order and leaves coverage on the completed page', async () => {
  const { progressive, sessionQuery } = multipleHits()
  sessionQuery.searchSessions = async () => {
    throw Object.assign(new Error(), { code: 'SESSION_QUERY_SEARCH_DISABLED' })
  }
  const shown = []
  sessionQuery.filterEvents = async id => {
    if (id === 'third') assert.equal(shown[0]?.sessionId, 'atlas-release')
    return [{ seq: 42 }]
  }
  const page = await progressive(item => shown.push(item))
  assert.deepEqual(shown.map(item => item.sessionId), ['atlas-release'])
  assert.equal(shown[0].coverage, undefined)
  assert.equal(shown[0].source, undefined)
  assert.deepEqual(page.coverage, { scanned: 3, total: 3 })
  assert.deepEqual(page.items.map(item => item.sessionId), ['atlas-release', 'second', 'third'])
})

test('a single unindexed hit keeps the plain response even if more sessions remain to scan', async () => {
  const { progressive, sessionQuery } = multipleHits()
  sessionQuery.searchSessions = async () => {
    throw Object.assign(new Error(), { code: 'SESSION_QUERY_SEARCH_DISABLED' })
  }
  sessionQuery.filterEvents = async id => id === 'atlas-release' ? [{ seq: 42 }] : []
  const page = await progressive(assert.fail)
  assert.deepEqual(page.items.map(item => item.sessionId), ['atlas-release'])
  assert.deepEqual(page.coverage, { scanned: 3, total: 3 })
})

async function forgottenHits(...ranks) {
  const f = multipleHits()
  const { items } = await f.call('search', { query: 'rollback' })
  for (const rank of ranks) {
    const { review } = await f.call('previewForget', { target: { source: items[rank].source } })
    await f.call('confirmForget', { review })
  }
  const order = []
  const alternative = { ...f.event, seq: 10, text: 'Another rollback decision' }
  const header = id => f.records.find(row => row.header.id === id).header
  f.sessionQuery.searchEvents = async ({ sessionId }) => {
    order.push('lookup ' + sessionId)
    return { session: header(sessionId), items: [f.event, alternative] }
  }
  f.sessionQuery.readEvent = async ({ sessionId, seq }) => {
    order.push('read ' + sessionId + '/' + seq)
    return { session: header(sessionId), target: seq === alternative.seq ? alternative : f.event }
  }
  return { ...f, order, items }
}

test('a verified first source is ready before later replacements, without rereading it or changing rank', async () => {
  for (const leading of [false, true]) {
    const { progressive, order } = await forgottenHits(...(leading ? [0, 1, 2] : [1, 2]))
    const page = await progressive(item => {
      order.push('show')
      assert.equal(item.source, undefined)
      assert.match(item.snippet, leading ? /Another rollback/ : /Keep rollback/)
      assert.doesNotMatch(JSON.stringify(item), /unverified|do-not-return|private/)
      item.snippet = 'edited'
    })
    assert.deepEqual(order, [
      ...(leading ? ['lookup atlas-release'] : []),
      'read atlas-release/' + (leading ? 10 : 42), 'show',
      'lookup second', 'lookup third', 'read second/10', 'read third/10',
    ])
    assert.deepEqual(page.items.map(i => [i.sessionId, i.eventSeq]), [
      ['atlas-release', leading ? 10 : 42], ['second', 10], ['third', 10],
    ])
    assert.ok(page.items.every(i => i.source && i.snippet.includes('rollback')))
  }
})

test('cancellation at the first excerpt skips later lookups and a concurrent forget removes it from the page', async () => {
  const { call, progressive, sessionQuery, order, items } = await forgottenHits(1)
  const controller = new AbortController()
  await assert.rejects(progressive(() => controller.abort(), controller.signal), { name: 'AbortError' })
  assert.deepEqual(order, ['read atlas-release/42'])
  const { review } = await call('previewForget', { target: { source: items[0].source } })
  const lookup = sessionQuery.searchEvents
  const shown = []
  sessionQuery.searchEvents = async request => {
    assert.deepEqual(shown, ['atlas-release'])
    await call('confirmForget', { review })
    return lookup(request)
  }
  const page = await progressive(item => shown.push(item.sessionId))
  assert.deepEqual(shown, ['atlas-release'])
  assert.deepEqual(page.items.map(i => i.sessionId), ['second', 'third'])
})

test('a failed replacement does not complete the page and ordinary JSON never prefetches', async () => {
  const { call, progressive, sessionQuery, order } = await forgottenHits(1)
  sessionQuery.searchEvents = async () => { throw new Error('lookup failed') }
  await assert.rejects(call('search', { query: 'rollback' }), /lookup failed/)
  assert.deepEqual(order, [])
  await assert.rejects(progressive(item => order.push(item.sessionId)), /lookup failed/)
  assert.deepEqual(order, ['read atlas-release/42', 'atlas-release'])
})

test('canceling a scan at its first excerpt avoids reading the remaining sessions', async () => {
  const { progressive, sessionQuery } = multipleHits()
  const controller = new AbortController()
  const scanned = []
  sessionQuery.searchSessions = async () => {
    throw Object.assign(new Error(), { code: 'SESSION_QUERY_SEARCH_DISABLED' })
  }
  sessionQuery.filterEvents = async id => {
    scanned.push(id)
    return [{ seq: 42 }]
  }
  await assert.rejects(progressive(() => controller.abort(), controller.signal), { name: 'AbortError' })
  assert.deepEqual(scanned, ['atlas-release', 'second'])
})

test('forgetting during a read suppresses the early excerpt, and later forgetting removes it from the page', async () => {
  for (const forgetAt of ['atlas-release', 'second']) {
    const { progressive, sessionQuery, call, search } = multipleHits()
    const { review } = await call('previewForget', { target: { source: (await search()).source } })
    const read = sessionQuery.readEvent
    sessionQuery.readEvent = async req => {
      if (req.sessionId === forgetAt) await call('confirmForget', { review })
      return read(req)
    }
    const shown = []
    const page = await progressive(item => shown.push(item.sessionId))
    assert.deepEqual(shown, [forgetAt === 'second' ? 'atlas-release' : 'second'])
    assert.deepEqual(page.items.map(item => item.sessionId), ['second', 'third'])
  }
})

test('early and final output stop when the workspace moves or the search is canceled', async () => {
  for (const stop of ['early', 'late', 'cancel', 'changed']) {
    const { progressive, sessionQuery, entries } = multipleHits()
    const read = sessionQuery.readEvent
    const controller = new AbortController()
    const shown = []
    sessionQuery.readEvent = async req => {
      const result = await read(req)
      if (stop === 'changed') result.target = { ...result.target, seq: 21 }
      if (stop === 'early' || (stop === 'late' && req.sessionId === 'second')) entries[0].path = '/other'
      return result
    }
    await assert.rejects(progressive(item => {
      shown.push(item.sessionId)
      if (stop === 'cancel') controller.abort()
    }, controller.signal), stop === 'cancel' ? { name: 'AbortError' }
      : { code: stop === 'changed' ? 'evidence_changed' : 'workspace_missing' })
    assert.deepEqual(shown, ['early', 'changed'].includes(stop) ? [] : ['atlas-release'])
  }
})

test('abandoned searches cannot retry an unstable snapshot, scan more sessions or issue references', async () => {
  const input = { action: 'search', workspace: 'atlas', query: 'rollback' }
  for (const phase of ['before', 'retry', 'scan', 'legacy', 'titles']) {
    const controller = new AbortController()
    const { signal } = controller
    const calls = []
    const { dispatch, sessionQuery, records } = fixture()
    const search = sessionQuery.searchSessions
    const read = sessionQuery.readEvent
    sessionQuery.searchSessions = async (request, exec) => {
      calls.push('search')
      assert.equal(exec.signal, signal)
      assert.ok(!('signal' in request))
      if (phase === 'retry') {
        controller.abort()
        throw Object.assign(new Error(), { code: 'SESSION_QUERY_PERSISTENCE_FAILED' })
      }
      if (phase === 'scan') throw Object.assign(new Error(), { code: 'SESSION_QUERY_SEARCH_DISABLED' })
      return search(request)
    }
    sessionQuery.listSessions = async abort => {
      assert.equal(abort, signal)
      return [records[0], { header: { ...records[0].header, id: 'second' } }]
    }
    sessionQuery.filterEvents = async () => {
      calls.push('filter')
      controller.abort()
      return []
    }
    sessionQuery.readEvent = async (request, abort) => {
      calls.push('read')
      assert.equal(abort, signal)
      if (phase === 'legacy') controller.abort()
      return read(request)
    }
    sessionQuery.readTitleSnapshots = async (ids, abort) => {
      calls.push('titles')
      assert.equal(abort, signal)
      controller.abort()
      return []
    }
    if (phase === 'before') controller.abort()
    await assert.rejects(dispatch(input, 'owner', signal), { name: 'AbortError' })
    assert.deepEqual(calls, {
      before: [], retry: ['search'], scan: ['search', 'filter'],
      legacy: ['search', 'read'], titles: ['search', 'read', 'titles'],
    }[phase])
  }
})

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

test('forget requires a scoped, single-use review and invalidates every stale source handle', async () => {
  const { call, dispatch, draft, search, event, ledger } = fixture()
  const hit = await search()
  const other = await dispatch({ action: 'search', workspace: 'atlas', query: 'rollback' }, 'other-tab')
  const stale = await draft()
  const target = { source: hit.source }
  const preview = await call('previewForget', { target })
  assert.deepEqual(preview.counts, { candidates: 1, memories: 0, cleared: 0 })
  assert.equal(preview.multipleSources, false)
  assert.equal(preview.source.eventSeq, event.seq)
  assert.doesNotMatch(JSON.stringify(preview), /do-not-return|private|contentHash|fingerprint|host-only/)
  assert.deepEqual(await ledger.store.list('forgotten'), [])
  const review = preview.review
  await assert.rejects(call('confirmForget', { workspace: 'boreal', review }), { code: 'expired_reference' })
  await assert.rejects(dispatch({ action: 'confirmForget', workspace: 'atlas', review }, 'other-tab'),
    { code: 'expired_reference' })
  await assert.rejects(call('confirm', { review }), { code: 'expired_reference' })
  await assert.rejects(call('confirmForget', { review, target }), { code: 'invalid_input' })
  await assert.rejects(call('confirmForget', { review, authorizer: 'owner' }), { code: 'invalid_input' })
  const prior = await ledger.store.list('audit')
  const [win, lose] = await Promise.allSettled([call('confirmForget', { review }), call('confirmForget', { review })])
  assert.deepEqual(win.value, { status: 'forgotten', counts: preview.counts })
  assert.equal(lose.reason.code, 'expired_reference')
  const audit = await ledger.store.list('audit')
  assert.deepEqual(audit.slice(0, -1), prior)
  assert.equal(audit.at(-1).action, 'source.forgotten')
  const record = JSON.stringify(audit.at(-1))
  assert.doesNotMatch(record, /do-not-return|rollback|private|atlas|contentHash|fingerprint|host-only/)
  for (const handle of [review, hit.source, stale.review]) assert.ok(!record.includes(handle))
  await assert.rejects(call('confirm', { review: stale.review }), { code: 'expired_reference' })
  await assert.rejects(call('previewForget', { target }), { code: 'expired_reference' })
  await assert.rejects(dispatch({
    action: 'preview', workspace: 'atlas', source: other.items[0].source, text: 'stale', kind: 'decision',
  }, 'other-tab'), { code: 'expired_reference' })
  assert.equal(await search(), undefined)
  assert.equal((await call('search', { query: 'rollback', workspace: 'boreal' })).items.length, 1)
})

test('source reviews can be canceled, expire, and cannot be supplied with raw event addresses', async () => {
  const { call, tick, search, ledger } = fixture()
  const hit = await search()
  const target = { source: hit.source }
  const { review } = await call('previewForget', { target })
  assert.deepEqual(await call('cancelForget', { review }), { status: 'canceled' })
  await assert.rejects(call('confirmForget', { review }), { code: 'expired_reference' })
  const next = await call('previewForget', { target })
  tick(300_000)
  await assert.rejects(call('confirmForget', { review: next.review }), { code: 'expired_reference' })
  await assert.rejects(call('previewForget', { target: hit }), { code: 'invalid_input' })
  await assert.rejects(call('previewForget', {
    target: { sessionId: hit.sessionId, eventSeq: hit.eventSeq },
  }), { code: 'invalid_input' })
  assert.deepEqual(await ledger.store.list('forgotten'), [])
  assert.deepEqual(await ledger.store.list('audit'), [])
  assert.equal((await search()).eventSeq, hit.eventSeq)
})

test('a revoked memory can be forgotten from its saved reference even if the Host no longer has the source', async () => {
  const { call, draft, sessionQuery } = fixture()
  const { review } = await draft()
  const memory = await call('confirm', { review })
  const target = { memoryId: memory.id, sourceIndex: 0 }
  await assert.rejects(call('previewForget', { target, workspace: 'boreal' }), { code: 'not_found' })
  await assert.rejects(call('previewForget', { target: { ...target, sourceIndex: 1 } }), { code: 'invalid_input' })
  const first = await call('previewForget', { target })
  await call('revoke', { memoryId: memory.id })
  await assert.rejects(call('confirmForget', { review: first.review }), { code: 'forget_changed' })
  sessionQuery.readEvent = () => assert.fail('should not require a deleted original')
  const plan = await call('previewForget', { target })
  assert.deepEqual(plan.source, memory.sources[0])
  assert.deepEqual(plan.counts, { candidates: 1, memories: 1, cleared: 0 })
  assert.equal((await call('confirmForget', { review: plan.review })).status, 'forgotten')
  assert.deepEqual(await call('memories'), { items: [] })
})

test('a canceled draft can be found and forgotten after the original session is gone, without reading Harness', async () => {
  const { call, dispatch, draft, sessionQuery, ledger, start, tick } = fixture()
  const dismissed = await draft()
  await call('dismiss', { review: dismissed.review })
  const pending = await draft()
  const [candidate] = await ledger.store.list('candidates')
  for (const method of Object.keys(sessionQuery)) sessionQuery[method] = () => assert.fail('unexpected Host read')
  const before = await ledger.store.list('candidates')
  assert.deepEqual((await call('memories')).items, [])
  assert.equal((await call('candidateSources', { workspace: 'boreal' })).total, 0)
  const list = await call('candidateSources')
  const { candidateSource, counts, ...source } = list.items[0]
  assert.deepEqual(source, dismissed.sources[0])
  assert.match(source.snippet, /REDACTED_SECRET/)
  assert.equal(list.total, 1)
  assert.deepEqual(counts, { candidates: 2, memories: 0, cleared: 0 })
  assert.doesNotMatch(JSON.stringify(list), /private|do-not-return|Use rollback|nope|contentHash|candidateId|proposedText|token|host-only/i)
  assert.ok(!JSON.stringify(list).includes(candidate.id))
  const target = { candidateSource }
  const input = { action: 'previewForget', workspace: 'atlas', target }
  await assert.rejects(dispatch(input, 'other-browser'), { code: 'expired_reference' })
  await assert.rejects(start()(input), { code: 'expired_reference' })
  await assert.rejects(call('previewForget', { workspace: 'boreal', target }), { code: 'expired_reference' })
  await assert.rejects(call('previewForget', { target: { ...target, sourceIndex: 0 } }), { code: 'invalid_input' })
  await assert.rejects(call('previewForget', { target: { candidateSource: candidate.id } }), { code: 'expired_reference' })
  await assert.rejects(call('preview', { source: candidateSource, text: 'reuse', kind: 'decision' }),
    { code: 'expired_reference' })
  const first = await dispatch(input)
  assert.deepEqual(first.source, source)
  assert.deepEqual(first.counts, { candidates: 2, memories: 0, cleared: 0 })
  await call('cancelForget', { review: first.review })
  tick(900_000)
  await assert.rejects(dispatch(input), { code: 'expired_reference' })
  assert.deepEqual(await ledger.store.list('candidates'), before)
  assert.deepEqual(await ledger.store.list('forgotten'), [])
  const [fresh] = (await call('candidateSources')).items
  const { review } = await call('previewForget', { target: { candidateSource: fresh.candidateSource } })
  assert.equal((await call('confirmForget', { review })).status, 'forgotten')
  await assert.rejects(call('confirm', { review: pending.review }), { code: 'expired_reference' })
  await assert.rejects(call('previewForget', { target: { candidateSource: fresh.candidateSource } }), { code: 'expired_reference' })
  assert.deepEqual(await call('candidateSources'), { page: 1, pages: 1, total: 0, items: [] })
  assert.deepEqual(await ledger.store.list('candidates'), [])
})

test('draft source pages are bounded and an old page never selects a different event', async () => {
  const { call, draft, event, tick, ledger } = fixture()
  for (let seq = 1; seq <= 13; seq++) {
    event.seq = seq
    await draft()
    tick(1000)
  }
  for (const page of [0, -1, 1.5, '1']) {
    await assert.rejects(call('candidateSources', { page }), { code: 'invalid_input' })
  }
  await assert.rejects(call('candidateSources', { limit: 10000 }), { code: 'invalid_input' })
  const first = await call('candidateSources')
  const second = await call('candidateSources', { page: 2 })
  assert.equal(first.page, 1)
  assert.equal(first.total, 13)
  assert.equal(first.pages, 2)
  assert.equal(first.items.length, 12)
  assert.deepEqual(second.items.map(item => item.eventSeq), [1])
  const target = { candidateSource: second.items[0].candidateSource }
  event.seq = 14
  await draft()
  const review = await call('previewForget', { target })
  assert.equal(review.source.eventSeq, 1)
  await call('confirmForget', { review: review.review })
  const next = await call('previewForget', { target: { candidateSource: first.items[0].candidateSource } })
  assert.equal(next.source.eventSeq, 13)
  await call('confirmForget', { review: next.review })
  const last = await call('candidateSources', { page: 2 })
  assert.deepEqual([last.page, last.pages, last.total, last.items.length], [1, 1, 12, 12])
  assert.equal((await ledger.store.list('forgotten')).length, 2)
})

test('a forget during title lookup cannot restore old Web search results', async () => {
  const { call, search, sessionQuery } = fixture()
  const target = { source: (await search()).source }
  const { review } = await call('previewForget', { target })
  sessionQuery.readTitleSnapshots = async () => {
    await call('confirmForget', { review })
    return []
  }
  assert.equal(await search(), undefined)
})

test('forgetting identical messages in one session follows event numbers in both search modes', async () => {
  const { search, call, sessionQuery, records, event, ledger } = fixture()
  const session = records[0].header
  const first = { ...event, seq: 1 }
  const last = { ...event, seq: 4 }
  sessionQuery.searchSessions = async () => ({ items: [{ header: session, bestMatch: last }] })
  sessionQuery.searchEvents = async () => ({ session, items: [last, first] })
  sessionQuery.readEvent = async ({ seq }) => ({ session, target: seq === last.seq ? last : first })
  const forget = async hit => {
    const review = await call('previewForget', { target: { source: hit.source } })
    assert.equal(review.source.eventSeq, hit.eventSeq)
    await call('confirmForget', { review: review.review })
  }
  const original = await search()
  assert.equal(original.eventSeq, 4)
  await forget(original)
  const survivor = await search()
  assert.equal(survivor.eventSeq, 1)
  assert.equal(survivor.sessionId, original.sessionId)
  assert.equal(survivor.snippet, original.snippet)
  sessionQuery.searchSessions = async () => { throw Object.assign(new Error(), { code: 'SESSION_QUERY_SEARCH_DISABLED' }) }
  sessionQuery.filterEvents = async () => [first, last]
  const scan = await search()
  assert.equal(scan.eventSeq, 1)
  await forget(scan)
  assert.equal(await search(), undefined)
  const rows = await ledger.store.list('audit')
  assert.deepEqual(rows.map(row => row.action), ['source.forgotten', 'source.forgotten'])
  assert.notEqual(rows[0].targetId, rows[1].targetId)
})

test('forgetting one event leaves a different matching message in the same session available', async () => {
  for (const indexed of [true, false]) {
    const { search, call, sessionQuery, records, event } = fixture()
    const session = records[0].header
    const alternative = { ...event, seq: 10, text: 'A different rollback policy' }
    const reads = []
    sessionQuery.readEvent = async ({ seq }) => {
      reads.push(seq)
      return { session, target: seq === alternative.seq ? alternative : event }
    }
    let secondaryCalls = 0
    if (indexed) {
      sessionQuery.listSessions = () => assert.fail('never scan for indexed alternatives')
      sessionQuery.searchEvents = async request => {
        secondaryCalls++
        assert.deepEqual(request, {
          sessionId: session.id, query: 'rollback', limit: 12,
          filters: [{ kind: 'type', values: ['user/message', 'assistant/message'] }],
        })
        return { session, items: [event, alternative] }
      }
    } else {
      sessionQuery.searchSessions = async () => { throw Object.assign(new Error(), { code: 'SESSION_QUERY_SEARCH_DISABLED' }) }
      sessionQuery.filterEvents = async () => [alternative, event]
    }
    const hit = await search()
    assert.equal(hit.eventSeq, event.seq)
    assert.equal(secondaryCalls, 0)
    const { review } = await call('previewForget', { target: { source: hit.source } })
    await call('confirmForget', { review })
    assert.equal((await search()).eventSeq, alternative.seq)
    assert.equal(secondaryCalls, indexed ? 1 : 0)
    assert.deepEqual(reads, [event.seq, alternative.seq])
    if (indexed) {
      sessionQuery.searchEvents = async () => ({ session: { ...session, cwd: '/private/boreal' }, items: [alternative] })
      assert.equal(await search(), undefined)
      assert.deepEqual(reads, [event.seq, alternative.seq])
    }
  }
})
