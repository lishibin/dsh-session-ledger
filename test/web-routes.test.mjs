import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { EventEmitter, getEventListeners } from 'node:events'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { LedgerError } from '../src/errors.mjs'
import { createWebHandler, registerWeb } from '../src/web-routes.mjs'

const browserPeer = {}
const auth = { peer: browserPeer }
const defaults = { 'content-type': 'application/json', 'x-session-ledger': '1' }

async function call({
  admission = auth, headers = defaults, method = 'POST', file = 'api',
  body = '{}', dispatch = () => ({ ok: true }), routed = [], response = new EventEmitter(),
  handler = createWebHandler({ browserPeer, admit: () => admission }, dispatch),
} = {}) {
  const req = Object.assign(Readable.from([Buffer.from(body)]), { headers, method, url: '/dsh-session-ledger/' + file })
  const res = Object.assign(response, {
    headers: {},
    setHeader(key, value) { this.headers[key] = value },
    writeHead(status, values) { this.status = status; Object.assign(this.headers, values) },
    end(bytes) { this.body = bytes?.toString() },
  })
  await handler(req, res, ...routed)
  return res
}

test('only an authenticated browser owner can access routes or assets', async () => {
  let calls = 0
  const dispatch = () => { calls++ }
  for (const admission of [{ rejection: 401 }, { peer: {} }, {}]) {
    const result = await call({ admission, dispatch })
    assert.ok([401, 403].includes(result.status))
    assert.equal(JSON.parse(result.body).error, 'unauthorized')
    const asset = await call({ admission, method: 'GET', file: 'ui.js' })
    assert.ok([401, 403].includes(asset.status))
  }
  assert.equal(calls, 0)
})

test('a disposed legacy browser Peer cannot issue commands', async () => {
  const peer = { signal: AbortSignal.abort() }
  const handler = createWebHandler({ browserPeer: peer, admit: () => ({ peer }) }, () => assert.fail('unexpected dispatch'))
  assert.equal((await call({ handler })).status, 403)
})

test('only the affected search is aborted on disconnect or owner expiry, without leaking listeners', async () => {
  for (const action of ['search', 'more']) {
    for (const stop of ['close', 'revoke', 'complete', 'error']) {
      const owner = new AbortController()
      const peer = { signal: owner.signal }
      const response = new EventEmitter()
      let signal
      const handler = createWebHandler({ browserPeer: peer, admit: () => ({ peer }) },
        async (command, session, cancellation) => {
          signal = cancellation
          if (stop === 'revoke') owner.abort()
          if (stop === 'close') {
            response.destroyed = true
            response.emit('close')
          }
          if (stop === 'error') throw new Error('test error')
          signal.throwIfAborted()
          return { ok: true }
        })
      const res = await call({ body: JSON.stringify({ action }), response, handler })
      assert.equal(res.status, { close: undefined, revoke: 403, complete: 200, error: 500 }[stop])
      assert.equal(signal.aborted, ['close', 'revoke'].includes(stop))
      assert.equal(response.listenerCount('close'), 0)
      assert.equal(getEventListeners(owner.signal, 'abort').length, 0)
      if (stop === 'close') assert.equal(owner.signal.aborted, false)
    }
  }
})

test('closing a search in one tab leaves another search with the same owner running', async () => {
  const peer = { signal: new AbortController().signal }
  const first = new EventEmitter()
  let started, resume
  const pending = new Promise(resolve => { started = resolve })
  const done = new Promise(resolve => { resume = resolve })
  const handler = createWebHandler({ browserPeer: peer, admit: () => ({ peer }) },
    async ({ query }, session, signal) => {
      if (query === 'first') {
        started()
        await done
      } else {
        first.destroyed = true
        first.emit('close')
        resume()
      }
      signal.throwIfAborted()
      return { query }
    })
  const previous = call({ handler, response: first, body: '{"action":"search","query":"first"}' })
  await pending
  const next = await call({ handler, body: '{"action":"search","query":"next"}' })
  assert.equal((await previous).body, undefined)
  assert.equal(next.status, 200)
  assert.deepEqual(JSON.parse(next.body), { query: 'next' })
  assert.equal(getEventListeners(peer.signal, 'abort').length, 0)
})

test('closing the browser cannot cancel an accepted promotion or forget', async () => {
  for (const action of ['confirm', 'confirmForget']) {
    const response = new EventEmitter()
    let written = false
    await call({ response, body: JSON.stringify({ action }), async dispatch(command, session, signal) {
      assert.equal(signal, undefined)
      assert.equal(response.listenerCount('close'), 0)
      response.emit('close')
      await Promise.resolve()
      written = true
      return { ok: true }
    } })
    assert.ok(written)
  }
})

// Only the protocol prefix is relevant. Admission is stubbed at the route boundary.
function wireCookie(provider = 'auth', audience = 'ledger.test:3081', version = 1) {
  const key = createHash('sha256').update(audience).digest('base64url')
  return 'dsh-' + provider + '-' + key + '=v' + version + '.fixture'
}

function routedFixture(deviceHub, protocol = 'http:') {
  let route, recordPage
  let admissions = 0
  let reads = 0
  registerWeb({
    webServer: { protocol, register(value) { route = value } },
    connection: { admit() { admissions++; throw new Error('Unexpected legacy authentication') } },
    workspaceRegistry: { list() { reads++; return [] } },
    on(name, callback) {
      assert.equal(name, 'webserver/index-inject')
      recordPage = peer => callback([], peer)
    },
    get(key) { assert.equal(key, 'deviceHub'); return deviceHub },
    effect: setup => setup(),
  }, {})
  assert.equal(route.auth, 'required')
  return {
    recordPage,
    removeHub() { deviceHub = undefined },
    async check(peer, status, cookie = wireCookie()) {
      const before = reads
      const request = { handler: route.handler, routed: [peer], headers: { ...defaults, host: 'ledger.test:3081', cookie } }
      const res = await call({ ...request, body: '{"action":"workspaces"}' })
      assert.equal(res.status, status)
      assert.equal(reads, before + Number(status === 200))
      for (const method of ['GET', 'HEAD']) {
        const asset = await call({ ...request, method, file: 'ui.js' })
        assert.equal(asset.status, status)
      }
      assert.equal(admissions, 0)
    },
  }
}

function routePeer(kind = 'owner') {
  return { id: 'shared-test-id', principal: { kind }, signal: new AbortController().signal, interactions: 'answer' }
}

test('routed requests require a live owner that rendered the Host page when Device Hub is absent', async () => {
  const { recordPage, check } = routedFixture()
  const owner = routePeer()
  const guest = routePeer('guest')
  await check(undefined, 403)
  await check(null, 403)
  await check(owner, 403)
  recordPage(owner)
  recordPage(guest)
  await check(owner, 200)
  await check(owner, 403, '')
  await check(owner, 403, wireCookie('auth', 'another.test'))
  await check(owner, 200, wireCookie('remote', 'http://ledger.test:3081'))
  await check(owner, 403, wireCookie('remote', 'https://ledger.test:3081'))
  await check(routePeer(), 403)
  await check(guest, 403)
  owner.signal = AbortSignal.abort()
  await check(owner, 403)
})

test('rendering a page cannot turn an interactive API session into a browser session', async () => {
  const { recordPage, check } = routedFixture()
  const owner = routePeer()
  recordPage(owner)
  const api = wireCookie('auth', 'ledger.test:3081', 2)
  await check(owner, 403, api)
  await check(owner, 403, wireCookie('auth', 'ledger.test:3081', 9))
  await check(owner, 403, wireCookie() + '; ' + api)
  await check(owner, 403, api + '; ' + wireCookie('remote', 'http://ledger.test:3081'))
  await check(owner, 200, wireCookie('auth', 'ledger.test:3082', 2) + '; ' + wireCookie())
  owner.interactions = 'none'
  await check(owner, 403)
})

test('TLS browser sessions use the HTTPS audience of the actual listener', async () => {
  const { recordPage, check } = routedFixture(undefined, 'https:')
  const owner = routePeer()
  recordPage(owner)
  await check(owner, 403)
  await check(owner, 200, wireCookie('auth', 'https://ledger.test:3081'))
  await check(owner, 200, wireCookie('remote', 'https://ledger.test:3081'))
})

test('Device Hub verifies the current routed owner even if requests change Peers', async () => {
  const bindings = new Map()
  const { recordPage, check, removeHub } = routedFixture({ lookup: peer => bindings.get(peer) })
  const owner = routePeer()
  const replacement = routePeer()
  const guest = routePeer('guest')
  const device = { id: 'test-browser' }
  bindings.set(owner, device)
  bindings.set(guest, device)
  recordPage(owner)
  await check(owner, 200)
  await check(owner, 200, wireCookie('remote', 'http://ledger.test:3081', 2))
  await check(owner, 200, wireCookie('remote', 'http://ledger.test:3081', 3))
  await check(owner, 403, wireCookie('auth', 'ledger.test:3081', 2))
  await check(owner, 403, wireCookie('remote', 'http://ledger.test:3081', 4))
  await check(owner, 403, '')
  await check(guest, 403)
  await check(replacement, 403)
  bindings.delete(owner)
  bindings.set(replacement, device)
  await check(owner, 403)
  await check(replacement, 200)
  replacement.signal = AbortSignal.abort()
  await check(replacement, 403)
  removeHub()
  await check(owner, 403)
})

test('a device unbound while reading a command cannot reach the ledger', async () => {
  let lookups = 0
  const { check } = routedFixture({ lookup: () => ++lookups === 1 ? { id: 'browser' } : undefined })
  await check(routePeer(), 403)
  assert.ok(lookups >= 2)
})

test('unknown listener protocols and incomplete device bindings deny access', async () => {
  const owner = routePeer()
  for (const fixture of [routedFixture(undefined, 'unknown:'), routedFixture({}), routedFixture({ lookup: () => ({}) })]) {
    fixture.recordPage(owner)
    await fixture.check(owner, 403)
  }
})

test('only bounded JSON POSTs with the panel header reach the service', async () => {
  let calls = 0
  const dispatch = () => { calls++; return { ok: true } }
  for (const [options, status] of [
    [{ method: 'GET' }, 405],
    [{ headers: { 'content-type': 'application/json' } }, 415],
    [{ headers: { ...defaults, 'content-type': 'text/plain' } }, 415],
    [{ body: '{broken' }, 400],
    [{ body: JSON.stringify({ text: '世'.repeat(6000) }) }, 400],
  ]) {
    const res = await call({ ...options, dispatch })
    assert.equal(res.status, status)
    assert.equal(res.headers['Cache-Control'], 'no-store')
  }
  assert.equal(calls, 0)
  assert.equal((await call({ dispatch })).status, 200)
  assert.equal(calls, 1)
})

test('only an initial search that requests progress can receive two response lines', async () => {
  for (const [action, accept, early] of [
    ['search', 'application/x-ndjson, application/json', true],
    ['search', 'application/json', false],
    ['search', '*/*', false],
    ['more', 'application/x-ndjson', false],
    ['preview', 'application/x-ndjson', false],
  ]) {
    const lines = []
    const response = Object.assign(new EventEmitter(), { write(line) { lines.push(line) } })
    const res = await call({
      body: JSON.stringify({ action }), headers: { ...defaults, accept }, response,
      dispatch(input, session, signal, first) {
        assert.equal(Boolean(first), early)
        first?.({ snippet: 'first' })
        first?.({ snippet: 'ignored' })
        return { items: [] }
      },
    })
    assert.equal(res.status, 200)
    assert.equal(res.headers['Cache-Control'], 'no-store')
    assert.equal(res.headers['Content-Type'], (early ? 'application/x-ndjson' : 'application/json') + '; charset=utf-8')
    assert.deepEqual(lines, early ? ['{"first":{"snippet":"first"}}\n'] : [])
    assert.equal(res.body, '{"items":[]}' + (early ? '\n' : ''))
  }
})

test('a replaced legacy browser without an abort signal cannot receive another result', async () => {
  for (const before of [true, false]) {
    const connection = { browserPeer, admit: () => auth }
    const lines = []
    const response = Object.assign(new EventEmitter(), { write(line) { lines.push(line) } })
    const handler = createWebHandler(connection, (input, session, signal, first) => {
      if (before) connection.browserPeer = {}
      first({ snippet: 'visible' })
      connection.browserPeer = {}
      return { items: ['forbidden'] }
    })
    const res = await call({
      handler, response, body: '{"action":"search"}', headers: { ...defaults, accept: 'application/x-ndjson' },
    })
    assert.equal(res.status, before ? 403 : 200)
    assert.equal(lines.length, before ? 0 : 1)
    assert.deepEqual(JSON.parse(res.body), { error: 'unauthorized' })
  }
})

test('recheck the owner before each line and sanitize failures after the first one', async () => {
  for (const when of ['before', 'after', 'logout', 'read-error', 'closed']) {
    let binding = 'original'
    const owner = new AbortController()
    const lines = []
    const response = Object.assign(new EventEmitter(), {
      write(line) { lines.push(line); this.headersSent = true },
    })
    const handler = createWebHandler({}, async (input, session, signal, first) => {
      if (when === 'before') binding = 'different'
      first({ snippet: 'visible' })
      if (when === 'after') binding = 'different'
      if (when === 'logout') owner.abort()
      if (when === 'read-error') throw new Error('/private/body')
      if (when === 'closed') {
        response.destroyed = true
        response.emit('close')
        signal.throwIfAborted()
      }
      return { items: ['forbidden'] }
    }, () => binding)
    const res = await call({
      handler, response, routed: [{ signal: owner.signal }],
      body: '{"action":"search"}', headers: { ...defaults, accept: 'application/x-ndjson' },
    })
    assert.equal(res.status, when === 'before' ? 403 : 200)
    assert.equal(lines.length, when === 'before' ? 0 : 1)
    if (when === 'closed') assert.equal(res.body, undefined)
    else assert.deepEqual(JSON.parse(res.body), { error: when === 'read-error' ? 'unavailable' : 'unauthorized' })
    assert.equal(response.listenerCount('close'), 0)
    assert.equal(getEventListeners(owner.signal, 'abort').length, 0)
  }
})

test('asset allowlist and error envelopes prevent file and diagnostic disclosure', async () => {
  for (const file of ['', 'ui.css', 'ui.js', 'strings.js', 'search-response.js']) {
    const asset = await call({ method: 'GET', file })
    assert.equal(asset.status, 200)
    assert.ok(asset.body.length > 0)
    assert.match(asset.headers['Content-Security-Policy'], /frame-ancestors 'self'/)
    assert.equal(asset.headers['X-Content-Type-Options'], 'nosniff')
  }
  for (const file of ['../plugin.mjs', '%2e%2e%2fplugin.mjs', 'package.json', 'api/other']) {
    assert.equal((await call({ method: 'GET', file })).status, 404)
  }
  for (const [error, status] of [
    [new Error('/private/data'), 500],
    [new LedgerError('evidence_changed', 'secret'), 409],
    [new LedgerError('source_forgotten', 'secret'), 410],
    [new LedgerError('forget_changed', 'secret'), 409],
  ]) {
    const res = await call({ dispatch: () => { throw error } })
    assert.equal(res.status, status)
    assert.deepEqual(JSON.parse(res.body), { error: error.code ?? 'unavailable' })
  }
})
