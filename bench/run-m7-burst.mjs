import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { loadavg } from 'node:os'
import { isAbsolute } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { withWebProfile } from '../scripts/web-profile.mjs'
import { launchBrowser, openPanel } from '../scripts/web-smoke.mjs'
import { fixtureHash, restartQuery, terms, verifyCards, verifyPage, workspaceTitle } from './host/fixture.mjs'
import { timings } from './host/report.mjs'
import { connect, observeHost, withHost } from './host/web.mjs'

const { values } = parseArgs({ options: { smoke: { type: 'boolean' } } })
const sessions = values.smoke ? 40 : 1000
const groups = values.smoke ? 2 : 20
const size = 4
const intervalMs = 70
const plugin = process.env.LEDGER_SMOKE_PACKAGE || undefined

// Executed in the panel. Measure from the last form submission, with no
// Playwright round trips between submissions or while checking visibility.
async function burst(input, { queries, label, intervalMs }) {
  if (document.querySelector('#workspace').selectedOptions[0]?.label !== label) throw new Error('Wrong workspace')
  const submitted = []
  for (const query of queries) {
    if (submitted.length) await new Promise(resolve => setTimeout(resolve, intervalMs))
    input.value = query
    input.dispatchEvent(new Event('input', { bubbles: true }))
    submitted.push(performance.now())
    input.form.requestSubmit()
  }
  const start = submitted.at(-1)
  while (performance.now() - start < 30_000) {
    await new Promise(requestAnimationFrame)
    const first = document.querySelector('article')
    if (document.querySelector('#content .empty button')) throw new Error('Search failed')
    if (!first || !['.excerpt', '.ref bdi', '.open'].every(selector => {
      const node = first.querySelector(selector)
      if (!node?.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return false
      const rect = node.getBoundingClientRect()
      return rect.width > 0 && rect.height > 0 && rect.top >= 0 && rect.bottom <= innerHeight
    })) continue
    const visibleMs = performance.now() - start
    const initial = first.querySelector('.excerpt').textContent
    const id = first.querySelector('.ref bdi').textContent
    while (!document.querySelector('.summary')) {
      if (performance.now() - start >= 30_000 || document.querySelector('#content .empty button')) {
        throw new Error('Incomplete search page')
      }
      await new Promise(requestAnimationFrame)
    }
    const pageMs = performance.now() - start
    const hits = [...document.querySelectorAll('article')].map(row => ({
      id: row.querySelector('.ref bdi').textContent, text: row.querySelector('.excerpt').textContent,
    }))
    if (hits[0]?.id !== id || hits[0]?.text !== initial) throw new Error('Unexpected leading source')
    return { visibleMs, pageMs, spanMs: start - submitted[0], hits }
  }
  throw new Error('No visible source for the last search')
}

async function exercise(entry) {
  const browser = await launchBrowser()
  try {
    const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1280, height: 820 } })
    const panel = await openPanel(page, entry)
    const samples = []
    for (let i = 0; i < groups; i++) {
      const workspace = i % 10
      const label = workspaceTitle(workspace)
      await panel.locator('#workspace').selectOption({ label })
      const queries = Array.from({ length: size }, (_, j) => terms[(i + j) % terms.length])
      const { hits, ...timing } = await panel.locator('#query').evaluate(burst, { queries, label, intervalMs })
      verifyCards(hits, sessions, { workspace, query: queries.at(-1) })
      samples.push({ workspace, load1m: loadavg()[0], ...timing })
      // Give outstanding responses time to settle outside the measured interval.
      await delay(250)
    }
    return samples
  } finally { await browser.close() }
}

await withWebProfile(async profile => {
  const hostVersion = execFileSync(profile.dsh, ['--version'], { env: profile.env, encoding: 'utf8' }).trim()
  const packageSha256 = plugin && isAbsolute(plugin) && plugin.endsWith('.tgz')
    ? createHash('sha256').update(await readFile(plugin)).digest('hex') : null
  const patch = await readFile(new URL('../docs/examples/web-search.yml', import.meta.url), 'utf8')
  const probe = new URL('./host/probe.mjs', import.meta.url).href
  await profile.patch(patch.trimEnd() + '\n- insert:\n    - id: ledger-m7-probe\n      name: ' + JSON.stringify(probe) + '\n')
  console.log('Building the burst test index for', sessions * 100, 'events')
  const [build] = await withHost(profile, 'build', sessions, async entry => {
    const { call, ids } = await connect(entry)
    const spec = restartQuery(0)
    const page = await call({ action: 'search', workspace: ids[spec.workspace], query: spec.query })
    verifyPage(page, sessions, spec)
    return [{}]
  })
  assert.equal(build.indexEventsRead, sessions * 100)
  const { samples, metrics } = await observeHost(profile, 'restart', sessions, exercise)
  const sum = key => metrics.reduce((n, s) => n + s[key], 0)
  const summary = {
    groups, submitted: groups * size, observed: metrics.length,
    cancelled: metrics.filter(s => s.cancelled).length,
    completed: metrics.filter(s => s.errorCode === undefined).length,
    listCalls: sum('listCalls'), sourceEventsRead: sum('sourceEventsRead'), indexEventsRead: sum('indexEventsRead'),
    finalSearchMs: timings(samples, 'visibleMs'),
    finalPageMs: timings(samples, 'pageMs'),
  }
  const report = { generatedAt: new Date().toISOString(), node: process.version, hostVersion, packageSha256,
    sessions, fixtureSha256: fixtureHash(sessions), size, intervalMs, summary, samples, metrics }
  await mkdir('bench/results', { recursive: true })
  const file = values.smoke ? 'm7-burst-smoke.json' : 'm7-burst.json'
  await writeFile('bench/results/' + file, JSON.stringify(report, null, 2) + '\n')
  console.log(summary)
  assert.equal(samples.length, groups)
  assert.ok(summary.completed >= groups && summary.observed <= summary.submitted)
  for (const sample of metrics) {
    if (!sample.cancelled) {
      assert.equal(sample.errorCode, undefined)
      assert.equal(sample.evidenceCount, Math.min(12, sessions / 10))
    }
  }
}, plugin)
