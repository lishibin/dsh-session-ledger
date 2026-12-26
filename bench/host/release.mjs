import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { fixtureHash, restartQuery, warmQueries } from './fixture.mjs'
import { summarize, validate } from './report.mjs'

const digest = data => createHash('sha256').update(data).digest('hex')

// Recheck a saved run against the exact archive and the expected test
// settings. The report is local evidence, not signed Host provenance.
export function reviewRelease(report, { archive, plugin, host }) {
  assert.ok(archive.length > 0, 'Empty archive')
  assert.equal(report.packageSha256, digest(archive), 'Archive differs from the tested package')
  assert.equal(report.pluginVersion, plugin, 'Unexpected installed plugin version')
  assert.equal(report.hostVersion, host, 'Unexpected Host version')
  assert.equal(report.persistence, 'default', 'Experimental persistence configuration')
  const patch = readFileSync(new URL('../../docs/examples/web-search.yml', import.meta.url))
  assert.equal(report.patchSha256, digest(patch), 'Expected the default search configuration')
  assert.ok(report.sessions === 1000 && report.workspaces === 10 && report.events === 100_000,
    'Expected the full M7 fixture')
  const warm = warmQueries()
  assert.equal(report.warm.length, warm.length, 'Incomplete warm run')
  for (const [i, sample] of report.warm.entries()) {
    assert.ok(sample.kind === warm[i].kind && sample.workspace === warm[i].workspace,
      'Unexpected warm query order')
  }
  assert.ok(report.browser && report.browserRestarts?.version, 'Missing browser exercise or restart run')
  const { build, samples } = report.browserRestarts
  assert.ok(build?.indexEventsRead === report.events && build.indexSessionsRead === report.sessions,
    'Missing independent browser index build')
  assert.equal(report.browser.eventsBeforeLaunch, report.events + 2 * report.sessions,
    'Expected the browser exercise after both appends')
  for (const sample of [build, report.browser, ...samples]) {
    assert.equal(sample.errorCode, undefined)
    assert.equal(sample.evidenceCount, 12, 'Incomplete browser results')
  }
  for (const [i, sample] of report.restarts.entries()) {
    const expected = restartQuery(i)
    assert.ok(sample.kind === expected.kind && sample.workspace === expected.workspace,
      'Unexpected restart query order')
    assert.match(sample.cardsSha256, /^[a-f0-9]{64}$/)
  }
  for (const sample of [report.browser, ...samples]) {
    assert.ok(Number.isFinite(sample.clickToVisibleMs) && sample.clickToVisibleMs >= 0
      && Number.isFinite(sample.clickToPageMs) && sample.clickToPageMs >= sample.clickToVisibleMs,
      'Missing completed page')
  }
  // Recompute instead of trusting a stale summary from an earlier run.
  const summary = summarize(report)
  validate({ ...report, summary }, true)
  assert.equal(report.fixtureSha256, fixtureHash(report.sessions), 'Different synthetic history')
  return summary
}
