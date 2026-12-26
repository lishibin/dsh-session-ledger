import assert from 'node:assert/strict'
import { writeFile, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import { sha256 } from '../src/hash.mjs'
import { checkUpgradeSource, seedPatch, withWebProfile } from './web-profile.mjs'

const web = process.argv.includes('--browser') ? await import('./web-smoke.mjs') : undefined
const target = process.env.LEDGER_SMOKE_PACKAGE
const upgradeFrom = process.env.LEDGER_UPGRADE_FROM
const restore = process.argv.includes('--restore')
if (restore && !web) throw new Error('Restore checks require --browser')
if (upgradeFrom && (!web || !target)) throw new Error('Upgrade checks require --browser and LEDGER_SMOKE_PACKAGE')

async function checkApiClients(entry) {
  for (const interactions of ['none', 'answer']) {
    const url = new URL(entry)
    url.pathname = '/connect'
    url.searchParams.set('interactions', interactions)
    const login = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(5000) })
    assert.equal(login.status, 302, 'Host must admit the test API client')
    const cookie = login.headers.get('set-cookie')?.split(';')[0]
    assert.ok(cookie, 'Host must issue an API session')
    // Some Hosts let an authenticated API owner load the application shell.
    // Rendering that page must never grant access to the panel.
    const index = await fetch(new URL('/', url), { headers: { cookie }, signal: AbortSignal.timeout(5000) })
    assert.ok([200, 401, 403].includes(index.status), 'Unexpected Host page response for API client')
    await index.arrayBuffer()
    const asset = await fetch(new URL('/dsh-session-ledger/', url), {
      headers: { cookie }, signal: AbortSignal.timeout(5000),
    })
    assert.equal(asset.status, 403, 'API client must not open the panel (' + interactions + ')')
    const command = await fetch(new URL('/dsh-session-ledger/api', url), {
      method: 'POST', headers: { cookie, 'Content-Type': 'application/json', 'X-Session-Ledger': '1' },
      body: JSON.stringify({ action: 'workspaces' }), signal: AbortSignal.timeout(5000),
    })
    assert.equal(command.status, 403, 'API client must not access the ledger (' + interactions + ')')
  }
}

// A healthy Web shell can outlive a rejected plugin. Ask as an admitted
// browser, so a missing cookie or a generic Host failure cannot pass.
async function browserWorkspaces(entry) {
  const login = await fetch(entry, { redirect: 'manual', signal: AbortSignal.timeout(5000) })
  assert.equal(login.status, 303, 'Host must admit the test browser')
  const cookie = login.headers.get('set-cookie')?.split(';')[0]
  assert.ok(cookie, 'Host must issue a browser session')
  const shell = await fetch(new URL('/', entry), { headers: { cookie }, signal: AbortSignal.timeout(5000) })
  assert.equal(shell.status, 200)
  await shell.arrayBuffer()
  return fetch(new URL('/dsh-session-ledger/api', entry), {
    method: 'POST', redirect: 'error', headers: { cookie, 'Content-Type': 'application/json', 'X-Session-Ledger': '1' },
    body: JSON.stringify({ action: 'workspaces' }), signal: AbortSignal.timeout(5000),
  })
}

async function boot({ home, dsh, args, env }, phase, expectedFailure) {
  const resultPath = join(home, 'probe.json')
  await rm(resultPath, { force: true })
  const child = spawn(dsh, args, {
    env: { ...env, LEDGER_SMOKE_PHASE: phase }, stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  let spawnError
  child.on('error', (error) => { spawnError = error })
  child.stdout.on('data', (chunk) => { output += chunk })
  child.stderr.on('data', (chunk) => { output += chunk })
  const stopped = new Promise((resolve) => child.once('close', resolve))
  try {
    for (let attempt = 0; attempt < 240; attempt++) {
      if (spawnError) throw spawnError
      if (child.exitCode !== null) throw new Error('Host exited before activation')
      const match = output.match(/dsh web: (http:\/\/127\.0\.0\.1:\d+\/\?token=\S+)/)
      let probe
      try { probe = JSON.parse(await readFile(resultPath, 'utf8')) } catch {}
      if (expectedFailure) {
        assert.ok(!probe, 'Ledger services unexpectedly registered during ' + phase)
        if (match && output.includes('LedgerError: ' + expectedFailure)) {
          const api = await browserWorkspaces(match[1])
          assert.ok([404, 405].includes(api.status), 'Ledger route unexpectedly available after restore rejection')
          await api.arrayBuffer()
          await assert.rejects(readFile(resultPath), { code: 'ENOENT' })
          console.log('Rejected ' + phase + ' before serving the ledger.')
          return
        }
      }
      if (match && probe) {
        if (web && phase === 'fresh' && !(await readFile(join(home, 'seeded'), 'utf8').catch(() => ''))) {
          await delay(250)
          continue
        }
        assert.equal(probe.storage, 'ready')
        assert.equal(probe.confirmation, true)
        if (phase === 'seed-backup' || phase === 'inspect-backup') return probe.snapshot
        assert.equal(probe.memories, 0)
        if (phase === 'reindex' || phase === 'verified') {
          assert.match(probe.forgetAuditId, /^forget-/, 'Expected one forget audit linked to the durable marker')
        }
        const api = new URL('/dsh-session-ledger/api', match[1])
        const anon = await fetch(api, { signal: AbortSignal.timeout(5000) })
        assert.ok([401, 403].includes(anon.status), 'Panel requires authenticated browser access')
        if (web && phase !== 'verified') {
          if (phase === 'reindex') assert.equal(probe.originalIndexed, true, 'Original missing from Harness search')
          await web.exercise(match[1], phase)
          return
        }
        await checkApiClients(match[1])
        const workspaces = await browserWorkspaces(match[1])
        assert.equal(workspaces.status, 200)
        assert.ok(Array.isArray((await workspaces.json()).items))
        return
      }
      await delay(250)
    }
    throw new Error('Host or ledger services did not become ready within 60 seconds')
  } catch (error) {
    // Do not print the web authentication URL from the captured startup log.
    throw new Error((error.message + '\n' + output.slice(-3000)).replace(/token=[^\s]+/g, 'token=[REDACTED]'))
  } finally {
    child.kill('SIGTERM')
    const force = setTimeout(() => child.kill('SIGKILL'), 5000)
    await stopped
    clearTimeout(force)
  }
}

await withWebProfile(async profile => {
  const probePath = join(profile.home, 'probe.mjs')
  const resultPath = join(profile.home, 'probe.json')
  await writeFile(probePath, `
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
export const name = 'ledger-smoke-probe'
export const inject = ['sessionLedger', 'sessionLedgerConfirmation', 'sessionQuery']
export async function apply(ctx) {
  const home = process.env.LEDGER_TEST_HOME
  if (!home || home !== process.env.DSH_HOME) throw new Error('Expected an isolated smoke profile')
  const phase = process.env.LEDGER_SMOKE_PHASE
  let snapshot
  if (${restore} && ['restart', 'seed-backup', 'inspect-backup'].includes(phase)) {
    const store = ctx.sessionLedger.store
    const tables = ['candidates', 'memories', 'audit', 'forgotten']
    if (phase === 'seed-backup') {
      const backup = JSON.parse(await readFile(join(home, 'before.json'), 'utf8'))
      for (const table of tables) {
        if ((await store.list(table)).length) throw new Error('Expected an empty fixture domain')
        for (const row of backup[table]) await store.put(table, row.id, row)
      }
    }
    snapshot = {}
    for (const table of tables) snapshot[table] = (await store.list(table)).sort((a, b) => a.id.localeCompare(b.id))
  }
  const health = await ctx.sessionLedger.health()
  const matches = process.env.LEDGER_SMOKE_PHASE === 'reindex'
    ? await ctx.sessionQuery.searchSessions({ query: 'deployments', limit: 12 }) : undefined
  const memories = await ctx.sessionLedger.listMemories({ workspaceId: 'smoke-workspace' })
  let forgetAuditId
  if (['reindex', 'verified'].includes(process.env.LEDGER_SMOKE_PHASE)) {
    const store = ctx.sessionLedger.store
    const markers = await store.list('forgotten')
    const events = (await store.list('audit')).filter(row => row.action === 'source.forgotten')
    if (events.length === 1 && markers.length === 1
      && events[0].targetId === markers[0].id && events[0].createdAt === markers[0].createdAt
      && events[0].details.scope === 'workspace-event'
      && !/atlas|deployments|previous image|48 hours/i.test(JSON.stringify(events))) {
      forgetAuditId = events[0].id
    }
  }
  await writeFile(join(home, 'probe.json'), JSON.stringify({
    snapshot,
    storage: health.storage.status,
    forgetAuditId,
    confirmation: typeof ctx.sessionLedgerConfirmation.request === 'function',
    memories: memories.length,
    originalIndexed: matches?.items.some(hit => hit.header.id === 'atlas-release'),
  }), { mode: 0o600 })
}
`)
  const base = `- insert:\n    - id: ledger-smoke-probe\n      name: ${JSON.stringify(pathToFileURL(probePath).href)}\n`
  await profile.patch(base + (web ? seedPatch : ''))
  const fromVersion = upgradeFrom && profile.version()
  const manifest = upgradeFrom && JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  if (upgradeFrom) checkUpgradeSource(upgradeFrom, fromVersion, manifest.version)
  await boot(profile, 'fresh')
  if (upgradeFrom) {
    profile.add(target)
    assert.equal(profile.version(), manifest.version)
    console.log('Upgraded the same Web profile from ' + fromVersion + ' to ' + manifest.version)
  }
  if (web) await profile.patch(base + web.indexPatch)
  await boot(profile, 'restart')
  if (web) {
    const { snapshot } = JSON.parse(await readFile(resultPath, 'utf8'))
    const checkpoint = join(profile.home, 'forgotten.json')
    const withCheckpoint = (key, file = checkpoint) => base + web.indexPatch
      + `- id: dsh-session-ledger\n  config:\n    ${key}: ${JSON.stringify(file)}\n`
    // The SQLite test index is in memory, so a third boot rebuilds it from scratch.
    await profile.patch(withCheckpoint('exportForgottenTo'))
    await boot(profile, 'reindex')
    const { forgetAuditId } = JSON.parse(await readFile(resultPath, 'utf8'))
    const saved = JSON.parse(await readFile(checkpoint, 'utf8'))
    assert.equal(saved.keys.length, 1, 'Export the source forgotten on the previous boot')
    if (restore) {
      // Exercise a backup that actually contains the source now blocked.
      const linksSource = row => row.evidence.some(({ workspaceId, sessionId, eventSeq }) =>
        sha256(JSON.stringify([workspaceId, sessionId, Number(eventSeq)])) === saved.keys[0])
      assert.equal(snapshot.forgotten.length, 0)
      const memory = snapshot.memories.find(m => m.status === 'active' && linksSource(m))
      assert.ok(memory && snapshot.candidates.some(c => c.id === memory.sourceCandidateId && linksSource(c)),
        'Expected a saved memory and its candidate from the forgotten source')
      const invalid = 'Cannot verify the forgotten-source checkpoint'
      const broken = join(profile.home, 'broken.json')
      await profile.patch(withCheckpoint('verifyForgottenFrom', broken))
      await boot(profile, 'missing checkpoint', invalid)
      await writeFile(broken, JSON.stringify({ ...saved, keys: [] }), { flag: 'wx', mode: 0o600 })
      await boot(profile, 'corrupt checkpoint', invalid)

      // Fork the synthetic, pre-forget records through the store API only.
      // Never change the current profile's decisions or copy Host internals.
      await withWebProfile(async old => {
        await old.patch(base)
        await writeFile(join(old.home, 'before.json'), JSON.stringify(snapshot), { flag: 'wx', mode: 0o600 })
        assert.ok(isDeepStrictEqual(await boot(old, 'seed-backup'), snapshot), 'Backup fixture mismatch')
        await old.patch(withCheckpoint('verifyForgottenFrom'))
        await boot(old, 'rolled-back ledger', 'The restored ledger lacks 1 forgotten-source markers')
        // Inspect only this disposable copy, with no browser pointed at it.
        await old.patch(base)
        assert.ok(isDeepStrictEqual(await boot(old, 'inspect-backup'), snapshot), 'Rejection mutated the backup')
        console.log('Pre-forget candidate, active memory and backup tables unchanged after rejection.')
      }, target || undefined)
    }
    await profile.patch(withCheckpoint('verifyForgottenFrom'))
    await boot(profile, 'verified')
    assert.equal(JSON.parse(await readFile(resultPath, 'utf8')).forgetAuditId, forgetAuditId)
    console.log('Forgotten-source checkpoint passed with one marker and one matching audit across both restarts.')
  }
  console.log('Host smoke passed: fresh isolated Web profile, no configured secret, ledger services active, HTTP 200, restart successful.')
}, upgradeFrom || target || undefined)
