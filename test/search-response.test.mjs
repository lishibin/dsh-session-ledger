import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readSearchResponse } from '../src/web/search-response.js'

const headers = { 'Content-Type': 'application/x-ndjson; charset=utf-8' }
const first = { sessionId: 'atlas', eventSeq: 3, eventTime: '2026-01-01T00:00:00Z', snippet: '第一行\n🔎 Search' }
const lead = JSON.stringify({ first }) + '\n'
const page = { items: [{ ...first, source: 'reference' }] }
const end = JSON.stringify(page) + '\n'

test('the reader can show a source before receiving a page, but a dropped connection still fails', async () => {
  let send
  const stream = new ReadableStream({
    start(controller) {
      send = controller
      send.enqueue(new TextEncoder().encode(lead))
    },
  })
  const received = []
  const pending = readSearchResponse(new Response(stream, { headers }), item => {
    received.push(item)
    send.error(new Error('Connection lost'))
  })
  await assert.rejects(pending, /Connection lost/)
  assert.deepEqual(received, [first])
  assert.equal(stream.locked, false)
})

test('the leading source works across byte boundaries and a combined network chunk', async () => {
  const bytes = new TextEncoder().encode(lead + end)
  for (const separate of [true, false]) {
    const body = new ReadableStream({
      start(controller) {
        if (separate) for (const byte of bytes) controller.enqueue(Uint8Array.of(byte))
        else controller.enqueue(bytes)
        controller.close()
      },
    })
    const shown = []
    const result = await readSearchResponse(new Response(body, { headers }), item => shown.push(item))
    assert.deepEqual(shown, [first])
    assert.deepEqual(result, page)
    assert.equal(body.locked, false)
  }
})

test('a later error or removal supersedes the first excerpt and a normal JSON page still works', async () => {
  for (const last of [{ items: [] }, { error: 'unauthorized' }, { error: 'unavailable' }]) {
    const response = new Response(lead + JSON.stringify(last) + '\n', { headers })
    assert.deepEqual(await readSearchResponse(response, item => assert.deepEqual(item, first)), last)
  }
  assert.deepEqual(await readSearchResponse(Response.json(page), assert.fail), page)
})

test('an incomplete, invalid or extra message cannot complete a search', async () => {
  for (const data of ['', lead, end, lead + lead, lead + end.trim(), lead + end + end, 'bad\n' + end,
    lead + end + '\n', '{"first":{}}\n' + end, JSON.stringify({ first: page.items[0] }) + '\n' + end]) {
    const body = new Response(data, { headers })
    await assert.rejects(readSearchResponse(body, () => {}))
    assert.equal(body.body.locked, false)
  }
  let canceled = false
  const stream = new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode('{"first":{"source":"ref"}}\n')) },
    cancel() { canceled = true },
  })
  await assert.rejects(readSearchResponse(new Response(stream, { headers }), assert.fail), /Invalid first/)
  assert.equal(canceled, true)
})
