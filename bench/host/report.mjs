import assert from 'node:assert/strict'

const visibleTargetMs = 1000

// Nearest-rank percentiles over independent queries. Never add percentiles
// of separate stages to estimate an end-to-end time.
export function timings(samples, field) {
  const sorted = samples.map(s => s[field]).sort((a, b) => a - b)
  assert.ok(sorted.length && sorted.every(n => Number.isFinite(n) && n >= 0), 'Missing timing for ' + field)
  const rank = percent => sorted[Math.ceil(sorted.length * percent / 100) - 1]
  return { samples: sorted.length, p50: rank(50), p95: rank(95), p99: rank(99) }
}

// Include suppression checks, source reads and excerpt generation. Subtract
// per sample before ranking, since the slowest stages need not coincide.
function outsideProvider(samples) {
  return timings(samples.map(s => ({ ms: s.evidenceMs - s.providerMs })), 'ms')
}

// All milestones use the panel clock. Never subtract provider timings here.
// Older reports have no phase data. Missing/ambiguous response timing must
// not drop a sample from the visible-source gate or count as a fast response.
export function browserPhases(samples) {
  if (!samples.some(s => 'panelReadyMs' in s || 'responseStartMs' in s || 'obscuredFrames' in s)) return
  const response = []
  const crossed = { response: 0, panel: 0, unknownResponse: 0, afterPanel: 0, underTarget: 0 }
  for (const s of samples) {
    const { submitMs, responseStartMs, panelReadyMs, clickToVisibleMs, obscuredFrames } = s
    assert.ok([submitMs, panelReadyMs, clickToVisibleMs].every(Number.isFinite)
      && submitMs >= 0 && submitMs <= panelReadyMs && panelReadyMs <= clickToVisibleMs, 'Invalid panel timing')
    assert.ok(Number.isSafeInteger(obscuredFrames) && obscuredFrames >= 0
      && (obscuredFrames > 0) === (panelReadyMs < clickToVisibleMs)
      && (!obscuredFrames || s.coveredByHost === true), 'Invalid first-source obstruction')
    if (responseStartMs !== null) {
      assert.ok(Number.isFinite(responseStartMs) && responseStartMs >= submitMs
        && responseStartMs <= panelReadyMs, 'Invalid response timing')
      response.push({ responseStartMs, responseToPanelMs: panelReadyMs - responseStartMs })
    }
    if (clickToVisibleMs < visibleTargetMs) crossed.underTarget++
    else if (panelReadyMs < visibleTargetMs) crossed.afterPanel++
    else if (responseStartMs === null) crossed.unknownResponse++
    else if (responseStartMs >= visibleTargetMs) crossed.response++
    else crossed.panel++
  }
  return {
    submitMs: timings(samples, 'submitMs'),
    missingResponseTiming: samples.length - response.length,
    ...(response.length > 0 && {
      responseStartMs: timings(response, 'responseStartMs'),
      responseToPanelMs: timings(response, 'responseToPanelMs'),
    }),
    panelReadyMs: timings(samples, 'panelReadyMs'),
    panelToVisibleMs: timings(samples.map(s => ({ ms: s.clickToVisibleMs - s.panelReadyMs })), 'ms'),
    obscuredBeforeFirst: samples.filter(s => s.obscuredFrames > 0).length,
    crossed,
  }
}

// A provider may enumerate the same store several times. Sum successful
// list calls inside each query before ranking the queries. Older reports
// without this probe have no listing measurements.
export function listingStats(samples) {
  if (!samples.every(s => Array.isArray(s.indexLists) && Array.isArray(s.liveLists))) return
  const counts = {}
  let liveAddedWithStableStorage = 0
  const totals = samples.map(({ indexLists, liveLists, providerCalls }) => {
    const count = indexLists.length
    counts[count] = (counts[count] ?? 0) + 1
    if (providerCalls === 1 && count > 1 && liveLists.some(row => row.added > 0)
      && indexLists.slice(1).every(row => row.added === 0 && row.removed === 0 && row.revisionChanges === 0)) {
      liveAddedWithStableStorage++
    }
    return { ms: indexLists.reduce((sum, row) => sum + row.ms, 0) }
  })
  const stats = { totalMs: timings(totals, 'ms'), counts, liveAddedWithStableStorage }
  if (samples.every(s => s.indexLists.length && s.indexLists.every(row => Number.isInteger(row.overlappingLists)))) {
    stats.queriesWithOverlap = samples.filter(s => s.indexLists.some(row => row.overlappingLists > 0)).length
  }
  return stats
}

// A corrected Host may take fewer snapshots. Check the controlled change,
// the absence of index rereads and the entire ranked page, not a retry count.
export function verifyActivationPair({ early, late }, sessions) {
  for (const row of [early, late]) {
    assert.equal(row.providerCalls, 1)
    assert.equal(row.indexEventsRead, 0)
    assert.equal(row.indexSessionsRead, 0)
    assert.ok(row.indexLists.length >= 2 && row.liveLists.length >= 2)
    assert.ok(row.indexLists.every(list => list.sessions === sessions && list.extra === 0))
    assert.ok(row.indexLists.slice(1).every(list =>
      list.added === 0 && list.removed === 0 && list.revisionChanges === 0), 'Durable snapshot changed')
    assert.equal(row.liveLists[0].sessions, Number(row === early))
    assert.equal(row.liveLists.at(-1).sessions, 1)
    assert.ok(row.liveLists.every(list => list.extra === 0 && (list.sessions === 0 || list.sessions === 1)))
    let live = row.liveLists[0].sessions
    for (const list of row.liveLists.slice(1)) {
      assert.equal(list.removed, 0, 'Unexpected deactivation')
      assert.equal(list.added, list.sessions - live, 'Unexpected activation')
      live = list.sessions
    }
    assert.match(row.pageSha256, /^[a-f0-9]{64}$/)
  }
  assert.equal(early.activationMs, undefined)
  assert.ok(Number.isFinite(late.activationMs) && late.activationMs >= 0)
  assert.equal(late.pageSha256, early.pageSha256, 'Activation changed ranked sources')
}

export function summarize({ restarts, warm, browserRestarts }) {
  if (browserRestarts) {
    assert.equal(browserRestarts.samples.length, restarts.length, 'Each API restart needs a separate browser restart')
  }
  return {
    hostReadyMs: timings(restarts, 'hostReadyMs'),
    beforeFirstSearchMs: timings(restarts, 'beforeSearchMs'),
    firstWebMs: timings(restarts, 'webMs'),
    firstEvidenceMs: timings(restarts, 'evidenceMs'),
    firstProviderMs: timings(restarts, 'providerMs'),
    firstIndexLists: listingStats(restarts),
    firstOutsideProviderMs: outsideProvider(restarts),
    processToFirstResultMs: timings(restarts, 'processToResultMs'),
    memoryMs: timings(restarts, 'memoryMs'),
    ...(browserRestarts && {
      firstVisibleMs: timings(browserRestarts.samples, 'clickToVisibleMs'),
      browserPhases: browserPhases(browserRestarts.samples),
      ...(browserRestarts.samples.some(s => s.armedToClickMs !== undefined) && {
        armedToClickMs: timings(browserRestarts.samples, 'armedToClickMs'),
        armedToVisibleMs: timings(browserRestarts.samples.map(s => ({
          ms: s.armedToClickMs + s.clickToVisibleMs,
        })), 'ms'),
      }),
      // Reports from before progressive rendering only timed the first card.
      ...(browserRestarts.samples.some(s => s.clickToPageMs !== undefined)
        ? { firstPageMs: timings(browserRestarts.samples, 'clickToPageMs') } : {}),
      browserProviderMs: timings(browserRestarts.samples, 'providerMs'),
      ...(browserRestarts.samples.every(s => s.firstSourceMs !== undefined)
        ? { browserFirstSourceMs: timings(browserRestarts.samples, 'firstSourceMs') } : {}),
      browserIndexLists: listingStats(browserRestarts.samples),
      browserOutsideProviderMs: outsideProvider(browserRestarts.samples),
      processToFirstVisibleMs: timings(browserRestarts.samples, 'processToVisibleMs'),
    }),
    warmWebMs: Object.fromEntries(['frequent', 'rare', 'miss'].map(kind => [
      kind, timings(warm.filter(s => s.kind === kind), 'webMs'),
    ])),
  }
}

export function validate(report, enforce) {
  const { build, restarts, warm, append, localized, sessions, events, summary } = report
  assert.equal(build.indexSessionsRead, sessions)
  assert.equal(build.indexEventsRead, events)
  assert.ok(append.indexSessionsRead <= sessions, 'Unexpected sessions in the append experiment')
  assert.ok(append.indexEventsRead <= events + sessions, 'Unexpected events in the append experiment')
  for (const s of restarts) {
    assert.ok(s.hostReadyMs <= s.beforeSearchMs && s.beforeSearchMs <= s.processToResultMs, 'Invalid startup timings')
  }
  for (const s of [build, ...restarts, ...warm, append, localized]) {
    assert.equal(s.errorCode, undefined)
    for (const key of ['webMs', 'evidenceMs', 'providerMs']) {
      assert.ok(Number.isFinite(s[key]) && s[key] >= 0, 'Missing timing for ' + key)
    }
    for (const key of ['indexSessionsRead', 'indexEventsRead', 'sourceEventsRead', 'listCalls', 'peakRssKiB']) {
      assert.ok(Number.isSafeInteger(s[key]) && s[key] >= 0, 'Missing reading for ' + key)
    }
    assert.equal(s.evidenceCount, s.kind === 'miss' ? 0
      : ['rare', 'localized'].includes(s.kind) ? 1 : Math.min(12, sessions / 10))
  }
  const ui = report.browserRestarts?.samples ?? []
  if (report.browserRestarts) {
    assert.equal(ui.length, restarts.length, 'Each API restart needs a separate browser restart')
    const compareCards = [...ui, ...restarts].some(s => s.cardsSha256 !== undefined)
    for (const [i, s] of ui.entries()) {
      assert.equal(s.workspace, restarts[i].workspace)
      if (compareCards) {
        assert.match(s.cardsSha256, /^[a-f0-9]{64}$/)
        assert.equal(s.cardsSha256, restarts[i].cardsSha256, 'Browser and API ranked sources differ')
      }
      assert.equal(s.evidenceCount, Math.min(12, sessions / 10))
      assert.ok(s.processToVisibleMs >= s.clickToVisibleMs, 'Invalid browser timings')
      if (summary.firstPageMs || s.clickToPageMs !== undefined) {
        assert.ok(Number.isFinite(s.clickToPageMs) && s.clickToPageMs >= s.clickToVisibleMs, 'Incomplete browser page')
      }
    }
  }
  const unchanged = [...restarts, ...warm, ...ui]
  if (report.browser) unchanged.push(report.browser)
  for (const s of unchanged) {
    assert.equal(s.extraReads, 0, 'Search indexed events outside the fixture')
    assert.equal(s.indexEventsRead, 0, 'Search reread unchanged history')
    assert.equal(s.indexSessionsRead, 0)
  }
  assert.equal(localized.outsideFirstTen, 0, 'Reconciliation read unchanged sessions')
  assert.ok(localized.indexSessionsRead <= 10)
  const localizedEvents = 10 * (events / sessions + 1) + sessions
  assert.ok(localized.indexEventsRead <= localizedEvents, 'Repeated localized history reads')
  const controlled = [build, append, localized, report.browserRestarts?.build].filter(Boolean)
  for (const s of controlled) {
    assert.equal(s.extraSessionsRead, 0, 'Unexpected non-fixture session in controlled update')
  }
  for (const s of [...controlled, ...unchanged]) {
    for (const field of ['fixtureReads', 'extraReads', 'extraSessionsRead', 'providerCalls']) {
      assert.ok(Number.isSafeInteger(s[field]) && s[field] >= 0, 'Missing reading for ' + field)
    }
    assert.ok(s.providerCalls > 0, 'Missing indexed search')
    assert.equal(s.fixtureReads + s.extraReads, s.indexEventsRead, 'Unaccounted index events')
    assert.ok(s.extraSessionsRead <= s.indexSessionsRead, 'Unaccounted extra sessions')
    assert.ok(!s.extraReads || s.extraSessionsRead, 'Extra events without a session')
  }
  if (enforce) {
    assert.ok(events === 100_000 && restarts.length >= 20, 'Need 20 full restarts')
    assert.equal(new Set(restarts.map(s => s.workspace)).size, 10, 'Need all workspaces')
    for (const kind of ['frequent', 'rare', 'miss']) {
      assert.equal(summary.warmWebMs[kind].samples, 20, 'Need 20 warm queries per class')
    }
    assert.ok(summary.firstWebMs.p95 < 1000, 'First Web query p95 exceeded target')
    assert.ok(summary.firstEvidenceMs.p95 < 1000, 'First evidence p95 exceeded target')
    assert.ok(summary.memoryMs.p95 < 100, 'Memory retrieval p95 exceeded target')
    if (report.browserRestarts) assert.ok(summary.firstVisibleMs.p95 < visibleTargetMs, 'First visible source p95 exceeded target')
  }
}
