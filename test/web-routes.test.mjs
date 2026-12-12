import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { LedgerError } from '../src/errors.mjs'
import { createWebHandler } from '../src/web-routes.mjs'

const browserPeer = {}
const auth = { peer: browserPeer }
const defaults = { 'content-type': 'application/json', 'x-session-ledger': '1' }

async function call({
  admission = auth, headers = defaults, method = 'POST', file = 'api',
  body = '{}', dispatch = () => ({ ok: true }),
} = {}) {
  const handler = createWebHandler({ browserPeer, admit: () => admission }, dispatch)
  const req = Object.assign(Readable.from([Buffer.from(body)]), { headers, method, url: '/dsh-session-ledger/' + file })
  const res = {
    headers: {},
    setHeader(key, value) { this.headers[key] = value },
    writeHead(status, values) { this.status = status; Object.assign(this.headers, values) },
    end(bytes) { this.body = bytes?.toString() },
  }
  await handler(req, res)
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

test('asset allowlist and error envelopes prevent file and diagnostic disclosure', async () => {
  for (const file of ['', 'ui.css', 'ui.js', 'strings.js']) {
    const asset = await call({ method: 'GET', file })
    assert.equal(asset.status, 200)
    assert.ok(asset.body.length > 0)
    assert.match(asset.headers['Content-Security-Policy'], /frame-ancestors 'self'/)
    assert.equal(asset.headers['X-Content-Type-Options'], 'nosniff')
  }
  for (const file of ['../plugin.mjs', '%2e%2e%2fplugin.mjs', 'package.json', 'api/other']) {
    assert.equal((await call({ method: 'GET', file })).status, 404)
  }
  for (const error of [new Error('/private/data'), new LedgerError('evidence_changed', 'secret')]) {
    const res = await call({ dispatch: () => { throw error } })
    assert.equal(res.status, error.code ? 409 : 500)
    assert.deepEqual(JSON.parse(res.body), { error: error.code ?? 'unavailable' })
  }
})
