// Run from a terminal on macOS or Linux. Only the temporary profile is modified.
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'

const home = realpathSync(mkdtempSync(join(tmpdir(), 'ledger-demo-')))
const env = { ...process.env, DSH_HOME: home, LEDGER_DEMO_HOME: home, DSH_TELEMETRY_MODE: 'DISABLED' }

try {
  const install = spawnSync('dsh', ['plugin', '--profile', 'web', 'add', 'dsh-session-ledger@0.1.0'], {
    env, stdio: 'inherit',
  })
  if (install.error) throw install.error
  if (install.status !== 0) throw new Error('Unable to install dsh-session-ledger in the demo profile')

  mkdirSync(join(home, 'atlas'))
  const patch = join(home, 'demo.yml')
  writeFileSync(patch, `- id: session-query-sqlite
  config:
    path: ':memory:'
    openAt: first-search
- insert:
    - id: session-ledger-example
      name: ${JSON.stringify(new URL('./atlas.mjs', import.meta.url).href)}
`)
  const host = spawn('dsh', ['web', '--patch', patch, '--no-open', '--port', '0'], {
    env, stdio: ['ignore', 'inherit', 'inherit'],
  })
  const stop = () => host.kill('SIGTERM')
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  process.stdin.once('data', () => {
    writeFileSync(join(home, 'ask'), '')
    process.stdin.pause()
  })
  const [code] = await once(host, 'exit')
  process.exitCode = code ?? 0
} finally {
  process.stdin.destroy()
  rmSync(home, { recursive: true, force: true })
}
