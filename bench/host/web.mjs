import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { loadavg } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { readSearchResponse } from '../../src/web/search-response.js'
import { workspaceTitle } from './fixture.mjs'

// Use the same local browser authentication path as scripts/host-smoke.mjs.
// Never persist or print the launcher URL, cookie, or opaque Web references.
export async function connect(entry) {
  const login = await fetch(entry, { redirect: 'manual', signal: AbortSignal.timeout(10_000) })
  assert.equal(login.status, 303)
  const cookie = login.headers.get('set-cookie')?.split(';')[0]
  assert.ok(cookie)
  const index = await fetch(new URL('/', entry), { headers: { cookie }, signal: AbortSignal.timeout(10_000) })
  assert.equal(index.status, 200)
  await index.arrayBuffer()
  const call = async (command, showFirst) => {
    const headers = { cookie, 'Content-Type': 'application/json', 'X-Session-Ledger': '1' }
    if (showFirst) headers.Accept = 'application/x-ndjson, application/json'
    const response = await fetch(new URL('/dsh-session-ledger/api', entry), {
      method: 'POST', headers,
      body: JSON.stringify(command), signal: AbortSignal.timeout(180_000),
    })
    const result = showFirst ? await readSearchResponse(response, showFirst) : await response.json()
    if (!response.ok) throw new Error(command.action + ' HTTP ' + response.status + ' ' + result.error)
    return result
  }
  const { items } = await call({ action: 'workspaces' })
  const ids = Array.from({ length: 10 }, (_, i) => items.find(item => item.title === workspaceTitle(i))?.id)
  assert.ok(ids.every(Boolean))
  assert.equal(new Set(ids).size, 10)
  return { call, ids }
}

export async function withHost(profile, phase, sessions, run) {
  const { metrics, samples, hostReadyMs, load1m } = await observeHost(profile, phase, sessions, run)
  assert.equal(metrics.length, samples.length, 'Every search requires one Host observation')
  return metrics.map((metric, i) => ({ ...(i === 0 && { hostReadyMs, load1m }), ...samples[i], ...metric }))
}

// Overlapping browser requests can finish out of order or be canceled
// before reaching the Host. Keep these traces separate from page timings.
export async function observeHost(profile, phase, sessions, run) {
  const { dsh, args, home } = profile
  const ready = join(home, 'ready')
  await rm(ready, { force: true })
  await writeFile(join(home, 'metrics.jsonl'), '')
  const env = { ...profile.env, LEDGER_BENCH_PHASE: phase, LEDGER_BENCH_SESSIONS: String(sessions) }
  const started = performance.now()
  const child = spawn(dsh, args, { env, stdio: ['ignore', 'pipe', 'pipe'] })
  let log = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { log += chunk })
  const closed = new Promise(resolve => child.once('close', resolve))
  child.once('error', error => { log += error.code })
  try {
    while (performance.now() - started < (phase === 'restart' ? 90_000 : 600_000)) {
      if (child.exitCode !== null || child.signalCode || log.includes('ledger-m7-probe (file:')) break
      const entry = log.match(/dsh web: (http:\/\/127\.0\.0\.1:\d+\/\?token=\S+)/)?.[1]
      if (entry && await readFile(ready, 'utf8').catch(() => '')) {
        const hostReadyMs = performance.now() - started
        const load1m = loadavg()[0]
        const samples = await run(entry, started)
        const metrics = (await readFile(join(home, 'metrics.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
        return { metrics, samples, hostReadyMs, load1m }
      }
      await delay(10)
    }
    throw new Error('M7 Host startup failed during ' + phase + '\n' +
      log.replace(/https?:\/\/\S+|token=\S+/g, '[redacted]').slice(-1800))
  } catch (error) {
    const samples = await readFile(join(home, 'metrics.jsonl'), 'utf8')
    const last = samples.trim().split('\n').at(-1)
    if (last) console.error('Last Host sample', last)
    throw error
  } finally {
    child.kill('SIGTERM')
    const force = setTimeout(() => child.kill('SIGKILL'), 5000)
    await closed
    clearTimeout(force)
  }
}
