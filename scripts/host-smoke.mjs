import assert from 'node:assert/strict'
import { writeFile, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { seedPatch, withWebProfile } from './web-profile.mjs'

const web = process.argv.includes('--browser') ? await import('./web-smoke.mjs') : undefined

async function boot({ home, dsh, args, env }, restart) {
  const resultPath = join(home, 'probe.json')
  const child = spawn(dsh, args, { env, stdio: ['ignore', 'pipe', 'pipe'] })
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
      if (match && probe) {
        if (web && !restart && !(await readFile(join(home, 'seeded'), 'utf8').catch(() => ''))) {
          await delay(250)
          continue
        }
        assert.equal(probe.storage, 'ready')
        assert.equal(probe.confirmation, true)
        assert.equal(probe.memories, 0)
        const api = new URL('/dsh-session-ledger/api', match[1])
        const anon = await fetch(api, { signal: AbortSignal.timeout(5000) })
        assert.ok([401, 403].includes(anon.status), 'Panel requires authenticated browser access')
        if (web) {
          await web.exercise(match[1], restart)
          return
        }
        const login = await fetch(match[1], { redirect: 'manual', signal: AbortSignal.timeout(5000) })
        const cookie = login.headers.get('set-cookie')?.split(';')[0]
        const response = await fetch(new URL('/', match[1]), {
          headers: cookie ? { cookie } : {}, signal: AbortSignal.timeout(5000),
        })
        assert.equal(response.status, 200)
        await response.arrayBuffer()
        const workspaces = await fetch(api, {
          method: 'POST', headers: { cookie, 'Content-Type': 'application/json', 'X-Session-Ledger': '1' },
          body: JSON.stringify({ action: 'workspaces' }), signal: AbortSignal.timeout(5000),
        })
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
import { writeFile } from 'node:fs/promises'
export const name = 'ledger-smoke-probe'
export const inject = ['sessionLedger', 'sessionLedgerConfirmation']
export async function apply(ctx) {
  const health = await ctx.sessionLedger.health()
  const memories = await ctx.sessionLedger.listMemories({ workspaceId: 'smoke-workspace' })
  await writeFile(${JSON.stringify(resultPath)}, JSON.stringify({
    storage: health.storage.status,
    confirmation: typeof ctx.sessionLedgerConfirmation.request === 'function',
    memories: memories.length,
  }))
}
`)
  const base = `- insert:\n    - id: ledger-smoke-probe\n      name: ${JSON.stringify(pathToFileURL(probePath).href)}\n`
  await profile.patch(base + (web ? seedPatch : ''))
  await boot(profile, false)
  await rm(resultPath)
  if (web) await profile.patch(base + web.indexPatch)
  await boot(profile, true)
  console.log('Host smoke passed: fresh isolated Web profile, no configured secret, ledger services active, HTTP 200, restart successful.')
}, process.env.LEDGER_SMOKE_PACKAGE || undefined)
