import Schema from '@deepseek-ai/schemastery'
import { resolveConfirmationSecret } from './confirmation-secret.mjs'
import { initializeLedger } from './forget-checkpoint.mjs'
import * as queryTools from '@deepseek-ai/dsh-session-query'
import { createSessionLedger } from './session-ledger.mjs'
import { createSessionLedgerConfirmationService } from './confirmation.mjs'
import { sessionLedgerDomainSpec } from './domain-spec.mjs'
import { createStorageDomainAdapter } from './storage-domain-adapter.mjs'
import { createHarnessSessionQueryAdapter } from './session-query-adapter.mjs'
import { registerWeb } from './web-routes.mjs'

export const name = 'dsh-session-ledger'
export const inject = ['sessionQuery', 'storageDomain', 'userQuestions']

export const Config = Schema.object({
  confirmationSecret: Schema.string(),
  candidateTtlMs: Schema.number().default(24 * 60 * 60 * 1_000),
  verifyForgottenFrom: Schema.string(),
  exportForgottenTo: Schema.string(),
})

/**
 * Mount the durable domain and expose ctx.sessionLedger.
 *
 * This module is loaded by a Harness profile. The official peer packages are
 * intentionally resolved by the host profile rather than bundled here.
 */
export async function apply(ctx, config) {
  const domain = await ctx.storageDomain.open(sessionLedgerDomainSpec)
  const store = createStorageDomainAdapter(domain)
  const sessionQuery = createHarnessSessionQueryAdapter(ctx.sessionQuery, {
    extractText: queryTools.extractSessionEventText,
    queryTools,
    getProjections: (data, keys) => ctx.get('sessionProjections')?.getProjections?.(data, keys),
  })
  const ledger = createSessionLedger({
    store,
    sessionQuery,
    confirmationSecret: resolveConfirmationSecret(config.confirmationSecret),
    candidateTtlMs: config.candidateTtlMs,
  })
  try {
    await initializeLedger(ledger, config)
  } catch (error) {
    await domain.close()
    throw error
  }
  const confirmation = createSessionLedgerConfirmationService({ ledger, userQuestions: ctx.userQuestions })
  ctx.provide('sessionLedger', ledger)
  ctx.provide('sessionLedgerConfirmation', confirmation)
  ctx.inject(['webServer', 'connection', 'workspaceRegistry', 'sessionQuery'], web => registerWeb(web, ledger))
  ctx.effect(() => async () => {
    await domain.close()
  })
}
