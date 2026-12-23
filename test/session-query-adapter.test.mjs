import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createSessionLedger, InMemoryLedgerStore } from '../src/index.mjs'
import { createHarnessSessionQueryAdapter } from '../src/session-query-adapter.mjs'

test('Harness adapter scopes official SessionRecord shapes by cwd', async () => {
  const headers = [
    { id: 'session-a', cwd: '/repo/a', createdAt: 1, version: 0 },
    { id: 'session-b', cwd: '/repo/b', createdAt: 2, version: 0 },
  ]
  let searchRequest
  const official = {
    async listSessions() {
      assert.fail('indexed search must not list the corpus')
    },
    async searchSessions(request) {
      searchRequest = request
      return {
        items: [{
          header: headers[0],
          live: false,
          persisted: true,
          bestMatch: { sessionId: 'session-a', seq: 4, time: 1000, snippet: 'rollback' },
        }],
      }
    },
    async readEvent({ sessionId, seq }) {
      return {
        session: headers.find((header) => header.id === sessionId),
        target: { seq, time: 1000, data: { text: 'rollback to previous image' } },
        events: [],
      }
    },
  }
  const adapter = createHarnessSessionQueryAdapter(official, {
    extractText: (event) => event.data.text,
  })
  const page = await adapter.searchSessions({ query: 'rollback', workspaceId: '/repo/a', limit: 10 })
  assert.equal(page.items[0].workspaceId, '/repo/a')
  assert.equal(page.items[0].eventSeq, 4)
  assert.deepEqual(searchRequest.sessionFilters, [{ kind: 'cwd', values: ['/repo/a'] }])
  const event = await adapter.readEvent({ sessionId: 'session-a', seq: 4, workspaceId: '/repo/a' })
  assert.equal(event.eventTime, '1970-01-01T00:00:01.000Z')
  assert.equal(event.text, 'rollback to previous image')
  assert.equal(await adapter.readEvent({ sessionId: 'session-a', seq: 4, workspaceId: '/repo/b' }), undefined)
})

test('Harness adapter reports degraded health after a stale cursor', async () => {
  const official = {
    async listSessions() {
      return [{ header: { id: 'session-a', cwd: '/repo/a' } }]
    },
    async searchSessions({ cursor }) {
      if (cursor) {
        const error = new Error('session-search cursor is stale')
        error.code = 'SESSION_QUERY_STALE_CURSOR'
        throw error
      }
      return {
        items: [{
          header: { id: 'session-a', cwd: '/repo/a' },
          bestMatch: { seq: 1, time: 1000, snippet: 'rollback' },
        }],
        nextCursor: 'cursor-1',
      }
    },
    async readEvent() { return undefined },
  }
  const adapter = createHarnessSessionQueryAdapter(official)
  const page = await adapter.searchSessions({ query: 'rollback', workspaceId: '/repo/a' })
  assert.equal(page.nextCursor, 'cursor-1')
  await assert.rejects(
    adapter.searchSessions({ query: 'rollback', workspaceId: '/repo/a', cursor: page.nextCursor }),
    (error) => error.code === 'SESSION_QUERY_STALE_CURSOR',
  )
  assert.deepEqual(await adapter.health(), {
    status: 'degraded',
    backend: 'ctx.sessionQuery',
    workspaceScope: 'cwd',
    code: 'SESSION_QUERY_STALE_CURSOR',
    reason: 'session-search cursor is stale',
  })
})

test('indexed paging stays scoped and never enumerates session records', async () => {
  const requests = []
  const adapter = createHarnessSessionQueryAdapter({
    async searchSessions(request) { requests.push(request); return { items: [] } },
    async readEvent() { assert.fail('no hits') },
  })
  await adapter.searchSessions({ query: 'policy', workspaceId: '/atlas', cursor: 'page-2', messagesOnly: true })
  await adapter.searchSessions({ query: 'policy', workspaceId: 'unscoped' })
  assert.deepEqual(requests[0], {
    query: 'policy', limit: 20, cursor: 'page-2',
    sessionFilters: [{ kind: 'cwd', values: ['/atlas'] }],
    eventFilters: [{ kind: 'type', values: ['user/message', 'assistant/message'] }],
  })
  assert.deepEqual(requests[1].sessionFilters, [{ kind: 'cwd', values: [null, 'unscoped'] }])
})

test('search reads only the selected event and disposes its observation on every path', async () => {
  const args = { sessionId: 'a', seq: 3, workspaceId: '/atlas', forSearch: true }
  let header = { id: 'a', cwd: '/atlas' }
  let cursor = 3
  let releases = 0
  let reads = 0
  const data = {
    async readEvents(start, end) {
      assert.deepEqual([start, end], [3, 4])
      reads++
      return [{ seq: 3, type: 'user/message', text: 'deploy', time: 1000 }]
    },
  }
  const adapter = createHarnessSessionQueryAdapter({
    async searchSessions() {},
    async readEvent() { assert.fail('unexpected full read') },
    async observeSession(id, options) {
      assert.equal(id, 'a')
      assert.deepEqual(options, { projectionMode: 'none' })
      return { header, cursor, data, [Symbol.dispose]() { releases++ } }
    },
  })
  assert.equal((await adapter.readEvent(args)).text, 'deploy')
  assert.equal(await adapter.readEvent({ ...args, workspaceId: '/boreal' }), undefined)
  header = { ...header, id: 'other' }
  assert.equal(await adapter.readEvent(args), undefined)
  header = { ...header, id: 'a' }
  cursor = 2
  assert.equal(await adapter.readEvent(args), undefined)
  assert.equal(reads, 1)
  cursor = 3
  data.readEvents = async () => { throw new Error('source read failed') }
  await assert.rejects(adapter.readEvent(args), /source read failed/)
  assert.equal(releases, 5)
})

test('legacy Hosts without range reads release the lease and use exact reads', async () => {
  const args = { sessionId: 'a', seq: 0, workspaceId: '/atlas', forSearch: true }
  const header = { id: 'a', cwd: '/atlas' }
  let releases = 0
  let reads = 0
  const adapter = createHarnessSessionQueryAdapter({
    async searchSessions() {},
    async readEvent(request) {
      assert.deepEqual(request, { sessionId: 'a', seq: 0 })
      reads++
      return { session: header, target: { seq: 0, text: 'legacy', time: 0 } }
    },
    async observeSession() { return { header, [Symbol.dispose]() { releases++ } } },
  })
  for (let i = 0; i < 2; i++) assert.equal((await adapter.readEvent(args)).text, 'legacy')
  assert.equal(releases, 1)
  assert.equal(adapter.concurrentSearchReads, false)
  assert.equal(reads, 2)
})

test('only the first Web search retries a transient persistence snapshot failure once', async () => {
  const failed = Object.assign(new Error('unstable index snapshot'), { code: 'SESSION_QUERY_PERSISTENCE_FAILED' })
  const requests = []
  let failure = failed
  const adapter = createHarnessSessionQueryAdapter({
    async searchSessions(request) {
      requests.push(request)
      if (requests.length !== 2) throw failure
      return { items: [] }
    },
    async listSessions() { assert.fail('never scan on snapshot errors') },
    async readEvent() { assert.fail('no source') },
  })
  const query = { query: 'release', workspaceId: 'atlas', messagesOnly: true }
  assert.deepEqual((await adapter.searchSessions(query)).items, [])
  assert.deepEqual(requests[0], requests[1])
  await assert.rejects(adapter.searchSessions(query), failed)
  assert.equal(requests.length, 4)
  await assert.rejects(adapter.searchSessions({ ...query, cursor: 'older' }), failed)
  await assert.rejects(adapter.searchSessions({ ...query, messagesOnly: false }), failed)
  failure = Object.assign(new Error('storage', { cause: new Error('disk') }), { code: failed.code })
  await assert.rejects(adapter.searchSessions(query), failure)
  assert.equal(requests.length, 7)
})

function searchFixture(read, signal) {
  const workspaceId = '/atlas'
  const ids = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']
  const visits = []
  const released = []
  const titles = []
  let active = 0
  let peak = 0
  const sessionQuery = createHarnessSessionQueryAdapter({
    async searchSessions() {
      return {
        items: ids.map(id => ({ header: { id, cwd: workspaceId }, bestMatch: { seq: 1, time: 1 } })),
        nextCursor: 'more',
      }
    },
    async readEvent() { assert.fail('unexpected legacy read') },
    async observeSession(id, options) {
      assert.equal(options.signal, signal)
      visits.push(id)
      peak = Math.max(peak, ++active)
      return {
        header: { id, cwd: workspaceId }, cursor: 1,
        data: {
          id,
          async readEvents() {
            await read(id)
            return [{ type: 'user/message', seq: 1, time: 1, text: 'deploy ' + id }]
          },
        },
        [Symbol.dispose]() { active--; released.push(id) },
      }
    },
  }, {
    getProjections({ id }) {
      return { asOfSeq: 1, meta: { title: { seq: 1 } }, values: { title: 'Title ' + id } }
    },
  })
  const ledger = createSessionLedger({ store: new InMemoryLedgerStore(), sessionQuery, confirmationSecret: 'test' })
  const search = (limit, messagesOnly = true, onFirstSource) => ledger.searchEvidence({
    workspaceId, query: 'deploy', messagesOnly, limit, signal, onFirstSource,
    onSessionTitle: (id, value) => titles.push([id, value]),
  })
  const forget = async sessionId => {
    const review = await ledger.previewForget({ workspaceId, source: { workspaceId, sessionId, eventSeq: 1 } })
    await review.confirm()
  }
  return { ids, visits, released, titles, search, forget, peak: () => peak }
}

test('Web verifies at most four pinned sources at once and returns titles and hits in rank order', async () => {
  const { search, peak, visits, ids, released, titles } = searchFixture(async id => {
    if (id === 'b') await new Promise(resolve => setImmediate(resolve))
  })
  const page = await search(6)
  const expected = ids.slice(0, 6)
  assert.equal(peak(), 4)
  assert.deepEqual(visits, expected)
  assert.ok(released.indexOf('c') < released.indexOf('b'))
  assert.deepEqual(released.sort(), expected)
  assert.deepEqual(page.items.map(item => item.sessionId), expected)
  assert.deepEqual(titles, expected.map(id => [id, 'Title ' + id]))
  assert.equal(page.nextCursor, 'more')
})

test('progress uses the first still-visible hit in rank order after all leases in the batch close', async () => {
  const { search, forget, visits, released } = searchFixture(async id => {
    if (id === 'b') await new Promise(resolve => setImmediate(resolve))
    if (id === 'd') await forget('a')
  })
  // Probe range support. A single batch needs no interim result.
  await search(1, true, assert.fail)
  visits.length = released.length = 0
  const shown = []
  const page = await search(8, true, (item, title) => {
    assert.deepEqual(visits, ['a', 'b', 'c', 'd'])
    assert.equal(released.length, 4)
    assert.ok(released.indexOf('c') < released.indexOf('b'))
    shown.push([item.sessionId, title])
    item.snippet = 'changed by observer'
  })
  assert.deepEqual(shown, [['b', 'Title b']])
  assert.equal(page.items[0].sessionId, 'b')
  assert.equal(page.items[0].snippet, 'deploy b')
})

test('a failed first batch never exposes a partial result', async () => {
  const { search, visits, released } = searchFixture(async id => {
    if (id === 'c') throw new Error('read failed')
  })
  await search(1)
  await assert.rejects(search(8, true, assert.fail), /read failed/)
  assert.deepEqual(visits, ['a', 'a', 'b', 'c', 'd'])
  assert.deepEqual(released.sort(), visits)
})

test('only Web messages overlap, even after a successful range read', async () => {
  const { search, peak, visits, released, ids } = searchFixture(() => new Promise(resolve => setImmediate(resolve)))
  await search(1)
  await search(5, false)
  assert.equal(peak(), 1)
  assert.deepEqual(visits, ['a', ...ids.slice(0, 5)])
  assert.deepEqual(released, visits)
})

test('a subsequent Web page still honors its smaller remaining budget', async () => {
  const { search, forget, peak, visits, titles } = searchFixture(() => new Promise(resolve => setImmediate(resolve)))
  await search(1)
  await forget('b')
  const page = await search(3)
  assert.equal(peak(), 3)
  assert.deepEqual(visits, ['a', 'a', 'c', 'd'])
  assert.deepEqual(page.items.map(item => item.sessionId), ['a', 'c', 'd'])
  assert.deepEqual(titles.map(([id]) => id), visits)
})

test('a failed batch drains open observations and never starts another batch', async () => {
  const { search, visits, released, titles } = searchFixture(async id => {
    if (id === 'b') throw new Error('read failed')
    if (id === 'c') await new Promise(resolve => setImmediate(resolve))
  })
  await assert.rejects(search(8), /read failed/)
  assert.deepEqual(visits, ['a', 'b', 'c', 'd', 'e'])
  assert.deepEqual(released.sort(), visits)
  assert.deepEqual(titles, [])
})

test('forgetting before and during a search hides the event and its title', async () => {
  const { search, forget, visits, titles } = searchFixture(async id => {
    if (id === 'c') await forget('b')
  })
  await forget('f')
  const page = await search(8)
  assert.ok(!visits.includes('f'))
  assert.ok(visits.includes('b'))
  const expected = ['a', 'c', 'd', 'e', 'g', 'h']
  assert.deepEqual(page.items.map(item => item.sessionId), expected)
  assert.deepEqual(titles.map(([id]) => id), expected)
})

test('aborting during a range read drains all leases and publishes no titles', async () => {
  const controller = new AbortController()
  const { search, visits, released, titles } = searchFixture(async id => {
    if (id === 'b') controller.abort()
    if (id !== 'a') await new Promise(resolve => setImmediate(resolve))
  }, controller.signal)
  await assert.rejects(search(8), { name: 'AbortError' })
  assert.deepEqual(visits, ['a', 'b', 'c', 'd', 'e'])
  assert.deepEqual(released.sort(), visits)
  assert.deepEqual(titles, [])
})

test('forgetting the best match propagates cancellation to the alternative lookup', async () => {
  const controller = new AbortController()
  const header = { id: 'first', cwd: '/atlas' }
  let alternatives = 0
  const adapter = createHarnessSessionQueryAdapter({
    async searchSessions() { return { items: [{ header, bestMatch: { seq: 1, time: 1 } }] } },
    async searchEvents(request, exec) {
      assert.equal(exec.signal, controller.signal)
      alternatives++
      controller.abort()
      return { session: header, items: [{ seq: 2, time: 2 }] }
    },
    async readEvent() { assert.fail('unexpected read') },
  })
  await assert.rejects(adapter.searchSessions({
    workspaceId: header.cwd, query: 'deploy', messagesOnly: true,
    isHidden: async () => true, signal: controller.signal,
  }), { name: 'AbortError' })
  assert.equal(alternatives, 1)
})

function scanFixture() {
  const workspaceId = '/atlas'
  const records = ['a', 'b', 'c'].map(id => ({ header: { id, cwd: id === 'b' ? '/boreal' : workspaceId } }))
  const events = [{ seq: 0 }, { seq: 1 }]
  const calls = []
  const controller = new AbortController()
  const request = { query: 'policy', limit: 1, workspaceId, messagesOnly: true, signal: controller.signal }
  const queryTools = {
    assertSessionHeadersCompatible(listed, observed) {
      calls.push('header')
      assert.deepEqual(listed, observed)
    },
    buildSessionEventSearchDocuments(id, log) {
      calls.push('build-' + id)
      assert.equal(log, events)
      return log
    },
    filterSessionEventDocuments(documents, filters) {
      calls.push('filter')
      assert.deepEqual(filters, [
        { kind: 'type', values: ['user/message', 'assistant/message'] },
        { kind: 'text', text: 'policy' },
      ])
      return documents
    },
  }
  const data = {
    async readEvents(start, end) {
      calls.push('range')
      assert.deepEqual([start, end], [0, 2])
      return events
    },
  }
  const service = {
    async searchSessions() {
      calls.push('search')
      throw Object.assign(new Error(), { code: 'SESSION_QUERY_SEARCH_DISABLED' })
    },
    async listSessions(signal) {
      calls.push('list')
      assert.equal(signal, controller.signal)
      return records
    },
    async observeSession(id, options) {
      calls.push('observe-' + id)
      assert.deepEqual(options, { projectionMode: 'none', signal: controller.signal })
      const header = { ...records.find(row => row.header.id === id).header }
      return { header, cursor: 1, data, [Symbol.dispose]() { calls.push('release') } }
    },
    async filterEvents() { assert.fail('unexpected per-session listing') },
    async readEvent() { assert.fail('unexpected read') },
  }
  const adapter = createHarnessSessionQueryAdapter(service, { queryTools })
  return { request, adapter, controller, calls, data, queryTools, service }
}

test('scanning uses one scoped list per page and filters a pinned cut with Host predicates', async () => {
  const { request, adapter, calls } = scanFixture()
  const first = await adapter.searchSessions({ ...request, isHidden: (id, seq) => id === 'a' && seq === 1 })
  assert.deepEqual(first.items, [{ sessionId: 'a', eventSeq: 0 }])
  assert.deepEqual(first.coverage, { scanned: 1, total: 2 })
  const second = await adapter.searchSessions({ ...request, cursor: first.nextCursor })
  assert.deepEqual(second.items, [{ sessionId: 'c', eventSeq: 1 }])
  assert.equal(second.nextCursor, undefined)
  assert.deepEqual(calls, [
    'search', 'list', 'observe-a', 'header', 'range', 'build-a', 'filter', 'release',
    'list', 'observe-c', 'header', 'range', 'build-c', 'filter', 'release',
  ])
})

test('a scan releases the cut and stops on a header conflict, read failure or cancellation', async () => {
  for (const kind of ['conflict', 'read', 'abort']) {
    const { adapter, request, controller, calls, queryTools, data } = scanFixture()
    if (kind === 'conflict') queryTools.assertSessionHeadersCompatible = () => { throw new Error('conflict') }
    if (kind === 'read') data.readEvents = async () => { throw new Error('read') }
    if (kind === 'abort') data.readEvents = async () => { controller.abort(); return [] }
    await assert.rejects(adapter.searchSessions({ ...request, limit: 2 }),
      kind === 'abort' ? { name: 'AbortError' } : { message: kind })
    assert.deepEqual(calls, ['search', 'list', 'observe-a', ...(kind === 'conflict' ? [] : ['header']), 'release'])
  }
})

test('an older Host without observation data uses filterEvents after releasing the first lease', async () => {
  const { adapter, service, request, calls, data } = scanFixture()
  delete data.readEvents
  service.filterEvents = async id => { calls.push('legacy-' + id); return [] }
  const result = await adapter.searchSessions({ ...request, limit: 2 })
  assert.deepEqual(result.coverage, { scanned: 2, total: 2 })
  assert.deepEqual(calls, ['search', 'list', 'observe-a', 'header', 'release', 'legacy-a', 'legacy-c'])
})
