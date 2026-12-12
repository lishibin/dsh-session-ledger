import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { seedPatch, withWebProfile } from './web-profile.mjs'

console.log('Starting an isolated demo. Its sessions and memories are removed when the demo stops.')
await withWebProfile(async ({ dsh, args, env, patch }) => {
  await patch(seedPatch)
  console.log('Open the private link below. Choose Session Ledger → Atlas and search for “deployments”.')
  const host = spawn(dsh, args, { env, stdio: 'inherit' })
  const stop = () => host.kill('SIGTERM')
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  try {
    const [code, signal] = await once(host, 'close')
    if (code && !signal) process.exitCode = code
  } finally {
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
  }
})
