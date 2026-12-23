import assert from 'node:assert/strict'
import { sessionId } from './fixture.mjs'
import { inject as services, startProbe } from './probe.mjs'

export const name = 'ledger-m7-activation'
export const inject = [...services, 'sessionData']

// Only the paired diagnostic restores a synthetic session. Both arms prepare
// the same owner before readiness. The sole difference is when it goes live.
export async function prepareActivation(ctx, when) {
  assert.ok(['early', 'late'].includes(when))
  const id = sessionId(0)
  const data = await ctx.sessionData.open(id, { mode: 'write' })
  let detach
  ctx.effect(() => async () => {
    try {
      detach?.()
    } finally {
      await data.close()
    }
  })
  const session = ctx.sessions.prepare(data, { mode: 'restore' })
  assert.equal(session.id, id)
  const activate = () => {
    detach = ctx.sessions.enter(session)
    ctx.sessions.announce(session)
  }
  if (when === 'early') activate()
  else return activate
}

export function apply(ctx) {
  return startProbe(ctx, () => prepareActivation(ctx, process.env.LEDGER_BENCH_ACTIVATION))
}
