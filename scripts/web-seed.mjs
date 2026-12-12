// This probe is loaded only by the first isolated --browser smoke boot.
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export const name = 'session-ledger-web-fixture'
export const inject = ['workspaceRegistry', 'agents', 'sessionTitle', 'sessionLedger']

export async function apply(ctx) {
  const home = process.env.LEDGER_TEST_HOME
  if (!home || home !== process.env.DSH_HOME) throw new Error('An isolated smoke profile is required')
  for (const [title, text] of [
    ['Atlas', 'For Atlas deployments, keep the previous image for 48 hours.'],
    ['Boreal', 'Boreal deployments use a separate policy.'],
  ]) {
    const cwd = join(home, title)
    await mkdir(cwd)
    const workspace = await ctx.workspaceRegistry.create(cwd, title)
    const sessionId = title.toLowerCase() + '-release'
    const { agent } = await ctx.agents.create({
      sessionId, meta: { cwd }, agentOptions: { provider: 'deepseek-official', model: 'deepseek-flash' },
    })
    await workspace.attachSession(sessionId)
    ctx.sessionTitle.rename(agent.session, title + ' release checklist')
    agent.session.append('user/message', {
      id: sessionId + '-policy', role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' },
    }, { surfaceOp: 'append' })
  }
  await writeFile(join(home, 'seeded'), 'ready')
}
