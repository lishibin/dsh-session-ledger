import { readFile, writeFile } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { z } from 'zod'
import { LedgerError } from './errors.mjs'
import { forgottenKeys } from './forgetting.mjs'
import { sha256 } from './hash.mjs'

const format = 'session_ledger/forgotten/v1'
const digest = z.string().regex(/^[a-f0-9]{64}$/)
const checkpoint = z.strictObject({
  format: z.literal(format),
  keys: z.array(digest),
  checksum: digest,
})

function checksum(keys) {
  return sha256(JSON.stringify([format, keys]))
}

async function readKeys(path) {
  try {
    const data = checkpoint.parse(JSON.parse(await readFile(path, 'utf8')))
    if (data.checksum === checksum(data.keys)
      && data.keys.every((key, i) => !i || key > data.keys[i - 1])) return data.keys
  } catch {
    // Keep file paths, parser excerpts and source identifiers out of errors.
  }
  throw new LedgerError('invalid_checkpoint', 'Cannot verify the forgotten-source checkpoint')
}

// These paths come exclusively from the Host configuration. A checkpoint
// can veto startup, but cannot add markers or authorize any deletions.
export async function initializeLedger(ledger, { verifyForgottenFrom, exportForgottenTo }) {
  for (const path of [verifyForgottenFrom, exportForgottenTo]) {
    if (path !== undefined && (typeof path !== 'string' || !isAbsolute(path))) {
      throw new LedgerError('invalid_checkpoint', 'Use an absolute path for the forgotten-source checkpoint')
    }
  }
  if (verifyForgottenFrom !== undefined) {
    const expected = await readKeys(verifyForgottenFrom)
    const actual = await forgottenKeys(ledger.store)
    const missing = expected.filter(key => !actual.has(key)).length
    if (missing) {
      throw new LedgerError('incomplete_restore', `The restored ledger lacks ${missing} forgotten-source markers`)
    }
  }
  await ledger.recover()
  if (exportForgottenTo !== undefined) {
    const keys = [...await forgottenKeys(ledger.store)].sort()
    const snapshot = { format, keys, checksum: checksum(keys) }
    try {
      await writeFile(exportForgottenTo, JSON.stringify(snapshot) + '\n', { flag: 'wx', mode: 0o600 })
    } catch {
      throw new LedgerError('checkpoint_write_failed', 'Cannot create checkpoint. Choose a new writable file.')
    }
  }
}
