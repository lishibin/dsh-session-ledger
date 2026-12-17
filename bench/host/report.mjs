import assert from 'node:assert/strict'

// Nearest-rank percentiles over independent queries. Never add percentiles
// of separate stages to estimate an end-to-end time.
export function timings(samples, field) {
  const sorted = samples.map(s => s[field]).sort((a, b) => a - b)
  assert.ok(sorted.length && sorted.every(n => Number.isFinite(n) && n >= 0), 'Missing timing for ' + field)
  const rank = percent => sorted[Math.ceil(sorted.length * percent / 100) - 1]
  return { samples: sorted.length, p50: rank(50), p95: rank(95), p99: rank(99) }
}

export function summarize({ restarts, warm, browserRestarts }) {
  return {
    hostReadyMs: timings(restarts, 'hostReadyMs'),
    beforeFirstSearchMs: timings(restarts, 'beforeSearchMs'),
    firstWebMs: timings(restarts, 'webMs'),
    firstEvidenceMs: timings(restarts, 'evidenceMs'),
    firstProviderMs: timings(restarts, 'providerMs'),
    processToFirstResultMs: timings(restarts, 'processToResultMs'),
    memoryMs: timings(restarts, 'memoryMs'),
    ...(browserRestarts && {
      firstVisibleMs: timings(browserRestarts.samples, 'clickToVisibleMs'),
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
    for (const [i, s] of ui.entries()) {
      assert.equal(s.workspace, restarts[i].workspace)
      assert.equal(s.evidenceCount, Math.min(12, sessions / 10))
      assert.ok(s.processToVisibleMs >= s.clickToVisibleMs, 'Invalid browser timings')
    }
  }
  for (const s of [...restarts, ...warm, ...ui]) {
    assert.equal(s.indexEventsRead, 0, 'Search reread unchanged history')
    assert.equal(s.indexSessionsRead, 0)
  }
  assert.equal(localized.outsideFirstTen, 0, 'Reconciliation read unchanged sessions')
  assert.ok(localized.indexSessionsRead <= 10)
  if (enforce) {
    assert.ok(events === 100_000 && restarts.length >= 20, 'Need 20 full restarts')
    assert.equal(new Set(restarts.map(s => s.workspace)).size, 10, 'Need all workspaces')
    for (const kind of ['frequent', 'rare', 'miss']) {
      assert.equal(summary.warmWebMs[kind].samples, 20, 'Need 20 warm queries per class')
    }
    assert.ok(summary.firstWebMs.p95 < 1000, 'First Web query p95 exceeded target')
    assert.ok(summary.firstEvidenceMs.p95 < 1000, 'First evidence p95 exceeded target')
    assert.ok(summary.memoryMs.p95 < 100, 'Memory retrieval p95 exceeded target')
    if (report.browserRestarts) assert.ok(summary.firstVisibleMs.p95 < 1000, 'First visible source p95 exceeded target')
  }
}
