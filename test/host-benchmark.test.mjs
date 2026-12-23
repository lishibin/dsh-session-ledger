import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { addition, history, localized, sessionId, verifyCards, verifyPage, warmQueries } from '../bench/host/fixture.mjs'
import { observe } from '../bench/host/probe.mjs'
import { summarize, timings, validate } from '../bench/host/report.mjs'

test('browser checks reject missing, duplicate or stale cards beyond the first result', () => {
  const make = n => ({ id: sessionId(n), text: 'Review the deployment policy for ' + sessionId(n) + '-1.' })
  const verify = cards => verifyCards(cards, 40, { workspace: 0, query: 'deployment' })
  const first = [make(0), make(10), make(20)]
  verify([...first, make(30)])
  assert.throws(() => verify(first))
  for (const last of [make(10), make(31), make(40), { ...make(30), text: 'stale' }]) {
    assert.throws(() => verify([...first, last]))
  }
})

test('M7 counts provider list changes per query without logging identifiers or revisions', async t => {
  const home = await mkdtemp(join(tmpdir(), 'ledger-m7-test-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const cleanups = []
  const snapshot = (id, revision) => ({ header: { id: 'private-' + id }, revision: 'opaque-' + revision })
  const ctx = {
    effect: setup => cleanups.push(setup()),
    sessions: { list: ids => ids.map(id => ({ id })) },
    sessionPersistence: { async list(rows) { return rows }, async open() {} },
    sessionQuery: {
      async searchSessions() {
        ctx.sessions.list([sessionId(0), 'private-old'])
        await ctx.sessionPersistence.list([snapshot(1, 1), snapshot(2, 1)])
        await ctx.sessionPersistence.list([snapshot(2, 2), snapshot(3, 1)])
        ctx.sessions.list([sessionId(0), 'private-new'])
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
  const originalLive = ctx.sessions.list
  observe(ctx, home, 40)
  await Promise.all([ctx.sessionLedger.searchEvidence(), ctx.sessionLedger.searchEvidence()])
  cleanups.forEach(cleanup => cleanup())
  assert.equal(ctx.sessionPersistence.list, original)
  assert.equal(ctx.sessions.list, originalLive)
  const log = await readFile(join(home, 'metrics.jsonl'), 'utf8')
  assert.doesNotMatch(log, /private-|opaque-|session-00000/)
  const samples = log.trim().split('\n').map(line => JSON.parse(line))
  assert.equal(samples.length, 2)
  for (const sample of samples) {
    assert.equal(sample.listCalls, 3)
    assert.deepEqual(sample.indexLists.map(({ ms, ...stats }) => stats), [
      { providerCall: 1, sessions: 2, extra: 2 },
      { providerCall: 1, sessions: 2, extra: 2, added: 1, removed: 1, revisionChanges: 1 },
    ])
    assert.deepEqual(sample.liveLists, [
      { providerCall: 1, sessions: 2, extra: 1 },
      { providerCall: 1, sessions: 2, extra: 1, added: 1, removed: 1 },
    ])
    assert.ok(sample.indexLists.every(s => s.ms >= 0))
  }
})

test('M7 distinguishes a failed list from an empty snapshot without recording storage details', async t => {
  const home = await mkdtemp(join(tmpdir(), 'ledger-m7-test-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const ctx = {
    effect: setup => t.after(setup()),
    sessions: { list: () => [] },
    sessionPersistence: { async list(error) { throw error }, async open() {} },
    sessionQuery: {
      async searchSessions(error) {
        try { return await ctx.sessionPersistence.list(error) }
        catch (cause) { throw Object.assign(new Error('wrapped', { cause }), { code: 'SESSION_QUERY_PERSISTENCE_FAILED' }) }
      },
    },
    sessionLedger: { async searchEvidence(error) { return ctx.sessionQuery.searchSessions(error) } },
  }
  observe(ctx, home, 40)
  for (const code of ['SESSION_STORAGE_MISSING', 'private-code']) {
    const error = Object.assign(new Error('private-directory'), { code })
    await assert.rejects(ctx.sessionLedger.searchEvidence(error), e => e.cause === error)
  }
  const log = await readFile(join(home, 'metrics.jsonl'), 'utf8')
  assert.doesNotMatch(log, /private-/)
  const samples = log.trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(samples.map(s => s.failedLists[0].storageMissing), [true, false])
  for (const sample of samples) {
    assert.equal(sample.errorCode, 'SESSION_QUERY_PERSISTENCE_FAILED')
    assert.equal(sample.failedLists[0].providerCall, 1)
    assert.ok(sample.failedLists[0].ms >= 0)
    assert.deepEqual(sample.indexLists, [])
    assert.equal(sample.providerCalls, 1)
  }
})

test('M7 partitions index reads without hiding extra sessions or counting evidence as index work', async t => {
  const home = await mkdtemp(join(tmpdir(), 'ledger-m7-test-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const ctx = {
    effect: setup => t.after(setup()),
    sessions: { list: (id = 'private-live') => [{ id }] },
    sessionPersistence: {
      async list() { return [] },
      async open() {
        return {
          async read(n) {
            const events = Array.from({ length: n }, (_, i) => ({
              type: ['user/message', 'assistant/message'][i] ?? 'turn/end', data: 'private-content',
            }))
            return { events }
          },
        }
      },
    },
    sessionQuery: {
      async searchSessions(id, count) {
        ctx.sessions.list()
        await ctx.sessionPersistence.list()
        const handle = await ctx.sessionPersistence.open(id, 'read')
        await handle.read(count)
        if (id === 'private-extra') {
          ctx.sessions.list()
          ctx.sessions.list(id)
        }
      },
    },
    sessionLedger: {
      async searchEvidence() {
        await ctx.sessionQuery.searchSessions('private-extra', 4)
        await ctx.sessionQuery.searchSessions(sessionId(0), 100)
        const source = await ctx.sessionPersistence.open('private-evidence', 'read')
        await source.read(12)
        return { items: [] }
      },
    },
  }
  observe(ctx, home, 40)
  await ctx.sessionLedger.searchEvidence()
  const log = await readFile(join(home, 'metrics.jsonl'), 'utf8')
  assert.doesNotMatch(log, /private-|session-00000/)
  const sample = JSON.parse(log)
  assert.equal(sample.providerCalls, 2)
  assert.deepEqual(sample.liveLists, [
    { providerCall: 1, sessions: 1, extra: 1 },
    { providerCall: 1, sessions: 1, extra: 1, added: 0, removed: 0, extraReadNowLive: 0 },
    { providerCall: 1, sessions: 1, extra: 1, added: 1, removed: 1, extraReadNowLive: 1 },
    { providerCall: 2, sessions: 1, extra: 1 },
  ])
  assert.deepEqual(sample.indexLists.map(row => row.providerCall), [1, 2])
  assert.equal(sample.indexEventsRead, 104)
  assert.equal(sample.fixtureReads, 100)
  assert.equal(sample.extraReads, 4)
  assert.equal(sample.extraMessagesRead, 2)
  assert.equal(sample.indexSessionsRead, 2)
  assert.equal(sample.extraSessionsRead, 1)
  assert.equal(sample.outsideFirstTen, 1)
  assert.equal(sample.sourceEventsRead, 12)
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
    indexLists: [{ ms: 2 }, { ms: 1, added: 0, removed: 0, revisionChanges: 0 }], liveLists: [],
    fixtureReads: 0, extraReads: 0, extraSessionsRead: 0, providerCalls: 1,
    evidenceCount: 12, kind: 'frequent', indexEventsRead: 0, indexSessionsRead: 0,
  }
  const report = {
    sessions: 1000, events: 100000,
    build: { ...hit, indexEventsRead: 100000, fixtureReads: 100000, indexSessionsRead: 1000 },
    restarts: Array.from({ length: 20 }, (_, i) => ({ ...hit, workspace: i % 10 })),
    warm: warmQueries().map(({ kind }) => ({ ...hit, kind, evidenceCount: { frequent: 12, rare: 1, miss: 0 }[kind] })),
    append: { ...hit, kind: 'append', indexEventsRead: 101000, fixtureReads: 101000, indexSessionsRead: 1000 },
    localized: { ...hit, kind: 'localized', indexEventsRead: 2010, fixtureReads: 2010, indexSessionsRead: 10, outsideFirstTen: 0, evidenceCount: 1 },
  }
  report.summary = summarize(report)
  validate(report, true)
  assert.equal(report.summary.firstOutsideProviderMs.p95, 10)
  report.restarts[0].providerMs = 19
  report.restarts[1].providerMs = 19
  report.restarts[2].evidenceMs = 29
  report.restarts[3].evidenceMs = 29
  assert.equal(summarize(report).firstOutsideProviderMs.p95, 19)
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
  report.localized.indexEventsRead++
  assert.throws(() => validate(report, false), /Repeated localized/)
  report.localized.indexEventsRead--
  report.append.fixtureReads--
  assert.throws(() => validate(report, false), /Unaccounted index events/)
  report.append.extraReads++
  report.append.extraSessionsRead++
  assert.throws(() => validate(report, false), /non-fixture session/)
  report.append.fixtureReads++
  report.append.extraReads--
  report.append.extraSessionsRead--
  report.restarts[0].providerCalls = 0
  assert.throws(() => validate(report, false), /Missing indexed search/)
  report.restarts[0].providerCalls = 1
  // The UI timing must come from its own cold Host and a complete set
  // of first searches. Do not hide a slow UI behind a fast HTTP response.
  const samples = report.restarts.map(s => ({ ...s, clickToVisibleMs: 200, processToVisibleMs: 6200 }))
  const stable = { ms: 2, added: 0, removed: 0, revisionChanges: 0 }
  for (const sample of samples.slice(0, 3)) {
    sample.liveLists = [{}, { added: 1 }]
    sample.indexLists = [{ ms: 3 }, stable, stable, stable]
  }
  samples[1].indexLists[1] = { ...stable, revisionChanges: 1 }
  samples[2].providerCalls = 2
  report.browserRestarts = { samples }
  report.summary = summarize(report)
  validate(report, true)
  assert.equal(report.summary.firstVisibleMs.p95, 200)
  assert.equal(report.summary.firstPageMs, undefined)
  for (const sample of samples) sample.clickToPageMs = 350
  report.summary = summarize(report)
  validate(report, true)
  assert.equal(report.summary.firstPageMs.p95, 350)
  delete samples[0].clickToPageMs
  assert.throws(() => summarize(report), /clickToPageMs/)
  assert.throws(() => validate(report, false), /Incomplete browser page/)
  samples[0].clickToPageMs = 199
  assert.throws(() => validate(report, false), /Incomplete browser page/)
  samples[0].clickToPageMs = 350
  assert.equal(report.summary.browserProviderMs.p95, 19)
  assert.deepEqual(report.summary.firstIndexLists.counts, { 2: 20 })
  assert.deepEqual(report.summary.browserIndexLists, {
    totalMs: { samples: 20, p50: 3, p95: 9, p99: 9 },
    counts: { 2: 17, 4: 3 }, liveAddedWithStableStorage: 1,
  })
  assert.equal(report.summary.browserOutsideProviderMs.p95, 19)
  assert.equal(report.summary.processToFirstVisibleMs.p95, 6200)
  report.browser = { ...hit, indexEventsRead: 4, extraReads: 4, indexSessionsRead: 1, extraSessionsRead: 1 }
  assert.throws(() => validate(report, false), /outside the fixture/)
  report.browser = { ...hit }
  samples[0].indexEventsRead = 100
  assert.throws(() => validate(report, false), /unchanged history/)
  samples[0].indexEventsRead = samples[0].extraReads = 4
  assert.throws(() => validate(report, false), /outside the fixture/)
  samples[0].indexEventsRead = samples[0].extraReads = 0
  samples[0].clickToVisibleMs = samples[1].clickToVisibleMs = 1000
  samples[0].clickToPageMs = samples[1].clickToPageMs = 1000
  report.summary = summarize(report)
  assert.throws(() => validate(report, true), /visible source p95/)
  samples.pop()
  assert.throws(() => summarize(report), /separate browser restart/)
  assert.throws(() => validate(report, false), /separate browser restart/)
  report.browserRestarts = { samples: [] }
  assert.throws(() => summarize(report), /separate browser restart/)
  assert.throws(() => validate(report, true), /separate browser restart/)
  delete report.browserRestarts
  report.restarts[0].webMs = report.restarts[1].webMs = 1000
  report.summary = summarize(report)
  validate(report, false)
  assert.throws(() => validate(report, true), /query p95/)
})
