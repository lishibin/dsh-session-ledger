import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const packageRoot = fileURLToPath(new URL('..', import.meta.url))
const dsh = process.env.DSH_BIN || 'dsh'

export const seedPatch = '- insert:\n    - id: ledger-web-seed\n      name: ' +
  JSON.stringify(new URL('./web-seed.mjs', import.meta.url).href) + '\n'

// Inspect what the Host resolved, including when the input is a local archive.
export function checkUpgradeSource(spec, installed, target) {
  assert.ok(['0.2.0', '0.2.1'].includes(installed), 'Unexpected upgrade source ' + installed)
  if (spec.startsWith('dsh-session-ledger@')) {
    assert.equal('dsh-session-ledger@' + installed, spec, 'Installed version differs from the requested source')
  }
  assert.notEqual(installed, target, 'Use a distinct target version to verify an upgrade')
}

export async function withWebProfile(run, packagePath = packageRoot) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'dsh-ledger-')))
  const env = { ...process.env, DSH_HOME: home, LEDGER_TEST_HOME: home, DSH_TELEMETRY_MODE: 'DISABLED' }
  delete env.DSH_SESSION_LEDGER_SECRET
  const patchPath = join(home, 'probe.yml')
  function install(args) {
    const result = spawnSync(dsh, args, { env, encoding: 'utf8', timeout: 120_000 })
    if (result.error) throw result.error
    if (result.status !== 0) throw new Error('DSH setup failed. ' + result.stderr)
    return result.stdout
  }
  const add = spec => install(['plugin', '--profile', 'web', 'add', spec])
  const version = () => install(['plugin', '--profile', 'web', 'exec', 'node', '-p',
    "require('dsh-session-ledger/package.json').version"]).trim()
  try {
    install(['--version'])
    install(['web', '--dump-config'])
    add(packagePath)
    const args = ['web', '--patch', patchPath, '--no-open', '--host', '127.0.0.1', '--port', '0']
    await run({ home, env, dsh, args, add, version, patch: body => writeFile(patchPath, body) })
  } finally {
    await rm(home, { recursive: true, force: true })
  }
}
