import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { cpus, totalmem } from 'node:os'
import { isAbsolute } from 'node:path'
import { parseArgs } from 'node:util'
import { withWebProfile } from '../scripts/web-profile.mjs'
import { fixtureHash, restartQuery, verifyPage, warmQueries } from './host/fixture.mjs'
import { connect, withHost } from './host/web.mjs'
import { summarize, validate } from './host/report.mjs'

const { values } = parseArgs({ options: {
  runs: { type: 'string' }, smoke: { type: 'boolean' }, enforce: { type: 'boolean' },
  browser: { type: 'boolean' }, persistence: { type: 'string', default: 'default' },
} })
const { persistence } = values
assert.ok(['default', 'jsonl-12', 'sqlite'].includes(persistence), 'Use --persistence=default, jsonl-12 or sqlite')
const sessions = values.smoke ? 40 : 1000
const runs = Number(values.runs ?? (values.smoke ? 1 : 20))
assert.ok(Number.isSafeInteger(runs) && runs > 0, '--runs requires a positive integer')
assert.ok(!values.enforce || (!values.smoke && runs >= 20), 'Timing checks require at least 20 full restarts')

const plugin = process.env.LEDGER_SMOKE_PACKAGE || undefined
const packageSha256 = plugin && isAbsolute(plugin) && plugin.endsWith('.tgz')
  ? createHash('sha256').update(await readFile(plugin)).digest('hex') : null

await withWebProfile(async profile => {
  const { dsh } = profile
  const hostVersion = execFileSync(dsh, ['--version'], { env: profile.env, encoding: 'utf8' }).trim()
  const pluginVersion = profile.version()
  const indexPatch = await readFile(new URL('../docs/examples/web-search.yml', import.meta.url), 'utf8')
  // Only this disposable profile owns the session store. The shipped plugin
  // never selects a persistence backend or migrates a user's history.
  const storagePatch = persistence === 'default' ? ''
    : await readFile(new URL('./host/persistence-' + persistence + '.yml', import.meta.url), 'utf8')
  const patch = storagePatch + indexPatch
  const configure = target => target.patch(patch.trimEnd() + `
- insert:
    - id: ledger-m7-probe
      name: ${JSON.stringify(new URL('./host/probe.mjs', import.meta.url).href)}
`)
  await configure(profile)
  const warm = []
  const restarts = []
  let saved
  const execute = (phase, iteration = 0) => withHost(profile, phase, sessions, async (entry, started) => {
    const { call, ids } = await connect(entry)
    const samples = []
    const search = async spec => {
      const begin = performance.now()
      const page = await call({ action: 'search', workspace: ids[spec.workspace], query: spec.query })
      const end = performance.now()
      const cardsSha256 = verifyPage(page, sessions, spec)
      samples.push({
        kind: spec.kind, workspace: spec.workspace, webMs: end - begin, cardsSha256,
        ...(samples.length ? {} : { beforeSearchMs: begin - started, processToResultMs: end - started }),
      })
      return page.items[0]
    }
    const first = await search({
      append: { kind: 'append', workspace: 0, query: 'reconcile' },
      localized: { kind: 'localized', workspace: 0, query: 'localized' },
    }[phase] ?? restartQuery(iteration))
    const memories = workspace => call({ action: 'memories', workspace: ids[workspace] }).then(r => r.items)
    if (phase === 'build') {
      const workspace = ids[0]
      const text = 'Keep the previous deployment image for 48 hours.'
      const preview = await call({ action: 'preview', workspace, source: first.source, text, kind: 'decision' })
      assert.equal(preview.text, text)
      assert.equal(preview.sources[0].sessionId, first.sessionId)
      assert.deepEqual(await memories(0), [])
      saved = await call({ action: 'confirm', workspace, review: preview.review })
      assert.equal(saved.status, 'active')
      assert.deepEqual(saved.sources, preview.sources)
    } else {
      const begin = performance.now()
      const restored = await memories(0)
      samples[0].memoryMs = performance.now() - begin
      assert.deepEqual(restored, [saved])
      assert.deepEqual(await memories(1), [])
      if (phase === 'localized') {
        await call({ action: 'revoke', workspace: ids[0], memoryId: saved.id })
        await call({ action: 'delete', workspace: ids[0], memoryId: saved.id })
        assert.deepEqual(await memories(0), [])
      } else if (phase === 'restart' && iteration === runs - 1) {
        for (const spec of warmQueries().slice(0, values.smoke ? 6 : 60)) await search(spec)
      }
    }
    return samples
  })
  console.log('Building', sessions * 100, 'events on DSH', hostVersion, 'with plugin', pluginVersion, 'persistence', persistence)
  const [build] = await execute('build')
  console.log('Build', build)
  assert.equal(build.indexEventsRead, sessions * 100, 'Expected a cold, fully observed index build')
  for (let i = 0; i < runs; i++) {
    const [sample, ...hot] = await execute('restart', i)
    console.log('Restart', i + 1, sample)
    restarts.push(sample)
    warm.push(...hot)
  }
  const [append] = await execute('append')
  console.log('Append', append)
  const [localized] = await execute('localized')
  console.log('Localized', localized)
  const report = {
    generatedAt: new Date().toISOString(), hostVersion, pluginVersion, packageSha256, node: process.version,
    persistence, patchSha256: createHash('sha256').update(patch).digest('hex'),
    platform: process.platform, arch: process.arch, cpu: cpus()[0]?.model, logicalCpus: cpus().length, memoryBytes: totalmem(),
    fixtureSha256: fixtureHash(sessions), sessions, events: sessions * 100, workspaces: 10,
    // Unavailable on the public search API. Never infer writes from storage reads.
    providerCounters: { fullRebuilds: null, documentsAdded: null, documentsUpdated: null, documentsDeleted: null },
    build, restarts, warm, append, localized,
  }
  report.summary = summarize(report)
  console.log('Summary (ms)', report.summary)
  await mkdir('bench/results', { recursive: true })
  const suffix = persistence === 'default' ? '' : '-' + persistence
  const output = 'bench/results/m7-' + (values.smoke ? 'smoke' : 'latest') + suffix + '.json'
  const save = (data = report) => writeFile(output, JSON.stringify(data, null, 2) + '\n')
  // An interrupted browser run must never look like a successful API-only run.
  if (values.browser) report.browserRestarts = { samples: [] }
  await save()
  if (values.browser) {
    // Browser activity can append Host events even without explicitly
    // opening a conversation. Finish both controlled updates first.
    const ui = await import('./host/browser.mjs')
    const [observation] = await withHost(profile, 'restart', sessions, ui.exerciseSearch)
    report.browser = { eventsBeforeLaunch: sessions * 102, ...observation }
    console.log('Browser', report.browser)
    await save()
    // Check this sample with the rest after saving the independent UI run.
    await withWebProfile(async fresh => {
      assert.equal(fresh.version(), pluginVersion)
      await configure(fresh)
      report.browserRestarts = await ui.browserRestarts(fresh, sessions, runs,
        partial => save({ ...report, browserRestarts: partial }))
    }, plugin)
    assert.equal(report.browserRestarts.samples.length, runs)
    report.summary = summarize(report)
    console.log('First visible source (ms)', report.summary.firstVisibleMs)
    console.log('Browser phases', report.summary.browserPhases)
    await save()
  }
  validate(report, values.enforce)
}, plugin)
