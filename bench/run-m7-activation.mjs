import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { parseArgs } from 'node:util'
import { withWebProfile } from '../scripts/web-profile.mjs'
import { fixtureHash, restartQuery, verifyPage } from './host/fixture.mjs'
import { listingStats, timings, verifyActivationPair } from './host/report.mjs'
import { connect, withHost } from './host/web.mjs'

const { values: { smoke } } = parseArgs({ options: { smoke: { type: 'boolean' } } })
const sessions = smoke ? 40 : 1000
const runs = smoke ? 2 : 20
const plugin = process.env.LEDGER_SMOKE_PACKAGE || undefined
const digest = data => createHash('sha256').update(data).digest('hex')

// Keep this diagnostic independent of the browser and release measurements.
// Build once, then run each half of each pair as the first query of a new Host.
await withWebProfile(async profile => {
  const hostVersion = execFileSync(profile.dsh, ['--version'], { env: profile.env, encoding: 'utf8' }).trim()
  const packageSha256 = plugin && isAbsolute(plugin) && plugin.endsWith('.tgz') ? digest(await readFile(plugin)) : null
  const patch = await readFile(new URL('../docs/examples/web-search.yml', import.meta.url), 'utf8')
  const probe = new URL('./host/activation-probe.mjs', import.meta.url).href
  await profile.patch(patch.trimEnd() + '\n- insert:\n    - id: ledger-m7-activation\n      name: ' + JSON.stringify(probe) + '\n')

  async function measure(when, spec) {
    const env = { ...profile.env, LEDGER_BENCH_ACTIVATION: when }
    const phase = when === 'build' ? 'build' : 'restart'
    const [row] = await withHost({ ...profile, env }, phase, sessions, async entry => {
      const { call, ids } = await connect(entry)
      const start = performance.now()
      const page = await call({ action: 'search', workspace: ids[spec.workspace], query: spec.query })
      const webMs = performance.now() - start
      verifyPage(page, sessions, spec)
      // Exclude the opaque, restart-specific reference from the comparison.
      const sources = page.items.map(({ sessionId, eventSeq, eventTime, snippet }) =>
        [sessionId, eventSeq, eventTime, snippet])
      return [{ webMs, pageSha256: digest(JSON.stringify(sources)) }]
    })
    return row
  }

  const build = await measure('build', restartQuery(0))
  assert.equal(build.indexEventsRead, sessions * 100)
  const pairs = []
  for (let i = 0; i < runs; i++) {
    const spec = restartQuery(i)
    const order = i % 2 ? ['late', 'early'] : ['early', 'late']
    const pair = { order, workspace: spec.workspace }
    for (const when of order) pair[when] = await measure(when, spec)
    verifyActivationPair(pair, sessions)
    pairs.push(pair)
    console.log('Pair', i + 1, 'early / late lists', pair.early.indexLists.length, pair.late.indexLists.length)
  }
  const summary = { lateSlower: pairs.filter(p => p.late.webMs > p.early.webMs).length }
  for (const when of ['early', 'late']) {
    const rows = pairs.map(pair => pair[when])
    summary[when] = { webMs: timings(rows, 'webMs'), providerMs: timings(rows, 'providerMs'), lists: listingStats(rows) }
  }
  const report = { generatedAt: new Date().toISOString(), node: process.version, hostVersion, packageSha256,
    sessions, fixtureSha256: fixtureHash(sessions), build, pairs, summary }
  await mkdir('bench/results', { recursive: true })
  const file = smoke ? 'm7-activation-smoke.json' : 'm7-activation.json'
  await writeFile('bench/results/' + file, JSON.stringify(report, null, 2) + '\n')
  console.log(JSON.stringify(summary, null, 2))
}, plugin)
