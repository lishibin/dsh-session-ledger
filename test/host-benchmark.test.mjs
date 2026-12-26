import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { addition, fixtureHash, history, localized, sessionId, verifyCards, verifyPage, warmQueries } from '../bench/host/fixture.mjs'
import { reviewRelease } from '../bench/host/release.mjs'
import { observe } from '../bench/host/probe.mjs'
import { prepareActivation } from '../bench/host/activation-probe.mjs'
import { browserPhases, listingStats, summarize, timings, validate, verifyActivationPair } from '../bench/host/report.mjs'

test('M7 computes browser phases per restart, keeping ambiguous responses and old reports distinct', () => {
  const row = (responseStartMs, panelReadyMs, clickToVisibleMs) => ({
    submitMs: 1, responseStartMs, panelReadyMs, clickToVisibleMs,
    coveredByHost: true, obscuredFrames: Number(clickToVisibleMs > panelReadyMs),
  })
  const fast = row(100, 300, 300)
  const unknown = row(null, 1000, 1000)
  const samples = [fast, row(1000, 1010, 1050), row(980, 1000, 1000), row(800, 900, 1000), unknown]
  const phases = browserPhases(samples)
  assert.deepEqual(phases.crossed, { response: 1, panel: 1, afterPanel: 1, unknownResponse: 1, underTarget: 1 })
  assert.equal(phases.panelReadyMs.samples, 5)
  assert.equal(phases.responseStartMs.samples, 4)
  assert.equal(phases.missingResponseTiming, 1)
  assert.equal(phases.responseToPanelMs.p95, 200)
  assert.equal(phases.panelToVisibleMs.p95, 100)
  assert.equal(phases.obscuredBeforeFirst, 2)
  assert.equal(browserPhases([unknown]).responseToPanelMs, undefined)
  assert.equal(browserPhases([{ clickToVisibleMs: 200 }]), undefined)
  for (const bad of [
    {}, row(0, 100, 100), row(110, 100, 120), row(100, 120, 110),
    { ...fast, submitMs: -1 }, { ...fast, responseStartMs: undefined },
    { ...fast, obscuredFrames: 1 }, { ...row(10, 20, 30), coveredByHost: false },
  ]) assert.throws(() => browserPhases([fast, bad]))
})

test('browser checks reject missing, duplicate or stale cards beyond the first result', () => {
  const make = n => ({ id: sessionId(n), text: 'Review the deployment policy for ' + sessionId(n) + '-1.' })
  const verify = cards => verifyCards(cards, 40, { workspace: 0, query: 'deployment' })
  const first = [make(0), make(10), make(20)]
  const cards = [...first, make(30)]
  const items = cards.map(({ id, text }, i) => ({
    sessionId: id, snippet: text, eventSeq: 1,
    eventTime: new Date(history(i * 10)[1].time).toISOString(), source: 'opaque-' + i,
  }))
  const digest = verifyPage({ items }, 40, { workspace: 0, query: 'deployment', kind: 'frequent' })
  assert.equal(verify(cards), digest)
  assert.notEqual(verify([...cards].reverse()), digest)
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
      { providerCall: 1, sessions: 2, extra: 2, overlappingLists: 0 },
      { providerCall: 1, sessions: 2, extra: 2, overlappingLists: 0, added: 1, removed: 1, revisionChanges: 1 },
    ])
    assert.deepEqual(sample.liveLists, [
      { providerCall: 1, sessions: 2, extra: 1 },
      { providerCall: 1, sessions: 2, extra: 1, added: 1, removed: 1 },
    ])
    assert.ok(sample.indexLists.every(s => s.ms >= 0))
  }
})

test('M7 records only outside calls overlapping the provider, even if one rejects', async t => {
  const home = await mkdtemp(join(tmpdir(), 'ledger-m7-test-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  let resume, release
  const background = new Promise(resolve => { release = resolve })
  const pending = new Promise(resolve => { resume = resolve })
  const ctx = {
    effect: setup => t.after(setup()),
    sessions: { list: () => [] },
    sessionPersistence: { async list(wait) { await wait; return [] }, async open() {} },
    sessionQuery: {
      async searchSessions() {
        await ctx.sessionPersistence.list(pending)
        await ctx.sessionPersistence.list()
      },
    },
    sessionLedger: {
      async searchEvidence({ onFirstSource }) {
        await ctx.sessionQuery.searchSessions()
        onFirstSource()
        return { items: [] }
      },
    },
  }
  observe(ctx, home, 40)
  const outside = ctx.sessionPersistence.list(background)
  let shown = 0
  const result = ctx.sessionLedger.searchEvidence({ onFirstSource() { shown++ } })
  await assert.rejects(ctx.sessionPersistence.list(Promise.reject(new Error('outside'))), /outside/)
  release()
  await outside
  resume()
  await result
  const row = JSON.parse(await readFile(join(home, 'metrics.jsonl'), 'utf8'))
  assert.equal(shown, 1)
  assert.ok(row.firstSourceMs >= 0 && row.firstSourceMs <= row.evidenceMs)
  assert.equal(row.listCalls, 2)
  assert.deepEqual(row.indexLists.map(s => s.overlappingLists), [2, 0])
  assert.equal(listingStats([row]).queriesWithOverlap, 1)
})

test('M7 activates once at the chosen boundary, compares ranked pages and permits a Host without retries', async t => {
  const pair = {}
  for (const when of ['early', 'late']) {
    const home = await mkdtemp(join(tmpdir(), 'ledger-m7-test-'))
    t.after(() => rm(home, { recursive: true, force: true }))
    const cleanups = []
    const events = []
    let live = []
    const ctx = {
      effect: setup => cleanups.push(setup()),
      sessionData: {
        async open(id) { return { id, async close() { events.push('close') } } },
      },
      sessions: {
        prepare: ({ id }) => ({ id }),
        enter(session) {
          events.push('enter')
          live = [session]
          return () => events.push('detach')
        },
        // This list is part of announcement, outside provider accounting.
        announce() { ctx.sessions.list() },
        list: () => live,
      },
      sessionPersistence: {
        async list() {
          events.push('list')
          return Array.from({ length: 40 }, (_, i) => ({ header: { id: sessionId(i) }, revision: 1 }))
        },
        async open() {},
      },
      sessionQuery: {
        async searchSessions() {
          ctx.sessions.list()
          await ctx.sessionPersistence.list()
          await ctx.sessionPersistence.list()
          ctx.sessions.list()
        },
      },
      sessionLedger: {
        async searchEvidence() {
          await ctx.sessionQuery.searchSessions()
          return { items: [] }
        },
      },
    }
    observe(ctx, home, 40, await prepareActivation(ctx, when))
    await ctx.sessionLedger.searchEvidence()
    for (const cleanup of cleanups.reverse()) await cleanup()
    assert.deepEqual(events, when === 'early' ? ['enter', 'list', 'list', 'detach', 'close']
      : ['list', 'enter', 'list', 'detach', 'close'])
    const sample = JSON.parse(await readFile(join(home, 'metrics.jsonl'), 'utf8'))
    assert.equal(sample.liveLists.length, 2)
    pair[when] = { ...sample, pageSha256: 'a'.repeat(64) }
  }
  verifyActivationPair(pair, 40)
  assert.throws(() => verifyActivationPair({ ...pair, late: { ...pair.late, pageSha256: 'b'.repeat(64) } }, 40),
    /ranked sources/)
  assert.throws(() => verifyActivationPair({ ...pair, late: { ...pair.late, indexEventsRead: 1 } }, 40))
  const bounced = structuredClone(pair)
  bounced.late.liveLists.push({ sessions: 0, extra: 0, removed: 1, added: 0 }, pair.late.liveLists[1])
  assert.throws(() => verifyActivationPair(bounced, 40), /Unexpected deactivation/)
  const duplicate = structuredClone(pair)
  duplicate.late.liveLists.push(pair.late.liveLists[1])
  assert.throws(() => verifyActivationPair(duplicate, 40), /Unexpected activation/)
  pair.late.indexLists[1].revisionChanges = 1
  assert.throws(() => verifyActivationPair(pair, 40), /Durable snapshot/)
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

function fullReport() {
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
    warm: warmQueries().map(({ kind, workspace }) => ({
      ...hit, kind, workspace, evidenceCount: { frequent: 12, rare: 1, miss: 0 }[kind],
    })),
    append: { ...hit, kind: 'append', indexEventsRead: 101000, fixtureReads: 101000, indexSessionsRead: 1000 },
    localized: { ...hit, kind: 'localized', indexEventsRead: 2010, fixtureReads: 2010, indexSessionsRead: 10, outsideFirstTen: 0, evidenceCount: 1 },
  }
  return { hit, report }
}

test('M7 release review binds the full browser run to the archive and recomputes the gate', async () => {
  const { hit, report } = fullReport()
  const hash = data => createHash('sha256').update(data).digest('hex')
  const expected = { archive: Buffer.from('package fixture'), plugin: '0.3.0', host: '0.3.0-rc.5' }
  for (const s of report.restarts) s.cardsSha256 = 'a'.repeat(64)
  const samples = report.restarts.map(s => ({
    ...s, clickToVisibleMs: 200, clickToPageMs: 250, processToVisibleMs: 5000,
  }))
  Object.assign(report, {
    browser: { ...hit, eventsBeforeLaunch: 102000, clickToVisibleMs: 300, clickToPageMs: 400 },
    browserRestarts: { build: report.build, version: 'fixture', samples },
    workspaces: 10, persistence: 'default', hostVersion: expected.host, pluginVersion: expected.plugin,
    packageSha256: hash(expected.archive), fixtureSha256: fixtureHash(1000),
    patchSha256: hash(await readFile(new URL('../docs/examples/web-search.yml', import.meta.url))),
  })
  report.summary = summarize(report)
  assert.equal(reviewRelease(report, expected).firstVisibleMs.p95, 200)
  assert.throws(() => reviewRelease(report, { ...expected, archive: Buffer.from('repacked') }), /Archive differs/)
  for (const invalid of [
    { pluginVersion: '0.2.1' }, { hostVersion: '0.3.0-rc.4' }, { persistence: 'sqlite' },
    { patchSha256: hash('another patch') }, { fixtureSha256: hash('another history') },
    { sessions: 40 }, { browserRestarts: undefined }, { browser: undefined },
    { browser: { ...report.browser, errorCode: 'aborted' } },
    { browser: { ...report.browser, clickToPageMs: 200 } },
    { browser: { ...report.browser, eventsBeforeLaunch: 100000 } },
    { warm: report.warm.slice().reverse() },
    { restarts: report.restarts.map(s => ({ ...s, kind: 'append' })) },
    { browserRestarts: { ...report.browserRestarts, build: hit } },
    { browserRestarts: { ...report.browserRestarts, samples: samples.slice(1) } },
  ]) assert.throws(() => reviewRelease({ ...report, ...invalid }, expected))
  for (const s of samples.slice(0, 2)) s.clickToVisibleMs = s.clickToPageMs = 1000
  assert.throws(() => reviewRelease(report, expected), /visible source p95/)
})

test('M7 distinguishes startup, query latency, and unexpected scans of unchanged sessions', () => {
  const { hit, report } = fullReport()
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
  assert.equal(report.summary.armedToVisibleMs, undefined)
  assert.equal(report.summary.firstPageMs, undefined)
  assert.equal(report.summary.browserFirstSourceMs, undefined)
  for (const [i, sample] of samples.entries()) {
    sample.firstSourceMs = 15
    sample.armedToClickMs = i < 2 ? 110 : 70
    sample.cardsSha256 = report.restarts[i].cardsSha256 = 'a'.repeat(64)
  }
  samples[0].cardsSha256 = 'b'.repeat(64)
  assert.throws(() => validate(report, false), /ranked sources differ/)
  delete samples[0].cardsSha256
  assert.throws(() => validate(report, false))
  samples[0].cardsSha256 = report.restarts[0].cardsSha256
  for (const sample of samples) sample.clickToPageMs = 350
  report.summary = summarize(report)
  validate(report, true)
  assert.equal(report.summary.browserFirstSourceMs.p95, 15)
  assert.equal(report.summary.firstPageMs.p95, 350)
  assert.equal(report.summary.armedToClickMs.p95, 110)
  assert.equal(report.summary.armedToVisibleMs.p95, 310)
  delete samples[0].armedToClickMs
  assert.throws(() => summarize(report), /armedToClickMs/)
  samples[0].armedToClickMs = 110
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
