import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import { appendFileSync, realpathSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { basename, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { addition, history, localized, sessionId, workspaceTitle } from './fixture.mjs'

export const name = 'ledger-m7-probe'
export const inject = ['sessionLedger', 'sessionQuery', 'sessionPersistence', 'workspaceRegistry']

async function populate(ctx, home, phase, sessions) {
  // Resolve the public header builder from the running CLI, including its
  // session format version. No dependencies from the developer's profile.
  const host = createRequire(realpathSync(process.argv[1]))
  const { buildSessionHeader } = await import(pathToFileURL(host.resolve('@deepseek-ai/dsh-session')))
  const creating = phase === 'build'
  if (creating) assert.equal((await ctx.sessionPersistence.list()).length, 0)
  const workspaces = new Map()
  for (let n = 0; n < (phase === 'localized' ? 10 : sessions); n++) {
    const id = sessionId(n)
    const title = workspaceTitle(n)
    const rows = phase === 'localized' ? Array.from({ length: sessions / 10 }, (_, i) => localized(n, i))
      : creating ? history(n) : [addition(n)]
    const cwd = join(home, title)
    if (creating && !workspaces.has(title)) {
      await mkdir(cwd)
      workspaces.set(title, await ctx.workspaceRegistry.create(cwd, title))
    }
    const handle = creating
      ? await ctx.sessionPersistence.create(buildSessionHeader(id, { cwd, createdAt: rows[0].time }))
      : await ctx.sessionPersistence.open(id, 'write')
    try {
      assert.equal(handle.header.cwd, cwd)
      await handle.append(rows)
      await handle.flush()
    } finally {
      await handle.close()
    }
    if (creating) await workspaces.get(title).attachSession(id)
  }
  await ctx.sessionPersistence.flush()
}

// Instrument only public calls inside this disposable Host. Count events
// returned by storage handles, not bytes on disk or private SQLite writes.
export function observe(ctx, home) {
  const calls = new AsyncLocalStorage()
  function wrap(service, method, wrapper) {
    const original = service[method]
    service[method] = wrapper(original)
    ctx.effect(() => () => { service[method] = original })
  }
  wrap(ctx.sessionPersistence, 'list', original => async function (...args) {
    const scope = calls.getStore()
    if (scope) scope.sample.listCalls++
    if (!scope?.index) return original.apply(this, args)
    const start = performance.now()
    const rows = await original.apply(this, args)
    // Multiple list pairs can indicate the Host had to recheck a changing
    // corpus. Compare opaque revisions only within this one provider call.
    const stats = { ms: performance.now() - start, sessions: rows.length }
    const revisions = new Map(rows.map(row => [row.header.id, row.revision]))
    if (scope.previous) {
      let added = 0
      let changed = 0
      for (const [id, revision] of revisions) {
        if (!scope.previous.has(id)) added++
        else if (scope.previous.get(id) !== revision) changed++
      }
      stats.added = added
      stats.removed = scope.previous.size + added - revisions.size
      stats.revisionChanges = changed
    }
    scope.previous = revisions
    scope.sample.indexLists.push(stats)
    return rows
  })
  wrap(ctx.sessionPersistence, 'open', original => async function (id, access, options) {
    const handle = await original.call(this, id, access, options)
    const scope = calls.getStore()
    if (scope && access === 'read') {
      const read = handle.read
      handle.read = async function (...args) {
        const result = await read.apply(this, args)
        if (scope.index) {
          scope.ids.add(id)
          scope.sample.indexEventsRead += result.events.length
        } else {
          scope.sample.sourceEventsRead += result.events.length
        }
        return result
      }
    }
    return handle
  })
  wrap(ctx.sessionQuery, 'searchSessions', original => async function (...args) {
    const scope = calls.getStore()
    if (!scope) return original.apply(this, args)
    const start = performance.now()
    const page = await calls.run({ ...scope, index: true }, () => original.apply(this, args))
    scope.sample.providerMs = performance.now() - start
    return page
  })
  wrap(ctx.sessionLedger, 'searchEvidence', original => async function (...args) {
    const sample = { indexEventsRead: 0, sourceEventsRead: 0, listCalls: 0, indexLists: [] }
    const ids = new Set()
    const start = performance.now()
    try {
      const page = await calls.run({ sample, ids }, () => original.apply(this, args))
      sample.evidenceCount = page.items.length
      return page
    } catch (error) {
      sample.errorCode = error.code ?? 'unknown'
      throw error
    } finally {
      sample.evidenceMs = performance.now() - start
      sample.indexSessionsRead = ids.size
      sample.outsideFirstTen = [...ids].filter(id => id >= sessionId(10)).length
      sample.peakRssKiB = process.resourceUsage().maxRSS
      appendFileSync(join(home, 'metrics.jsonl'), JSON.stringify(sample) + '\n')
    }
  })
}

export async function apply(ctx) {
  const { DSH_HOME: home, LEDGER_TEST_HOME, LEDGER_BENCH_PHASE: phase, LEDGER_BENCH_SESSIONS } = process.env
  assert.ok(home && home === LEDGER_TEST_HOME && basename(home).startsWith('dsh-ledger-'))
  assert.ok(['build', 'restart', 'append', 'localized'].includes(phase))
  const sessions = Number(LEDGER_BENCH_SESSIONS)
  assert.ok([40, 1000].includes(sessions))
  if (phase !== 'restart') await populate(ctx, home, phase, sessions)
  observe(ctx, home)
  await writeFile(join(home, 'ready'), 'ready')
}
