import { createHash } from 'node:crypto'
import canonicalize from 'canonicalize'
import type { PdfUploadApiDependencies } from './pdfUploadApi.ts'
import type { RunTransaction } from './postgresWorkspace.ts'

type ClaimOperation = PdfUploadApiDependencies['claimOperation']

/** Persist a retry binding without writing upload URLs or a mutable completion status. */
export function postgresPdfUploadClaim(transaction: RunTransaction): ClaimOperation {
  return operation => transaction(async tx => {
    const { workspaceId, recoveryEpoch, idempotencyKey } = operation
    const origin = { kind: 'workspace' }
    const normalized = canonicalize(operation.kind === 'reserve'
      ? { origin, document: operation.document }
      : { origin, documentId: operation.documentId })
    if (normalized === undefined) throw new TypeError('Invalid PDF operation')
    const fingerprint = createHash('sha256').update(normalized).digest('hex')
    const family = operation.kind === 'reserve' ? 'pdf_upload_reserve' : 'pdf_upload_complete'

    await tx.query("select set_config('app.workspace_id', $1::uuid::text, true)", [workspaceId])
    const result = await tx.query<{ claim: string }>(
      'select myllo_v1.claim_pdf_upload_operation($1,$2,$3,$4,$5) as claim',
      [workspaceId, recoveryEpoch, idempotencyKey, family, fingerprint],
    )
    const claim = result.rows[0]?.claim
    if (claim !== 'accepted' && claim !== 'conflict' && claim !== 'stale') throw new Error('Invalid PDF claim result')
    return claim
  })
}
