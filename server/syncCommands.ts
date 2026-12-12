import { syncLimits } from './sync.ts'
import { uuid, type VerifiedSession } from './workspace.ts'

export type SyncPartyData = {
  name: string
  email?: string | null
  phone?: string | null
  billingAddress?: string | null
  taxCode?: string | null
  locale?: 'it-IT'
}

export type SyncPartyCommand = {
  opId: string
  schemaVersion: 1
  dependsOn?: readonly string[]
  writeLease: string
} & (
  | { kind: 'record.create'; record: { entity: 'party'; id: string; version: 0; data: SyncPartyData } }
  | { kind: 'record.patch'; entity: 'party'; id: string; baseVersion: number; edits: readonly { path: string; value: string | null }[] }
)

export type SyncDeviceScope = { deviceId: string; recoveryEpoch: string }
export type SyncPartyBatch = SyncDeviceScope & { commands: readonly SyncPartyCommand[] }
export type SyncWireReceipt = {
  opId: string
  status: 'applied' | 'conflict' | 'rejected' | 'dependency_pending' | 'reconciliation_required'
  committedThrough?: string
  conflicts?: { path: string; serverVersion: number; entity: 'party'; id: string }[]
  code?: string
}
export type SyncWriteResult = { kind: 'applied'; receipts: readonly SyncWireReceipt[] } | { kind: 'not_authorized' } | { kind: 'stale_epoch' }
export type ApplySyncCommands = (session: VerifiedSession, batch: SyncPartyBatch) => Promise<SyncWriteResult>

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && Object.getPrototypeOf(value) === Object.prototype
}

function exact(value: Record<string, unknown>, required: string[], optional: string[] = []) {
  return required.every(key => Object.hasOwn(value, key))
    && Object.keys(value).every(key => required.includes(key) || optional.includes(key))
}

function canonicalId(value: unknown): value is string {
  return typeof value === 'string' && uuid.test(value) && value === value.toLowerCase()
}

function text(value: unknown, min: number, max: number): value is string {
  if (typeof value !== 'string' || value.length > max * 2 || /[\0\p{Surrogate}]/u.test(value)) return false
  const length = Array.from(value).length
  return length >= min && length <= max
}

function validField(field: string, value: unknown): value is string | null {
  switch (field) {
    case 'name': return text(value, 1, 200) && value.trim().length > 0
    case 'email': return value === null || (text(value, 1, 254) && /^[^\s@]+@[^\s@]+$/u.test(value))
    case 'phone': return value === null || text(value, 1, 40)
    case 'billingAddress': return value === null || text(value, 0, 400)
    case 'taxCode': return value === null || text(value, 0, 40)
    case 'locale': return value === 'it-IT'
    default: return false
  }
}

export function isSyncPartyData(value: unknown): value is SyncPartyData {
  return isObject(value) && Object.hasOwn(value, 'name')
    && Object.entries(value).every(([key, data]) => validField(key, data))
}

export function parseSyncDeviceScope(value: unknown): SyncDeviceScope | null {
  if (!isObject(value) || !exact(value, ['deviceId', 'recoveryEpoch'])
    || !canonicalId(value.deviceId) || !canonicalId(value.recoveryEpoch)) return null
  return { deviceId: value.deviceId, recoveryEpoch: value.recoveryEpoch }
}

function isPartyCommand(value: unknown): value is SyncPartyCommand {
  if (!isObject(value) || value.schemaVersion !== 1 || !canonicalId(value.opId)
    || !text(value.writeLease, 16, 2048)) return false
  const opId = value.opId
  if (Object.hasOwn(value, 'dependsOn')) {
    if (!Array.isArray(value.dependsOn) || value.dependsOn.length > 16
      || !value.dependsOn.every(id => canonicalId(id) && id !== opId)
      || new Set(value.dependsOn).size !== value.dependsOn.length) return false
  }
  const base = ['opId', 'kind', 'schemaVersion', 'writeLease']
  if (value.kind === 'record.create') {
    const record = value.record
    return exact(value, [...base, 'record'], ['dependsOn']) && isObject(record)
      && exact(record, ['id', 'entity', 'version', 'data']) && record.entity === 'party'
      && canonicalId(record.id) && record.version === 0 && isSyncPartyData(record.data)
  }
  if (value.kind !== 'record.patch' || !exact(value, [...base, 'entity', 'id', 'baseVersion', 'edits'], ['dependsOn'])
    || value.entity !== 'party' || !canonicalId(value.id)
    || typeof value.baseVersion !== 'number' || !Number.isSafeInteger(value.baseVersion) || value.baseVersion < 0
    || !Array.isArray(value.edits) || value.edits.length < 1 || value.edits.length > 100) return false
  const paths = new Set<string>()
  for (const edit of value.edits as unknown[]) {
    if (!isObject(edit) || !exact(edit, ['path', 'value']) || typeof edit.path !== 'string'
      || !edit.path.startsWith('/') || paths.has(edit.path) || !validField(edit.path.slice(1), edit.value)) return false
    paths.add(edit.path)
  }
  return true
}

export function parseSyncPartyBatch(value: unknown): SyncPartyBatch | 'too_large' | null {
  if (!isObject(value) || !exact(value, ['deviceId', 'recoveryEpoch', 'commands', 'origin'])
    || !canonicalId(value.deviceId) || !canonicalId(value.recoveryEpoch) || !isObject(value.origin)
    || !exact(value.origin, ['kind']) || value.origin.kind !== 'workspace' || !Array.isArray(value.commands)) return null
  if (value.commands.length > syncLimits.batchCommands) return 'too_large'
  if (!value.commands.length || !value.commands.every(isPartyCommand)) return null
  return { deviceId: value.deviceId, recoveryEpoch: value.recoveryEpoch, commands: value.commands }
}
