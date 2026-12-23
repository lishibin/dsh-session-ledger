import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { sha256 } from './hash.mjs'

const markerSchema = z.strictObject({
  schemaVersion: z.literal(1),
  id: z.string().regex(/^[a-f0-9]{64}$/),
  createdAt: z.string(),
})

// Only the pending slot needs this metadata. The permanent block marker
// and the key-only backup checkpoint keep their original v1 format.
const intentSchema = markerSchema.extend({
  schemaVersion: z.literal(2),
  createdAt: z.iso.datetime({ precision: 3 }),
  workspaceKey: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  auditId: z.uuidv4(),
})

export const forgottenRecordSchema = z.discriminatedUnion('schemaVersion', [markerSchema, intentSchema])

function workspaceKey(workspaceId) {
  return 'sha256:' + sha256(JSON.stringify(['session_ledger/forget-workspace/v1', workspaceId]))
}

export function forgetIntent(workspaceId, id, createdAt) {
  return { schemaVersion: 2, id, createdAt, workspaceKey: workspaceKey(workspaceId), auditId: randomUUID() }
}

// Use a closed set of fields, even on recovery. A reviewer role describes
// the explicit confirmation step and does not attest to a person's identity.
export function forgetAudit(intent) {
  return {
    id: 'forget-' + intent.auditId,
    action: 'source.forgotten',
    targetId: intent.id,
    workspaceId: intent.workspaceKey,
    createdAt: intent.createdAt,
    details: { schemaVersion: 1, scope: 'workspace-event', primitive: 'ledger-forget', authorizer: 'local-reviewer' },
  }
}

// Older audit actions store the original workspace ID. Compute the lookup
// key once per scoped listing and never match a digest as a literal path.
export function workspaceFilter(table, workspaceId) {
  if (workspaceId === undefined) return () => true
  if (table !== 'audit') return row => row.workspaceId === workspaceId
  const key = workspaceKey(workspaceId)
  return row => row.workspaceId === (row.action === 'source.forgotten' ? key : workspaceId)
}
