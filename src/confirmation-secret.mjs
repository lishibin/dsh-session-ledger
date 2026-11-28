import { randomBytes } from 'node:crypto'
import { LedgerError } from './errors.mjs'

// Never use a shared default key. Unconfigured Hosts invalidate outstanding
// confirmations on restart; durable memories are independent of this key.
export function resolveConfirmationSecret(value) {
  if (value === undefined || value === '') return randomBytes(32).toString('hex')
  if (typeof value !== 'string' || !value.trim()) {
    throw new LedgerError('invalid_input', 'confirmationSecret must be a non-empty string')
  }
  return value
}
