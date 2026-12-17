import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { addition, history, localized, sessionId, verifyPage, warmQueries } from '../bench/host/fixture.mjs'
import { observe } from '../bench/host/probe.mjs'
import { summarize, timings, validate } from '../bench/host/report.mjs'

test('M7 counts provider list changes per query without logging identifiers or revisions', async t => {
  const home = await mkdtemp(join(tmpdir(), 'ledger-m7-test-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const cleanups = []
  const snapshot = (id, revision) => ({ header: { id: 'private-' + id }, revision: 'opaque-' + revision })
  const ctx = {
    effect: setup => cleanups.push(setup()),
    sessionPersistence: { async list(rows) { return rows }, async open() {} },
    sessionQuery: {
      async searchSessions() {
        await ctx.sessionPersistence.list([snapshot(1, 1), snapshot(2, 1)])
        await ctx.sessionPersistence.list([snapshot(2, 2), snapshot(3, 1)])
      },
    },
    sessionLedger: {
      async searchEvidence() {
        await ctx.sessionQuery.searchSessions()
        await ctx.sessionPersistence.list([])
        return { items: [] }
      },
    },
  }
  const original = ctx.sessionPersistence.list
  observe(ctx, home)
  await Promise.all([ctx.sessionLedger.searchEvidence(), ctx.sessionLedger.searchEvidence()])
  cleanups.forEach(cleanup => cleanup())
  assert.equal(ctx.sessionPersistence.list, original)
  const log = await readFile(join(home, 'metrics.jsonl'), 'utf8')
  assert.doesNotMatch(log, /private-|opaque-/)
  const samples = log.trim().split('\n').map(line => JSON.parse(line))
  assert.equal(samples.length, 2)
  for (const sample of samples) {
    assert.equal(sample.listCalls, 3)
    assert.deepEqual(sample.indexLists.map(({ ms, ...stats }) => stats), [
      { sessions: 2 }, { sessions: 2, added: 1, removed: 1, revisionChanges: 1 },
    ])
    assert.ok(sample.indexLists.every(s => s.ms >= 0))
  }
})

test('M7 histories have contiguous sequences, matched tools and stable append positions', () => {
  const events = history(0)
  assert.equal(events.length, 100)
  assert.deepEqual(events, history(0))
  const calls = new Set()
  for (const [index, { type, data, seq }] of [...events, addition(0), localized(0, 0)].entries()) {
    assert.equal(seq, index)
    if (type === 'tool/call') calls.add(data.callId)
    if (type === 'tool/result') assert.ok(calls.delete(data.message.toolCallId))
  }
  assert.equal(calls.size, 0)
  const queries = warmQueries()
  assert.equal(queries.length, 60)
  assert.equal(new Set(queries.map(q => [q.kind, q.query, q.workspace].join('/'))).size, 60)
  for (const kind of ['frequent', 'rare', 'miss']) {
    assert.equal(new Set(queries.filter(q => q.kind === kind).map(q => q.workspace)).size, 10)
  }
})

test('M7 verifies evidence against independently generated rows and rejects scan fallback', () => {
  const event = history(0)[8]
  const spec = { kind: 'rare', query: 'receipt0x1', workspace: 0 }
  const item = {
    source: 'temporary', sessionId: sessionId(0), eventSeq: 8,
    eventTime: new Date(event.time).toISOString(), snippet: event.data.message.content[0].text,
  }
  verifyPage({ items: [item] }, 1000, spec)
  for (const changed of [{ eventSeq: 9 }, { sessionId: sessionId(1) }, { eventTime: '' }, { snippet: '' }, { source: '' }]) {
    assert.throws(() => verifyPage({ items: [{ ...item, ...changed }] }, 1000, spec))
  }
  assert.throws(() => verifyPage({ items: [item], coverage: {} }, 1000, spec))
})

test('nearest-rank p95 uses the 19th observation of 20 and includes slow samples', () => {
  const samples = Array.from({ length: 20 }, (_, i) => ({ ms: 20 - i }))
  assert.deepEqual(timings(samples, 'ms'), { samples: 20, p50: 10, p95: 19, p99: 20 })
  assert.throws(() => timings([], 'ms'))
  assert.throws(() => timings(samples, 'missing'))
})

test('M7 distinguishes startup, query latency, and unexpected scans of unchanged sessions', () => {
  const hit = {
    providerMs: 10, evidenceMs: 20, webMs: 25, hostReadyMs: 4750, beforeSearchMs: 4975,
    processToResultMs: 5000, memoryMs: 10,
    sourceEventsRead: 1200, listCalls: 2, peakRssKiB: 1000,
    evidenceCount: 12, kind: 'frequent', indexEventsRead: 0, indexSessionsRead: 0,
  }
  const report = {
    sessions: 1000, events: 100000,
    build: { ...hit, indexEventsRead: 100000, indexSessionsRead: 1000 },
    restarts: Array.from({ length: 20 }, (_, i) => ({ ...hit, workspace: i % 10 })),
    warm: warmQueries().map(({ kind }) => ({ ...hit, kind, evidenceCount: { frequent: 12, rare: 1, miss: 0 }[kind] })),
    append: { ...hit, kind: 'append', indexEventsRead: 101000, indexSessionsRead: 1000 },
    localized: { ...hit, kind: 'localized', indexEventsRead: 2010, indexSessionsRead: 10, outsideFirstTen: 0, evidenceCount: 1 },
  }
  report.summary = summarize(report)
  validate(report, true)
  assert.equal(report.summary.hostReadyMs.p95, 4750)
  assert.equal(report.summary.beforeFirstSearchMs.p95, 4975)
  assert.equal(report.summary.processToFirstResultMs.p95, 5000)
  report.append.providerMs = NaN
  assert.throws(() => validate(report, false), /providerMs/)
  report.append.providerMs = 10
  report.append.indexSessionsRead++
  assert.throws(() => validate(report, false), /Unexpected sessions/)
  report.append.indexSessionsRead--
  report.append.indexEventsRead += 4
  assert.throws(() => validate(report, false), /Unexpected events/)
  report.append.indexEventsRead -= 4
  report.restarts[0].indexEventsRead = 100000
  assert.throws(() => validate(report, false), /unchanged history/)
  report.restarts[0].indexEventsRead = 0
  report.localized.outsideFirstTen = 1
  assert.throws(() => validate(report, false), /unchanged sessions/)
  report.localized.outsideFirstTen = 0
  // The UI timing must come from its own cold Host and a complete set
  // of first searches. Do not hide a slow UI behind a fast HTTP response.
  const samples = report.restarts.map(s => ({ ...s, clickToVisibleMs: 200, processToVisibleMs: 6200 }))
  report.browserRestarts = { samples }
  report.summary = summarize(report)
  validate(report, true)
  assert.equal(report.summary.firstVisibleMs.p95, 200)
  assert.equal(report.summary.processToFirstVisibleMs.p95, 6200)
  samples[0].indexEventsRead = 100
  assert.throws(() => validate(report, false), /unchanged history/)
  samples[0].indexEventsRead = 0
  samples[0].clickToVisibleMs = samples[1].clickToVisibleMs = 1000
  report.summary = summarize(report)
  assert.throws(() => validate(report, true), /visible source p95/)
  samples.pop()
  assert.throws(() => validate(report, false), /separate browser restart/)
  delete report.browserRestarts
  report.restarts[0].webMs = report.restarts[1].webMs = 1000
  report.summary = summarize(report)
  validate(report, false)
  assert.throws(() => validate(report, true), /query p95/)
})
