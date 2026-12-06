import { createHash } from 'node:crypto'

type Json = null | boolean | number | string | JsonObject | readonly Json[]
type JsonObject = { readonly [key: string]: Json }

export const syncEntities = ['party', 'job', 'enquiry', 'price_item', 'pdf_style', 'clause', 'business_settings', 'quote', 'draft', 'action'] as const
export type SyncEntity = typeof syncEntities[number]

type MutationTarget = { entity: SyncEntity; id: string; expectedVersion: number }
export type SyncMutation = MutationTarget & (
  | { kind: 'create'; data: JsonObject }
  | { kind: 'patch'; fields: JsonObject }
  | { kind: 'delete' }
)

export type SyncScope = { workspaceId: string; deviceId: string; recoveryEpoch: string }
export type SyncCommand = {
  opId: string
  dependsOn?: readonly string[]
  writeLease?: string
  changes: readonly SyncMutation[]
}
export type SyncBatch = SyncScope & { commands: readonly SyncCommand[] }
export type SyncCursor = { workspaceId: string; recoveryEpoch: string; sequence: number }

export type SyncRecord = {
  readonly entity: SyncEntity
  readonly id: string
  readonly version: number
  readonly data: JsonObject | null
}

type StoredRecord = SyncRecord & { readonly fieldVersions: ReadonlyMap<string, number> }

export type SyncEvent = SyncRecord & { readonly sequence: number }
export type SyncGroup = {
  readonly commitId: string
  readonly firstSequence: number
  readonly lastSequence: number
  readonly events: readonly SyncEvent[]
}

type SyncConflict = { entity: SyncEntity; id: string; expectedVersion: number; actualVersion: number; fields?: readonly string[] }

export type SyncReceipt =
  | { opId: string; status: 'applied'; committedThrough: number; commitId?: string }
  | { opId: string; status: 'conflict'; conflict: SyncConflict }
  | { opId: string; status: 'invalid' | 'dependency_failed' | 'idempotency_mismatch' | 'reconciliation_required' }

type TerminalReceipt = Extract<SyncReceipt, { status: 'applied' | 'conflict' }> | { opId: string; status: 'invalid' }
type StoredReceipt = { fingerprint: string; receipt: TerminalReceipt }

export type SyncState = {
  readonly workspaceId: string
  readonly recoveryEpoch: string
  readonly sequence: number
  readonly records: ReadonlyMap<string, StoredRecord>
  readonly receipts: ReadonlyMap<string, StoredReceipt>
  readonly groups: readonly SyncGroup[]
}

export const syncLimits = {
  batchCommands: 50,
  commandChanges: 25,
  requestBytes: 256 * 1024,
  groupBytes: 512 * 1024,
  pageBytes: 1024 * 1024,
  pageGroups: 50,
} as const

type SyncOptions = {
  // The adapter gets scope from authorized session and device registration.
  // Inject the signed-lease verifier when running outside synthetic fixtures.
  validateLease?: (lease: string | undefined, scope: SyncScope) => boolean
  validateRecord?: (record: SyncRecord) => boolean
}
type RequestFailure =
  | { ok: false; status: 400 | 403; error: 'invalid_request' | 'wrong_workspace' }
  | { ok: false; status: 410; error: 'stale_epoch'; recoveryEpoch: string }

const idPattern = /^[A-Za-z0-9_-]{1,128}$/
const forbiddenKeys = new Set(['__proto__', 'prototype', 'constructor'])
const managedFields = new Set([
  'id', 'entity', 'version', 'workspaceId', 'recoveryEpoch', 'currentRevisionId', 'commercialHead',
  'commercialHeads', 'activeLinkId', 'accessVersion',
])
const encoder = new TextEncoder()

function validId(value: unknown): value is string {
  return typeof value === 'string' && idPattern.test(value)
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
}

function exactKeys(value: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []) {
  return required.every(key => Object.hasOwn(value, key))
    && Object.keys(value).every(key => required.includes(key) || optional.includes(key))
}

// Canonical JSON for the reference's restricted JSON inputs. Key order uses UTF-16
// lexical ordering, and non-JSON values and unsupported depths fail closed.
function canonical(value: unknown, depth = 0): string {
  if (depth > 32) throw new RangeError('excessive JSON depth')
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value)
  if (Array.isArray(value)) {
    if (Object.keys(value).length !== value.length) throw new TypeError('unsupported array')
    return `[${Array.from(value, item => canonical(item, depth + 1)).join(',')}]`
  }
  if (object(value)) {
    const keys = Object.keys(value).sort()
    if (keys.some(key => forbiddenKeys.has(key))) throw new TypeError('unsupported object key')
    return `{${keys.map(key => `${JSON.stringify(key)}:${canonical(value[key], depth + 1)}`).join(',')}}`
  }
  throw new TypeError('unsupported JSON value')
}

function byteLength(json: string): number {
  return encoder.encode(json).byteLength
}

function allowedFields(value: unknown) {
  return object(value) && Object.keys(value).every(key => !managedFields.has(key))
}

function validMutation(value: unknown): value is SyncMutation {
  if (!object(value) || !validId(value.id) || !syncEntities.some(entity => entity === value.entity)
    || typeof value.expectedVersion !== 'number' || !Number.isSafeInteger(value.expectedVersion)) return false
  const required = ['kind', 'entity', 'id', 'expectedVersion']
  if (value.kind === 'create') {
    return value.expectedVersion === 0 && exactKeys(value, [...required, 'data']) && allowedFields(value.data)
  }
  if (value.expectedVersion < 1) return false
  if (value.kind === 'delete') return exactKeys(value, required)
  return value.kind === 'patch' && exactKeys(value, [...required, 'fields'])
    && allowedFields(value.fields) && Object.keys(value.fields as object).length > 0
}

function validCommand(value: Record<string, unknown>): value is Record<string, unknown> & SyncCommand {
  return exactKeys(value, ['opId', 'changes'], ['dependsOn', 'writeLease'])
    && validId(value.opId)
    && (value.writeLease === undefined || (typeof value.writeLease === 'string' && value.writeLease.length <= 8_192))
    && (value.dependsOn === undefined || (Array.isArray(value.dependsOn) && value.dependsOn.length <= syncLimits.batchCommands
      && value.dependsOn.every(id => validId(id) && id !== value.opId) && new Set(value.dependsOn).size === value.dependsOn.length))
    && Array.isArray(value.changes) && value.changes.length > 0 && value.changes.length <= syncLimits.commandChanges
    && value.changes.every(validMutation)
}

export function createSyncState(workspaceId: string, recoveryEpoch: string): SyncState {
  if (!validId(workspaceId) || !validId(recoveryEpoch)) throw new TypeError('invalid sync scope')
  return { workspaceId, recoveryEpoch, sequence: 0, records: new Map(), receipts: new Map(), groups: [] }
}

function scopeFailure(state: SyncState, workspaceId: string, recoveryEpoch: string): RequestFailure | undefined {
  if (workspaceId !== state.workspaceId) return { ok: false, status: 403, error: 'wrong_workspace' }
  if (recoveryEpoch !== state.recoveryEpoch) {
    return { ok: false, status: 410, error: 'stale_epoch', recoveryEpoch: state.recoveryEpoch }
  }
}

function publicRecord({ entity, id, version, data }: StoredRecord): SyncRecord {
  return { entity, id, version, data }
}

function recordKey(mutation: MutationTarget) {
  return `${mutation.entity}:${mutation.id}`
}

function conflict(mutation: MutationTarget, current: StoredRecord | undefined, fields?: string[]): SyncConflict {
  return {
    entity: mutation.entity, id: mutation.id, expectedVersion: mutation.expectedVersion,
    actualVersion: current?.version ?? 0, ...(fields ? { fields } : {}),
  }
}

type MutationResult = { record: StoredRecord } | { conflict: SyncConflict } | { unchanged: true } | { invalid: true }

function applyMutation(current: StoredRecord | undefined, change: SyncMutation): MutationResult {
  const { entity, id, expectedVersion } = change
  if (change.kind === 'create') {
    if (current) return { conflict: conflict(change, current) }
    return { record: { entity, id, version: 1, data: change.data, fieldVersions: new Map(Object.keys(change.data).map(key => [key, 1])) } }
  }

  if (!current?.data || expectedVersion > current.version || (change.kind === 'delete' && expectedVersion !== current.version)) {
    return { conflict: conflict(change, current) }
  }
  const version = current.version + 1
  if (!Number.isSafeInteger(version)) return { invalid: true }
  if (change.kind === 'delete') return { record: { entity, id, version, data: null, fieldVersions: new Map() } }

  const touched = Object.keys(change.fields).filter(key => !Object.hasOwn(current.data!, key)
    || canonical(current.data![key]) !== canonical(change.fields[key]))
  const overlapping = touched.filter(key => (current.fieldVersions.get(key) ?? 0) > expectedVersion)
  if (overlapping.length) return { conflict: conflict(change, current, overlapping) }
  if (!touched.length) return { unchanged: true }

  const data = { ...current.data, ...change.fields }
  const fieldVersions = new Map(current.fieldVersions)
  for (const key of touched) fieldVersions.set(key, version)
  return { record: { entity, id, version, data, fieldVersions } }
}

function invalidRequest(): RequestFailure {
  return { ok: false, status: 400, error: 'invalid_request' }
}

export function applySyncBatch(state: SyncState, batch: SyncBatch, options: SyncOptions = {}):
  | { ok: true; state: SyncState; receipts: SyncReceipt[] } | RequestFailure {
  if (!object(batch) || !validId(batch.workspaceId) || !validId(batch.recoveryEpoch)) return invalidRequest()
  const wrongScope = scopeFailure(state, batch.workspaceId, batch.recoveryEpoch)
  if (wrongScope) return wrongScope
  if (!exactKeys(batch, ['workspaceId', 'deviceId', 'recoveryEpoch', 'commands']) || !validId(batch.deviceId)
    || !Array.isArray(batch.commands) || batch.commands.length === 0 || batch.commands.length > syncLimits.batchCommands
    || !batch.commands.every(command => object(command) && validId(command.opId))) return invalidRequest()
  let scopedBatch: SyncBatch
  try {
    const normalized = canonical(batch)
    if (byteLength(normalized) > syncLimits.requestBytes) return invalidRequest()
    // Copy from canonical JSON so the caller cannot alias a newly stored value.
    scopedBatch = JSON.parse(normalized) as SyncBatch
  } catch {
    return invalidRequest()
  }

  const scope = { workspaceId: batch.workspaceId, deviceId: batch.deviceId, recoveryEpoch: batch.recoveryEpoch }
  const receipts: SyncReceipt[] = []
  const storedReceipts = new Map(state.receipts)
  const records = new Map(state.records)
  const newGroups: SyncGroup[] = []
  let sequence = state.sequence
  const receiptKey = (opId: string) => `${scope.deviceId}:${opId}`
  for (const command of scopedBatch.commands) {
    const key = receiptKey(command.opId)
    const fingerprint = createHash('sha256').update(canonical(command)).digest('hex')
    const previous = storedReceipts.get(key)
    if (previous) {
      receipts.push(previous.fingerprint === fingerprint ? previous.receipt : { opId: command.opId, status: 'idempotency_mismatch' })
      continue
    }
    const terminal = (receipt: TerminalReceipt) => {
      storedReceipts.set(key, { fingerprint, receipt })
      receipts.push(receipt)
    }
    if (!object(command) || !validCommand(command)) {
      terminal({ opId: command.opId, status: 'invalid' })
      continue
    }
    if (options.validateLease && !options.validateLease(command.writeLease, scope)) {
      receipts.push({ opId: command.opId, status: 'reconciliation_required' })
      continue
    }
    if (command.dependsOn?.some(opId => storedReceipts.get(receiptKey(opId))?.receipt.status !== 'applied')) {
      receipts.push({ opId: command.opId, status: 'dependency_failed' })
      continue
    }

    // Work on a private journal. Nothing in this op enters records or feed
    // unless all mutations and the resulting group's limits pass.
    const writes = new Map<string, StoredRecord>()
    let failure: TerminalReceipt | undefined
    const targeted = new Set<string>()
    for (const change of command.changes) {
      const target = recordKey(change)
      if (targeted.has(target)) {
        failure = { opId: command.opId, status: 'invalid' }
        break
      }
      targeted.add(target)
      const result = applyMutation(records.get(target), change)
      if ('conflict' in result) {
        failure = { opId: command.opId, status: 'conflict', conflict: result.conflict }
        break
      }
      if ('invalid' in result || ('record' in result && options.validateRecord && !options.validateRecord(publicRecord(result.record)))) {
        failure = { opId: command.opId, status: 'invalid' }
        break
      }
      if ('record' in result) writes.set(target, result.record)
    }
    if (failure) {
      terminal(failure)
      continue
    }
    if (!writes.size) {
      terminal({ opId: command.opId, status: 'applied', committedThrough: sequence })
      continue
    }

    const events = Array.from(writes.values(), (record, index) => ({ ...publicRecord(record), sequence: sequence + index + 1 }))
    const group = { commitId: key, firstSequence: sequence + 1, lastSequence: sequence + events.length, events }
    if (!Number.isSafeInteger(group.lastSequence) || byteLength(canonical(group)) > syncLimits.groupBytes) {
      terminal({ opId: command.opId, status: 'invalid' })
      continue
    }
    for (const [target, record] of writes) records.set(target, record)
    newGroups.push(group)
    sequence = group.lastSequence
    terminal({ opId: command.opId, status: 'applied', commitId: group.commitId, committedThrough: sequence })
  }

  return { ok: true, state: { ...state, records, receipts: storedReceipts, groups: [...state.groups, ...newGroups], sequence }, receipts }
}

function cursorFor(state: SyncState, sequence: number): SyncCursor {
  return { workspaceId: state.workspaceId, recoveryEpoch: state.recoveryEpoch, sequence }
}

export function syncBootstrap(state: SyncState) {
  return { records: Array.from(state.records.values(), publicRecord), cursor: cursorFor(state, state.sequence) }
}

export function pullSyncChanges(state: SyncState, cursor: SyncCursor, limit: number = syncLimits.pageGroups):
  | { ok: true; groups: SyncGroup[]; cursor: SyncCursor; hasMore: boolean }
  | RequestFailure
  | { ok: false; status: 409; error: 'cursor_not_at_commit_boundary' } {
  if (!object(cursor) || !exactKeys(cursor, ['workspaceId', 'recoveryEpoch', 'sequence'])
    || !validId(cursor.workspaceId) || !validId(cursor.recoveryEpoch) || !Number.isSafeInteger(cursor.sequence) || cursor.sequence < 0
    || !Number.isSafeInteger(limit) || limit < 1 || limit > syncLimits.pageGroups) return invalidRequest()
  const wrongScope = scopeFailure(state, cursor.workspaceId, cursor.recoveryEpoch)
  if (wrongScope) return wrongScope
  const start = cursor.sequence === 0 ? 0 : state.groups.findIndex(group => group.lastSequence === cursor.sequence) + 1
  if (start === 0 && cursor.sequence !== 0) return { ok: false, status: 409, error: 'cursor_not_at_commit_boundary' }

  const groups: SyncGroup[] = []
  let bytes = 0
  for (const group of state.groups.slice(start, start + limit)) {
    bytes += byteLength(canonical(group))
    if (bytes > syncLimits.pageBytes) break
    groups.push(group)
  }
  return {
    ok: true, groups, cursor: cursorFor(state, groups.at(-1)?.lastSequence ?? cursor.sequence),
    hasMore: start + groups.length < state.groups.length,
  }
}
