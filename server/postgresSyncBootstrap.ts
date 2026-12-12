import { readPostgresSyncScope, type RunTransaction, type SqlTransaction } from './postgresWorkspace.ts'
import { bootstrapLimits, type BootstrapCapture, type BootstrapState } from './syncBootstrap.ts'
import type { VerifiedSession } from './workspace.ts'

const projections = {
  records: `
    select jsonb_build_object('entity', entity, 'id', id, 'version', version, 'data', data) as payload,
           entity || '/' || id::text as sort_key
    from myllo_v1.domain_record
    where workspace_id = $1 and deleted_at is null
  `,
  activities: `
    select jsonb_build_object('id', id, 'jobId', job_id, 'revisionId', revision_id, 'kind', kind,
                              'occurredAt', occurred_at, 'correctionOf', correction_of, 'body', body) as payload,
           id::text as sort_key
    from myllo_v1.work_activity
    where workspace_id = $1
  `,
  access: `
    select jsonb_build_object('quoteId', quote_id, 'accessId', null, 'revisionId', null,
                              'expiresAt', null, 'version', version, 'status', 'absent') as payload,
           quote_id::text as sort_key
    from myllo_v1.quote_access_head
    where workspace_id = $1
  `,
  commercialHeads: `
    select jsonb_build_object('quoteId', quote_id, 'revisionId', revision_id, 'version', version) as payload,
           quote_id::text as sort_key
    from myllo_v1.quote_commercial_head
    where workspace_id = $1
  `,
} as const

const recordKeys = new Map([
  ['party', 'name email phone billingAddress taxCode locale'],
  ['job', 'partyId title siteAddress state'],
  ['enquiry', 'jobId summary source receivedAt state'],
  ['price_item', 'name description unit unitPriceMinor archived'],
  ['pdf_style', 'name logoAssetId accentColor showQuantities showUnitPrices showLineTotals'],
  ['clause', 'name text archived'],
  ['business_settings', 'displayName taxCode contact offerValidityDays linkDurationDays'],
  ['quote', 'jobId draftId archived'],
  ['draft', 'quoteId title baseRevisionId quoteType currency rooms lines clauses styleId publicAssetIds privateNote publicNotes discount taxMode validUntil'],
  ['action', 'jobId revisionId summary dueAt state'],
])
const roomKeys = 'id label wallArea ceilingArea openingsArea dimensions privateAssetIds privateNote'
const lineKeys = 'id name description unit roomId priceItemId scope quantityMode quantity unitPriceMinor materialTreatment replacesLineId taxBps'
const channels = new Set(['phone', 'email', 'whatsapp', 'other', 'unknown'])
const outcomes = new Set(['accepted', 'declined', 'pending', 'unknown'])

function unsupported(): never {
  throw new Error('Dati dello snapshot non supportati.')
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isScalar(value: unknown) {
  return typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number' || value === null
}

function allowedFields(value: unknown, keys: string, structured: (key: string, field: unknown) => boolean = () => false) {
  const allowed = keys.split(' ')
  return isObject(value) && Object.entries(value).every(([key, field]) =>
    allowed.includes(key) && (isScalar(field) || structured(key, field)))
}

function isStringArray(value: unknown) {
  return Array.isArray(value) && value.every(item => typeof item === 'string')
}

function recordProjection(row: Record<string, unknown>) {
  const keys = typeof row.entity === 'string' ? recordKeys.get(row.entity) : undefined
  if (!keys || !allowedFields(row.data, keys, (key, value) => {
    switch (key) {
      case 'rooms':
        return Array.isArray(value) && value.every(room => allowedFields(room, roomKeys, (field, entry) =>
          field === 'dimensions' ? allowedFields(entry, 'length width height')
            : field === 'privateAssetIds' && isStringArray(entry)))
      case 'lines':
        return Array.isArray(value) && value.every(line => allowedFields(line, lineKeys))
      case 'clauses':
      case 'publicAssetIds':
        return isStringArray(value)
      case 'discount':
        return allowedFields(value, 'type minor bps')
      default:
        return false
    }
  })) unsupported()
  return row
}

function activityProjection(row: Record<string, unknown>) {
  const { body, ...activity } = row
  if (!isObject(body) || !allowedFields(body, 'channel outcome note')
    || typeof body.channel !== 'string' || !channels.has(body.channel)
    || ('outcome' in body && (typeof body.outcome !== 'string' || !outcomes.has(body.outcome)))
    || (['outcome_recorded', 'outcome_corrected'].includes(String(row.kind)) && !('outcome' in body))
    || ('note' in body && body.note !== null && typeof body.note !== 'string')) unsupported()
  return { ...activity, ...body }
}

async function requireSupportedState(tx: SqlTransaction, workspaceId: string) {
  const result = await tx.query<{ supported: boolean }>(`
    select not (
      exists (select from myllo_v1.quote_revision where workspace_id = $1)
      or exists (select from myllo_v1.artifact where workspace_id = $1
                 and kind <> 'quote_pdf' and state in ('verified', 'tombstoned'))
      or exists (select from myllo_v1.customer_access where workspace_id = $1)
    ) as supported
  `, [workspaceId])
  if (!result.rows[0]?.supported) unsupported()
}

export function postgresSyncBootstrap(run: RunTransaction) {
  return {
    scope: (session: VerifiedSession) => run(tx => readPostgresSyncScope(tx, session)),
    capture: (session: VerifiedSession): Promise<BootstrapCapture | null> => run(async tx => {
      const scope = await readPostgresSyncScope(tx, session)
      if (!scope) return null
      await requireSupportedState(tx, session.workspaceId)
      await tx.query("set local time zone 'UTC'")

      const state: BootstrapState = {
        records: [], revisions: [], activities: [], assets: [], access: [], commercialHeads: [],
      }
      let remainingRows = bootstrapLimits.snapshotRows as number
      let remainingBytes = bootstrapLimits.snapshotBytes - 1024
      for (const section of ['records', 'activities', 'access', 'commercialHeads'] as const) {
        const { rows: [result] } = await tx.query<{ items: Record<string, unknown>[] | null; bytes: number | null }>(`
          with items as materialized (
            ${projections[section]}
            limit ($2::integer + 1)
          ), totals as (
            select count(*) as count, coalesce(sum(octet_length(payload::text)::bigint + 1), 0) as bytes
            from items
          )
          select case when count <= $2 and bytes <= $3::bigint then
                     (select coalesce(jsonb_agg(payload order by sort_key), '[]'::jsonb) from items)
                 end as items,
                 case when bytes <= $3 then bytes::integer end as bytes
          from totals
        `, [session.workspaceId, remainingRows, remainingBytes])
        if (!result?.items || result.bytes === null) throw new Error('Lo snapshot supera il limite consentito.')
        remainingRows -= result.items.length
        remainingBytes -= result.bytes
        switch (section) {
          case 'records': state.records = result.items.map(recordProjection); break
          case 'activities': state.activities = result.items.map(activityProjection); break
          default: state[section] = result.items
        }
      }
      return { recoveryEpoch: scope.recoveryEpoch, sequence: scope.sequence, state }
    }),
  }
}
