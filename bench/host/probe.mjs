import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import { appendFileSync, realpathSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { basename, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { addition, history, localized, sessionId, workspaceTitle } from './fixture.mjs'

export const name = 'ledger-m7-probe'
export const inject = ['sessionLedger', 'sessionQuery', 'sessions', 'sessionPersistence', 'workspaceRegistry']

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
export function observe(ctx, home, sessions, afterFirstList) {
  const fixtures = new Set(Array.from({ length: sessions }, (_, i) => sessionId(i)))
  const firstTen = new Set(Array.from({ length: 10 }, (_, i) => sessionId(i)))
  const calls = new AsyncLocalStorage()
  function wrap(service, method, wrapper) {
    const original = service[method]
    service[method] = wrapper(original)
    ctx.effect(() => () => { service[method] = original })
  }
  // The UI can attach a live session while the provider is observing its
  // durable snapshot. Compare membership within a single provider call only.
  wrap(ctx.sessions, 'list', original => function (...args) {
    const rows = original.apply(this, args)
    const scope = calls.getStore()
    if (scope?.index) {
      const ids = new Set(rows.map(row => row.id))
      const stats = {
        providerCall: scope.providerCall, sessions: ids.size,
        extra: [...ids].filter(id => !fixtures.has(id)).length,
      }
      if (scope.live) {
        stats.added = [...ids].filter(id => !scope.live.has(id)).length
        stats.removed = scope.live.size + stats.added - ids.size
      }
      // Match IDs only within this provider call. A late live owner can
      // shadow a cold read even if the durable listing did not change.
      if (scope.extraReadIds) {
        stats.extraReadNowLive = [...scope.extraReadIds].filter(id => ids.has(id)).length
      }
      scope.live = ids
      scope.sample.liveLists.push(stats)
    }
    return rows
  })
  // Count overlap with work outside Ledger, including lists already running
  // when the provider starts. No IDs, call stacks or background results.
  let active = 0
  let started = 0
  wrap(ctx.sessionPersistence, 'list', original => async function (...args) {
    const scope = calls.getStore()
    if (!scope) {
      started++
      active++
      try {
        return await original.apply(this, args)
      } finally {
        active--
      }
    }
    scope.sample.listCalls++
    if (!scope.index) return original.apply(this, args)
    const alreadyActive = active
    const before = started
    const start = performance.now()
    let rows
    try {
      rows = await original.apply(this, args)
    } catch (error) {
      // The provider wraps listing failures. Keep only this known condition,
      // without storage paths, arbitrary error strings or session IDs.
      scope.sample.failedLists ??= []
      scope.sample.failedLists.push({
        providerCall: scope.providerCall, ms: performance.now() - start,
        storageMissing: error?.code === 'SESSION_STORAGE_MISSING',
      })
      throw error
    }
    // Multiple list pairs can indicate the Host had to recheck a changing
    // corpus. Compare opaque revisions only within this one provider call.
    const stats = {
      ms: performance.now() - start, providerCall: scope.providerCall, sessions: rows.length,
      overlappingLists: alreadyActive + (started - before),
      extra: rows.filter(row => !fixtures.has(row.header.id)).length,
    }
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
    if (afterFirstList) {
      const activate = afterFirstList
      afterFirstList = undefined
      const begin = performance.now()
      calls.exit(activate)
      scope.sample.activationMs = performance.now() - begin
    }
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
          if (fixtures.has(id)) {
            scope.sample.fixtureReads += result.events.length
          } else {
            scope.extraReadIds ??= new Set()
            scope.extraReadIds.add(id)
            scope.sample.extraReads += result.events.length
            for (const event of result.events) {
              if (event.type === 'user/message' || event.type === 'assistant/message') scope.sample.extraMessagesRead++
            }
          }
        } else {
          scope.sample.sourceEventsRead += result.events.length
        }
        return result
      }
    }
    return handle
  })
  for (const method of ['searchSessions', 'searchEvents']) {
    if (typeof ctx.sessionQuery[method] !== 'function') continue
    wrap(ctx.sessionQuery, method, original => async function (...args) {
      const scope = calls.getStore()
      if (!scope || scope.index) return original.apply(this, args)
      const start = performance.now()
      const providerCall = ++scope.sample.providerCalls
      if (method === 'searchEvents') scope.sample.replacements++
      try {
        return await calls.run({ ...scope, index: true, providerCall }, () => original.apply(this, args))
      } finally {
        scope.sample.providerMs = (scope.sample.providerMs ?? 0) + (performance.now() - start)
      }
    })
  }
  wrap(ctx.sessionLedger, 'searchEvidence', original => async function (...args) {
    const sample = {
      indexEventsRead: 0, sourceEventsRead: 0, listCalls: 0, indexLists: [],
      fixtureReads: 0, extraReads: 0, extraMessagesRead: 0, providerCalls: 0, replacements: 0, liveLists: [],
    }
    // Capture the ordering on the Host. The client may receive multiple
    // lines in a single chunk, even when the Host published them apart.
    const request = args[0]
    if (request?.onFirstSource) {
      args[0] = {
        ...request,
        onFirstSource(...values) {
          sample.firstSourceMs = performance.now() - start
          sample.replacementsBeforeFirst = sample.replacements
          return request.onFirstSource(...values)
        },
      }
    }
    const ids = new Set()
    const start = performance.now()
    try {
      const page = await calls.run({ sample, ids }, () => original.apply(this, args))
      sample.evidenceCount = page.items.length
      return page
    } catch (error) {
      sample.errorCode = error.code ?? 'unknown'
      if (args[0]?.signal?.aborted) sample.cancelled = true
      throw error
    } finally {
      sample.evidenceMs = performance.now() - start
      sample.indexSessionsRead = ids.size
      sample.extraSessionsRead = [...ids].filter(id => !fixtures.has(id)).length
      sample.outsideFirstTen = [...ids].filter(id => !firstTen.has(id)).length
      sample.peakRssKiB = process.resourceUsage().maxRSS
      appendFileSync(join(home, 'metrics.jsonl'), JSON.stringify(sample) + '\n')
    }
  })
}

export function apply(ctx) {
  return startProbe(ctx)
}

export async function startProbe(ctx, prepareRestart) {
  const { DSH_HOME: home, LEDGER_TEST_HOME, LEDGER_BENCH_PHASE: phase, LEDGER_BENCH_SESSIONS } = process.env
  assert.ok(home && home === LEDGER_TEST_HOME && basename(home).startsWith('dsh-ledger-'))
  assert.ok(['build', 'restart', 'append', 'localized'].includes(phase))
  const sessions = Number(LEDGER_BENCH_SESSIONS)
  assert.ok([40, 1000].includes(sessions))
  if (phase !== 'restart') await populate(ctx, home, phase, sessions)
  const afterFirstList = phase === 'restart' ? await prepareRestart?.(ctx) : undefined
  observe(ctx, home, sessions, afterFirstList)
  await writeFile(join(home, 'ready'), 'ready')
}
