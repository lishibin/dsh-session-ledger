// A sample Host plugin for an isolated Web profile. All input is synthetic.
import { access } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

export const name = 'session-ledger-example'
export const inject = [
  'agents', 'sessionTitle', 'workspaceRegistry', 'sessionLedger', 'sessionLedgerConfirmation',
]

export function apply(ctx) {
  const controller = new AbortController()
  ctx.effect(() => () => controller.abort())
  run(ctx, controller.signal).catch(error => {
    if (!controller.signal.aborted) console.error('[Atlas]', error)
  })
}

async function run(ctx, signal) {
  const home = process.env.LEDGER_DEMO_HOME
  if (!home || home !== process.env.DSH_HOME) throw new Error('Start the isolated demo with node run.mjs')

  // Attach a real session to the Web sidebar without sending a model request.
  const workspaceId = join(home, 'atlas')
  const workspace = await ctx.workspaceRegistry.create(workspaceId, 'Atlas')
  const sessionId = 'atlas-release'
  const { agent } = await ctx.agents.create({
    sessionId,
    meta: { cwd: workspaceId },
    agentOptions: { provider: 'deepseek-official', model: 'deepseek-flash' },
  })
  await workspace.attachSession(sessionId)
  ctx.sessionTitle.rename(agent.session, 'Release checklist')
  agent.session.append('user/message', {
    id: 'atlas-policy',
    role: 'user',
    content: [{ type: 'text', text: 'For Atlas deployments, keep the previous image for 48 hours so we can roll back quickly.' }],
    source: { kind: 'user' },
  }, { surfaceOp: 'append' })

  const ledger = ctx.sessionLedger
  const { items } = await ledger.searchEvidence({ workspaceId, query: 'deployments' })
  const source = items.find(item => item.sessionId === sessionId)
  if (!source) throw new Error('Session Query did not return the example message')
  const candidate = await ledger.createCandidate({
    workspaceId,
    proposedText: 'Keep the previous Atlas image for 48 hours after each deployment.',
    evidence: [source],
  })
  console.log('[Atlas] Open Release checklist in DSH Web, then press Enter in this terminal.')
  while (!signal.aborted) {
    try {
      await access(join(home, 'ask'))
      break
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
      await delay(250, undefined, { signal })
    }
  }
  signal.throwIfAborted()

  const { status } = await ctx.sessionLedgerConfirmation.request({
    agent, candidateId: candidate.id, kind: 'workflow-rule', signal,
  })
  const memories = await ledger.listMemories({ workspaceId })
  console.log(`[Atlas] ${status} · ${memories.length} saved`)
  for (const memory of memories) {
    const [ref] = memory.evidence
    console.log(`[Atlas] ${memory.status} · ${ref.sessionId}:${ref.eventSeq} · ${memory.text}`)
  }
}
