import assert from 'node:assert/strict'
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve, join } from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

const dsh = process.env.DSH_BIN ?? 'dsh'
const packageRoot = resolve(fileURLToPath(new URL('..', import.meta.url)))
const home = await mkdtemp(join(tmpdir(), 'dsh-ledger-smoke-'))
const env = { ...process.env, DSH_HOME: home, DSH_TELEMETRY_MODE: 'DISABLED' }
delete env.DSH_SESSION_LEDGER_SECRET
const resultPath = join(home, 'probe.json')
const probePath = join(home, 'probe.mjs')
const patchPath = join(home, 'probe.yml')

function run(args) {
  const result = spawnSync(dsh, args, { env, encoding: 'utf8', timeout: 120_000 })
  if (result.error) throw result.error
  assert.equal(result.status, 0, `dsh ${args.join(' ')} failed: ${result.stderr}`)
}

async function boot() {
  const child = spawn(dsh, ['web', '--patch', patchPath, '--no-open', '--port', '0'], { env, stdio: ['ignore', 'pipe', 'pipe'] })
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
        assert.equal(probe.storage, 'ready')
        assert.equal(probe.confirmation, true)
        assert.equal(probe.memories, 0)
        const login = await fetch(match[1], { redirect: 'manual', signal: AbortSignal.timeout(5000) })
        const cookie = login.headers.get('set-cookie')?.split(';')[0]
        const response = await fetch(new URL('/', match[1]), {
          headers: cookie ? { cookie } : {}, signal: AbortSignal.timeout(5000),
        })
        assert.equal(response.status, 200)
        await response.arrayBuffer()
        return
      }
      await delay(250)
    }
    throw new Error('Host or ledger services did not become ready within 60 seconds')
  } catch (error) {
    // Do not print the web authentication URL from the captured startup log.
    throw new Error(`${error.message}\n${output.replace(/token=[^\s]+/g, 'token=[REDACTED]')}`)
  } finally {
    child.kill('SIGTERM')
    const force = setTimeout(() => child.kill('SIGKILL'), 5000)
    await stopped
    clearTimeout(force)
  }
}

try {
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
  await writeFile(patchPath, `- insert:\n    - id: ledger-smoke-probe\n      name: ${JSON.stringify(pathToFileURL(probePath).href)}\n`)
  run(['--version'])
  run(['web', '--dump-config'])
  run(['plugin', '--profile', 'web', 'add', packageRoot])
  await boot()
  await rm(resultPath)
  await boot()
  console.log('Host smoke passed: fresh isolated Web profile, no configured secret, ledger services active, HTTP 200, restart successful.')
} finally {
  await rm(home, { recursive: true, force: true })
}
