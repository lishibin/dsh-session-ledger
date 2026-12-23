import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { parseArgs } from 'node:util'
import { withWebProfile } from '../scripts/web-profile.mjs'
import { fixtureHash, verifyPage } from './host/fixture.mjs'
import { timings } from './host/report.mjs'
import { connect, withHost } from './host/web.mjs'

const { values: { smoke } } = parseArgs({ options: { smoke: { type: 'boolean' } } })
const sessions = smoke ? 40 : 1000
const runs = smoke ? 2 : 20
const later = smoke ? [1, 3] : [1, 4, 7, 10]
const plugin = process.env.LEDGER_SMOKE_PACKAGE || undefined
const spec = { workspace: 0, kind: 'frequent', query: 'policy' }
const source = ({ sessionId, eventSeq, snippet, eventTime }) => ({ sessionId, eventSeq, snippet, eventTime })
const digest = value => createHash('sha256').update(value).digest('hex')

// Each session has ten matches for "policy". Hiding one winner changes
// its message, while the Host's session ranking must remain intact.
await withWebProfile(async profile => {
  const hostVersion = execFileSync(profile.dsh, ['--version'], { env: profile.env, encoding: 'utf8' }).trim()
  const packageSha256 = plugin && isAbsolute(plugin) && plugin.endsWith('.tgz') ? digest(await readFile(plugin)) : null
  const patch = await readFile(new URL('../docs/examples/web-search.yml', import.meta.url), 'utf8')
  const probe = new URL('./host/probe.mjs', import.meta.url).href
  await profile.patch(patch.trimEnd() + '\n- insert:\n    - id: ledger-m7-probe\n      name: ' + JSON.stringify(probe) + '\n')

  let original
  const hidden = new Set()
  async function measure(phase, forget) {
    const replacingFirst = hidden.has(0)
    const count = hidden.size
    const samples = await withHost(profile, phase, sessions, async entry => {
      const { call, ids } = await connect(entry)
      const workspace = ids[spec.workspace]
      const results = []
      let page
      for (let i = 0; i < (phase === 'build' ? 1 : runs); i++) {
        let first, firstMs
        const start = performance.now()
        page = await call({ action: 'search', workspace, query: spec.query }, item => {
          firstMs = performance.now() - start
          assert.equal(first, undefined)
          assert.equal(Object.hasOwn(item, 'source'), false)
          first = source(item)
        })
        const pageMs = performance.now() - start
        verifyPage(page, sessions, spec)
        const current = page.items.map(source)
        assert.deepEqual(first, current[0])
        original ??= current
        for (const [rank, item] of current.entries()) {
          assert.equal(item.sessionId, original[rank].sessionId)
          assert.equal(item.eventSeq !== original[rank].eventSeq, hidden.has(rank))
        }
        const pageSha256 = digest(JSON.stringify(current))
        if (i) assert.equal(pageSha256, results[0].pageSha256)
        results.push({ firstMs, pageMs, pageSha256 })
      }
      for (const rank of forget) {
        const target = { source: page.items[rank].source }
        const preview = await call({ action: 'previewForget', workspace, target })
        assert.deepEqual(source(preview.source), original[rank])
        const result = await call({ action: 'confirmForget', workspace, review: preview.review })
        assert.equal(result.status, 'forgotten')
        hidden.add(rank)
      }
      return results
    })
    for (const sample of samples) {
      assert.equal(sample.fixtureReads, phase === 'build' ? sessions * 100 : 0)
      assert.equal(sample.replacements, count)
      assert.equal(sample.replacementsBeforeFirst, Number(replacingFirst), 'A later lookup blocked the first source')
    }
    const summary = { firstMs: timings(samples, 'firstMs'), pageMs: timings(samples, 'pageMs') }
    console.log(phase, count, 'replacements', summary)
    return { summary, samples }
  }

  const build = await measure('build', later)
  const behind = await measure('restart', [0])
  const leading = await measure('restart', [])
  const report = { generatedAt: new Date().toISOString(), node: process.version, hostVersion, packageSha256,
    sessions, fixtureSha256: fixtureHash(sessions), later, build, behind, leading }
  await mkdir('bench/results', { recursive: true })
  const file = smoke ? 'm7-forget-smoke.json' : 'm7-forget.json'
  await writeFile('bench/results/' + file, JSON.stringify(report, null, 2) + '\n')
}, plugin)
