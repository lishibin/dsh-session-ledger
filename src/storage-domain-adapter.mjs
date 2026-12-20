import { LedgerError } from './errors.mjs'

const tableNames = new Set(['candidates', 'memories', 'audit', 'forgotten'])

function clone(value) {
  return value === undefined ? undefined : structuredClone(value)
}

function getTable(domain, name) {
  if (!tableNames.has(name)) throw new LedgerError('invalid_storage_table', `unknown ledger table: ${name}`)
  return domain.table(name)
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
      const rows = []
      for (const [, value] of getTable(domain, table).entries()) {
        if (workspaceId === undefined || value.workspaceId === workspaceId) rows.push(clone(value))
      }
      return rows
    },
    // A source page needs the links but never draft wording, confirmation
    // metadata or memory text. Evidence fields are scalar in schema v1.
    async listSourceSnapshots(table, workspaceId) {
      const rows = []
      for (const [, row] of getTable(domain, table).entries()) {
        if (row.workspaceId !== workspaceId) continue
        const { id, createdAt, status, sourceCandidateId, evidence } = row
        rows.push({ id, workspaceId, createdAt, status, sourceCandidateId, evidence: evidence.map(source => ({ ...source })) })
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
