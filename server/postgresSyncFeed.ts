import type { RunTransaction } from './postgresWorkspace.ts'
import { syncEntities, syncLimits } from './sync.ts'
import type { SyncFeedCursor } from './syncFeedCursor.ts'
import { uuid, type VerifiedSession } from './workspace.ts'

export type FeedGroup = {
  commitId: string
  firstSequence: string
  throughSequence: string
  events: readonly Record<string, unknown>[]
}

export type FeedPageResult =
  | { kind: 'page'; recoveryEpoch: string; sequence: string; groups: readonly FeedGroup[]; hasMore: boolean }
  | { kind: 'not_authorized' }
  | { kind: 'bootstrap_required'; recoveryEpoch: string }
  | { kind: 'invalid_cursor' }

export type ReadSyncFeed = (session: VerifiedSession, cursor: SyncFeedCursor | null, limit: number) => Promise<FeedPageResult>

type FeedWindow = { recoveryEpoch: string; first: string; last: string }
type GroupMetadata = { commitId: string; firstSequence: string; throughSequence: string; eventBytes: string }
type EventRow = { operationId: string; sequence: string; event: unknown }

function invalidFeed(): never {
  throw new Error('Il feed di sincronizzazione non è coerente.')
}

const eventPayloads = new Map([
  ['record', 'record'], ['revision', 'revision'], ['activity', 'activity'],
  ['asset', 'asset'], ['access_state', 'access'], ['commercial_head', 'head'],
])
const entities = new Set<string>(syncEntities)

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isEvent(event: unknown, sequence: string): event is Record<string, unknown> {
  if (!isObject(event) || event.sequence !== sequence || typeof event.kind !== 'string') return false
  if (event.kind === 'tombstone') {
    return typeof event.entity === 'string' && entities.has(event.entity)
      && typeof event.id === 'string' && uuid.test(event.id) && event.id === event.id.toLowerCase()
      && typeof event.version === 'number' && Number.isSafeInteger(event.version) && event.version >= 0
  }
  const payload = eventPayloads.get(event.kind)
  return payload !== undefined && isObject(event[payload])
}

export function postgresSyncFeed(run: RunTransaction): ReadSyncFeed {
  return async (session, cursor, limit) => {
    if (!session.issuer || !session.subject || !uuid.test(session.workspaceId)) return { kind: 'not_authorized' }
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) return { kind: 'invalid_cursor' }
    if (cursor && (!/^(0|[1-9][0-9]{0,18})$/.test(cursor.sequence)
      || BigInt(cursor.sequence) > 9_223_372_036_854_775_807n)) return { kind: 'invalid_cursor' }

    return run(async tx => {
      // Membership, the retained range and its events must share one snapshot.
      await tx.query('set transaction isolation level repeatable read, read only')
      await tx.query("select set_config('app.workspace_id', $1, true)", [session.workspaceId])
      const { rows: [window] } = await tx.query<FeedWindow>(`
        select w.recovery_epoch::text as "recoveryEpoch",
               w.first_retained_change::text as first, w.last_change::text as last
        from myllo_v1.login_identity i
        join myllo_v1.workspace_member m on m.principal_id = i.principal_id
        join myllo_v1.workspace w on w.id = m.workspace_id
        where i.issuer = $1 and i.subject = $2 and w.id = $3
          and m.role = 'owner' and m.revoked_at is null
      `, [session.issuer, session.subject, session.workspaceId])
      if (!window) return { kind: 'not_authorized' }
      if (cursor && cursor.workspaceId !== session.workspaceId) return { kind: 'invalid_cursor' }

      const recoveryEpoch = window.recoveryEpoch
      const floor = BigInt(window.first) - 1n
      const head = BigInt(window.last)
      const sequence = cursor?.sequence ?? '0'
      const after = BigInt(sequence)

      if ((cursor && cursor.recoveryEpoch !== recoveryEpoch) || after < floor) {
        return { kind: 'bootstrap_required', recoveryEpoch }
      }
      if (after > head) return { kind: 'invalid_cursor' }
      if (after > floor) {
        const { rows: [boundary] } = await tx.query<{ present: boolean }>(`
          select exists (
            select from myllo_v1.change_commit
            where workspace_id = $1 and recovery_epoch = $2 and through_sequence = $3
          ) as present
        `, [session.workspaceId, recoveryEpoch, sequence])
        if (!boundary?.present) return { kind: 'invalid_cursor' }
      }

      // Determine the page using aggregate sizes before reading any event payloads.
      const { rows: candidates } = await tx.query<GroupMetadata>(`
        with candidates as (
          select operation_id, first_sequence, through_sequence
          from myllo_v1.change_commit
          where workspace_id = $1 and recovery_epoch = $2 and through_sequence > $3
          order by through_sequence
          limit $4
        )
        select g.operation_id::text as "commitId", g.first_sequence::text as "firstSequence",
               g.through_sequence::text as "throughSequence", costs.bytes::text as "eventBytes"
        from candidates g
        cross join lateral (
          select coalesce(sum(octet_length(e.event::text)), 0) as bytes
          from myllo_v1.change_event e
          where e.workspace_id = $1 and e.recovery_epoch = $2
            and e.sequence between g.first_sequence and g.through_sequence
        ) costs
        order by g.through_sequence
      `, [session.workspaceId, recoveryEpoch, sequence, limit])

      const selected: GroupMetadata[] = []
      let through = after
      let budget = syncLimits.pageBytes - 1024
      for (const group of candidates) {
        const first = BigInt(group.firstSequence)
        const last = BigInt(group.throughSequence)
        if (first !== through + 1n || last < first || last > head || last - first >= 500n) invalidFeed()
        const bytes = Number(group.eventBytes) + Number(last - first + 1n) + 128
        if (!Number.isSafeInteger(bytes) || bytes > syncLimits.groupBytes) invalidFeed()
        if (bytes > budget) break
        budget -= bytes
        through = last
        selected.push(group)
      }
      if ((selected.length === 0 && through < head) || (selected.length < limit
        && selected.length === candidates.length && through < head)) invalidFeed()

      const { rows: events } = selected.length ? await tx.query<EventRow>(`
        select operation_id::text as "operationId", sequence::text as sequence, event
        from myllo_v1.change_event
        where workspace_id = $1 and recovery_epoch = $2 and sequence > $3 and sequence <= $4
        order by sequence
      `, [session.workspaceId, recoveryEpoch, sequence, through.toString()]) : { rows: [] }

      let offset = 0
      const groups: FeedGroup[] = selected.map(({ commitId, firstSequence, throughSequence }) => {
        const payloads: Record<string, unknown>[] = []
        const end = BigInt(throughSequence)
        for (let position = BigInt(firstSequence); position <= end; position++) {
          const row = events[offset++]
          const expected = position.toString()
          if (!row || row.sequence !== expected || row.operationId !== commitId || !isEvent(row.event, expected)) invalidFeed()
          payloads.push(row.event)
        }
        const group = { commitId, firstSequence, throughSequence, events: payloads }
        if (Buffer.byteLength(JSON.stringify(group)) > syncLimits.groupBytes) invalidFeed()
        return group
      })
      const page = { kind: 'page', recoveryEpoch, sequence: through.toString(), groups, hasMore: through < head } as const
      if (offset !== events.length || Buffer.byteLength(JSON.stringify(page)) > syncLimits.pageBytes) invalidFeed()
      return page
    })
  }
}
