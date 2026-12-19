import assert from 'node:assert/strict'
import { test } from 'node:test'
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
