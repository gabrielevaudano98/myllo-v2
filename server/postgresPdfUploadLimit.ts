import type { PdfUploadApiDependencies } from './pdfUploadApi.ts'
import type { RunTransaction } from './postgresWorkspace.ts'

type PdfUploadLimit = PdfUploadApiDependencies['limit']

/** Share the upload budget among all server instances using one trusted database clock. */
export function postgresPdfUploadLimit(transaction: RunTransaction): PdfUploadLimit {
  return (workspace, kind) => transaction(async tx => {
    await tx.query("select set_config('app.workspace_id', $1::uuid::text, true)", [workspace.workspaceId])
    const result = await tx.query<{ delay: number }>(
      'select myllo_v1.consume_pdf_upload_quota($1,$2,$3) as delay',
      [workspace.workspaceId, workspace.recoveryEpoch, kind],
    )
    const delay = result.rows[0]?.delay
    if (typeof delay !== 'number' || !Number.isSafeInteger(delay) || delay < -1) throw new Error('Invalid PDF quota result')
    if (delay === -1) return 'stale'
    return delay === 0 ? null : delay
  })
}
