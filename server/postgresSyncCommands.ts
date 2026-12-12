import { createHash } from 'node:crypto'
import canonicalize from 'canonicalize'
import type { RunTransaction, SqlTransaction } from './postgresWorkspace.ts'
import { isSyncPartyData, type ApplySyncCommands, type SyncPartyCommand, type SyncPartyData, type SyncWireReceipt } from './syncCommands.ts'
import type { createSyncWriteLeaseCodec, SyncWriteLeaseScope } from './syncWriteLease.ts'
import { uuid, WorkspaceError } from './workspace.ts'

const receiptFamily = 'sync_party_command'
const partyFields = ['name', 'email', 'phone', 'billingAddress', 'taxCode', 'locale'] as const
const partyFieldByPath = new Map<string, typeof partyFields[number]>(partyFields.map(field => [`/${field}`, field]))
const maxSequence = 9_223_372_036_854_775_806n

type RecordRow = { version: string; data: unknown; deleted: boolean }
type PartyMutation = { id: string; version: number; data: SyncPartyData; paths: readonly string[] }
type StoredReceipt = SyncWireReceipt & { scopeTag: string }

function digest(value: unknown) {
  const serialized = canonicalize(value)
  if (serialized === undefined) throw new Error('Dati del comando non serializzabili.')
  return createHash('sha256').update(serialized).digest('hex')
}

function reject(opId: string, code: 'INVALID_COMMAND' | 'OP_ID_REUSED' | 'RECORD_GONE'): SyncWireReceipt {
  return { opId, status: 'rejected', code }
}

function conflict(opId: string, id: string, paths: readonly string[], serverVersion: number): SyncWireReceipt {
  return { opId, status: 'conflict', code: 'VERSION_CONFLICT',
    conflicts: paths.map(path => ({ path, serverVersion, entity: 'party', id })) }
}

async function prepareMutation(tx: SqlTransaction, workspaceId: string, command: SyncPartyCommand):
Promise<{ mutation: PartyMutation } | { receipt: SyncWireReceipt } | null> {
  const id = command.kind === 'record.create' ? command.record.id : command.id
  const { rows: [current] } = await tx.query<RecordRow>(`
    select version::text as version, data, deleted_at is not null as deleted
    from myllo_v1.domain_record
    where workspace_id = $1 and entity = 'party' and id = $2
  `, [workspaceId, id])

  if (current?.deleted) return { receipt: reject(command.opId, 'RECORD_GONE') }
  if (command.kind === 'record.create') {
    if (current) return { receipt: conflict(command.opId, id, ['/id'], Number(current.version)) }
    if (!isSyncPartyData(command.record.data)) return { receipt: reject(command.opId, 'INVALID_COMMAND') }
    return { mutation: { id, version: 1, data: command.record.data, paths: [...partyFieldByPath.keys()] } }
  }

  if (!current) return { receipt: reject(command.opId, 'RECORD_GONE') }
  if (!isSyncPartyData(current.data)) throw new Error('Record cliente non coerente.')
  const version = Number(current.version)
  const paths = command.edits.map(edit => edit.path)
  if (command.baseVersion > version) return { receipt: conflict(command.opId, id, paths, version) }

  const next: Record<string, unknown> = { ...current.data }
  const changed: string[] = []
  for (const edit of command.edits) {
    const field = partyFieldByPath.get(edit.path)
    if (!field) return { receipt: reject(command.opId, 'INVALID_COMMAND') }
    if (next[field] !== edit.value) {
      next[field] = edit.value
      changed.push(edit.path)
    }
  }
  if (changed.length === 0) return null

  if (command.baseVersion < version) {
    const { rows } = await tx.query<{ path: string; version: string }>(`
      select field_path as path, changed_in_version::text as version
      from myllo_v1.record_field_version
      where workspace_id = $1 and entity = 'party' and record_id = $2 and field_path = any($3::text[])
    `, [workspaceId, id, changed])
    const versions = new Map(rows.map(row => [row.path, Number(row.version)]))
    const conflicts = changed.filter(path => (versions.get(path) ?? version) > command.baseVersion)
    if (conflicts.length > 0) return { receipt: conflict(command.opId, id, conflicts, version) }
  }
  if (!isSyncPartyData(next) || version >= Number.MAX_SAFE_INTEGER) {
    return { receipt: reject(command.opId, 'INVALID_COMMAND') }
  }
  return { mutation: { id, version: version + 1, data: next, paths: changed } }
}

async function storeReceipt(tx: SqlTransaction, workspaceId: string, recoveryEpoch: string, hash: string,
  scopeTag: string, receipt: SyncWireReceipt) {
  await tx.query(`
    insert into myllo_v1.command_receipt
      (workspace_id, operation_id, recovery_epoch, operation_family, request_hash, receipt, committed_through)
    values ($1,$2,$3,$4,$5,$6::jsonb,$7)
  `, [workspaceId, receipt.opId, recoveryEpoch, receiptFamily, hash,
    JSON.stringify({ ...receipt, scopeTag }), receipt.committedThrough ?? null])
}

async function storeMutation(tx: SqlTransaction, workspaceId: string, recoveryEpoch: string, opId: string,
  sequence: string, previous: string, mutation: PartyMutation) {
  const { id, version, data, paths } = mutation
  if (version === 1) {
    await tx.query(`
      insert into myllo_v1.domain_record (workspace_id, entity, id, version, data)
      values ($1,'party',$2,1,$3::jsonb)
    `, [workspaceId, id, JSON.stringify(data)])
  } else {
    const { rows } = await tx.query(`
      update myllo_v1.domain_record set version = $3, data = $4::jsonb, updated_at = clock_timestamp()
      where workspace_id = $1 and entity = 'party' and id = $2 and version = $5 and deleted_at is null
      returning id
    `, [workspaceId, id, version, JSON.stringify(data), version - 1])
    if (rows.length !== 1) throw new Error('Versione del cliente cambiata durante il commit.')
  }

  await tx.query(`
    insert into myllo_v1.record_field_version (workspace_id, entity, record_id, field_path, changed_in_version)
    select $1, 'party', $2, path, $3 from unnest($4::text[]) as edits(path)
    on conflict (workspace_id, entity, record_id, field_path)
    do update set changed_in_version = excluded.changed_in_version
  `, [workspaceId, id, version, paths])
  await tx.query(`
    insert into myllo_v1.change_commit (workspace_id, recovery_epoch, operation_id, first_sequence, through_sequence)
    values ($1,$2,$3,$4,$4)
  `, [workspaceId, recoveryEpoch, opId, sequence])
  await tx.query(`
    insert into myllo_v1.change_event (workspace_id, recovery_epoch, operation_id, sequence, event)
    values ($1,$2,$3,$4,$5::jsonb)
  `, [workspaceId, recoveryEpoch, opId, sequence,
    JSON.stringify({ kind: 'record', sequence, record: { entity: 'party', id, version, data } })])

  const { rows } = await tx.query(`
    update myllo_v1.workspace set last_change = $3
    where id = $1 and recovery_epoch = $2 and last_change = $4
    returning id
  `, [workspaceId, recoveryEpoch, sequence, previous])
  if (rows.length !== 1) throw new Error('Il watermark è cambiato durante il commit.')
}

type VerifyLease = Pick<ReturnType<typeof createSyncWriteLeaseCodec>, 'verify'>
type OperationResult = SyncWireReceipt | { kind: 'not_authorized' } | { kind: 'stale_epoch' }

async function applyLockedOperation(
  tx: SqlTransaction, command: SyncPartyCommand, scope: SyncWriteLeaseScope, scopeTag: string,
  previousSequence: string, lease: VerifyLease, clock: () => number,
): Promise<SyncWireReceipt> {
  const { workspaceId, recoveryEpoch } = scope
  const { opId } = command
  const hash = digest({ scopeTag, command })
  const { rows: [previous] } = await tx.query<{
    family: string; recoveryEpoch: string; hash: string; receipt: StoredReceipt
  }>(`
    select operation_family as family, recovery_epoch::text as "recoveryEpoch",
           request_hash as hash, receipt
    from myllo_v1.command_receipt where workspace_id = $1 and operation_id = $2
  `, [workspaceId, opId])
  if (previous) {
    if (previous.family !== receiptFamily || previous.recoveryEpoch !== recoveryEpoch
      || previous.hash !== hash || previous.receipt.scopeTag !== scopeTag) return reject(opId, 'OP_ID_REUSED')
    const { status, committedThrough, code, conflicts } = previous.receipt
    return { opId, status, ...(committedThrough === undefined ? {} : { committedThrough }),
      ...(code === undefined ? {} : { code }), ...(conflicts === undefined ? {} : { conflicts }) }
  }

  if (!lease.verify(command.writeLease, scope, clock())) {
    return { opId, status: 'reconciliation_required', code: 'RECONCILIATION_REQUIRED' }
  }
  if (command.dependsOn?.length) {
    const { rows } = await tx.query<{ operationId: string }>(`
      select operation_id::text as "operationId" from myllo_v1.command_receipt
      where workspace_id = $1 and recovery_epoch = $2 and operation_family = $3
        and operation_id = any($4::uuid[]) and receipt->>'scopeTag' = $5
        and receipt->>'status' = 'applied' and committed_through is not null
    `, [workspaceId, recoveryEpoch, receiptFamily, command.dependsOn, scopeTag])
    if (rows.length !== command.dependsOn.length) {
      return { opId, status: 'dependency_pending', code: 'DEPENDENCY_PENDING' }
    }
  }

  const prepared = await prepareMutation(tx, workspaceId, command)
  if (prepared && 'receipt' in prepared) {
    await storeReceipt(tx, workspaceId, recoveryEpoch, hash, scopeTag, prepared.receipt)
    return prepared.receipt
  }
  const next = prepared ? BigInt(previousSequence) + 1n : BigInt(previousSequence)
  if (next > maxSequence) throw new Error('Il contatore delle modifiche è esaurito.')
  const nextSequence = next.toString()
  const receipt = { opId, status: 'applied', committedThrough: nextSequence } as const
  await storeReceipt(tx, workspaceId, recoveryEpoch, hash, scopeTag, receipt)
  if (prepared) await storeMutation(tx, workspaceId, recoveryEpoch, opId, nextSequence, previousSequence, prepared.mutation)
  return receipt
}

export function postgresSyncCommands(run: RunTransaction, lease: VerifyLease, clock = Date.now): ApplySyncCommands {
  return async (session, batch) => {
    if (!session.issuer || !session.subject || !uuid.test(session.workspaceId)) return { kind: 'not_authorized' }
    const { workspaceId, issuer, subject, expiresAt } = session
    const { deviceId, recoveryEpoch } = batch
    const scope = { workspaceId, recoveryEpoch, deviceId, issuer, subject }
    const scopeTag = digest(scope)
    const assertSession = () => {
      if (!Number.isSafeInteger(expiresAt) || expiresAt <= clock()) throw new WorkspaceError(401)
    }

    assertSession()
    const receipts: SyncWireReceipt[] = []
    for (const command of batch.commands) {
      assertSession()
      // Each operation commits independently, so a failed later operation cannot
      // roll back earlier receipts and changes from the same request.
      const result = await run<OperationResult>(async tx => {
        await tx.query("select set_config('app.workspace_id', $1::uuid::text, true)", [workspaceId])
        // Serialize writers and hold authorization stable for this operation.
        const { rows: [locked] } = await tx.query<{ recoveryEpoch: string; sequence: string }>(`
          select w.recovery_epoch::text as "recoveryEpoch", w.last_change::text as sequence
          from myllo_v1.login_identity i
          join myllo_v1.workspace_member m on m.principal_id = i.principal_id
          join myllo_v1.workspace w on w.id = m.workspace_id
          where i.issuer = $1 and i.subject = $2 and w.id = $3
            and m.role = 'owner' and m.revoked_at is null
          for update of w for share of i, m
        `, [issuer, subject, workspaceId])
        assertSession()
        if (!locked) return { kind: 'not_authorized' }
        if (locked.recoveryEpoch !== recoveryEpoch) return { kind: 'stale_epoch' }
        const receipt = await applyLockedOperation(tx, command, scope, scopeTag, locked.sequence, lease, clock)
        assertSession()
        return receipt
      })
      if ('kind' in result) return result
      receipts.push(result)
    }
    return { kind: 'applied', receipts }
  }
}
