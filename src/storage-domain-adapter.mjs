import { LedgerError } from './errors.mjs'
import { workspaceFilter } from './forget-audit.mjs'

const tableNames = new Set(['candidates', 'memories', 'audit', 'forgotten'])

function clone(value) {
  return value === undefined ? undefined : structuredClone(value)
}

function getTable(domain, name) {
  if (!tableNames.has(name)) throw new LedgerError('invalid_storage_table', `unknown ledger table: ${name}`)
  return domain.table(name)
}

// Deletion follows row IDs. A damaged backup must not redirect a delete to
// an unrelated row (possibly even one in a different workspace).
function* storedRows(domain, table, workspaceId) {
  const matches = workspaceFilter(table, workspaceId)
  for (const [key, row] of getTable(domain, table).entries()) {
    if (!matches(row)) continue
    if ((table === 'candidates' || table === 'memories') && key !== row.id) {
      throw new LedgerError('invalid_store', 'Stored record key does not match its ID')
    }
    yield row
  }
}

/** Adapt an opened ctx.storageDomain Domain to the core LedgerStore contract. */
export function createStorageDomainAdapter(domain) {
  if (!domain || typeof domain.table !== 'function') {
    throw new LedgerError('invalid_storage_domain', 'an opened storage domain is required')
  }
  return {
    async get(table, key) {
      return clone(getTable(domain, table).get(String(key)))
    },
    async put(table, key, value) {
      await getTable(domain, table).put(String(key), clone(value))
      return clone(value)
    },
    async delete(table, key) {
      return getTable(domain, table).delete(String(key))
    },
    async list(table, workspaceId) {
      return Array.from(storedRows(domain, table, workspaceId), clone)
    },
    async forgottenEntries() {
      return Array.from(getTable(domain, 'forgotten').entries(), ([key, row]) => [key, clone(row)])
    },
    // A source page needs the links but never draft wording, confirmation
    // metadata or memory text. Evidence fields are scalar in schema v1.
    async listSourceSnapshots(table, workspaceId) {
      const rows = []
      for (const row of storedRows(domain, table, workspaceId)) {
        const { id, createdAt, status, sourceCandidateId, evidence } = row
        rows.push({ id, workspaceId: row.workspaceId, createdAt, status, sourceCandidateId,
          evidence: evidence.map(source => ({ ...source })) })
      }
      return rows
    },
    // Domain entries are immutable references. In schema v1 only the
    // evidence array and its flat source records need separate copies.
    async listMemorySnapshots(workspaceId) {
      const snapshots = []
      for (const [, record] of getTable(domain, 'memories').entries()) {
        if (record.workspaceId !== workspaceId) continue
        snapshots.push(record.schemaVersion === 1
          ? { ...record, evidence: record.evidence.map(source => ({ ...source })) }
          : clone(record))
      }
      return snapshots
    },
    async appendAudit(entry) {
      await getTable(domain, 'audit').put(String(entry.id), clone(entry))
    },
    async health() {
      return { status: 'ready', backend: 'ctx.storageDomain', domain: domain.name }
    },
  }
}
