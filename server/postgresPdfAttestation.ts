import { isDeepStrictEqual } from 'node:util'
import { issuedPdfRendererVersion } from '../src/issuedPdfRenderer.ts'
import type { PdfAttestationPorts, PdfRevisionForVerification } from './pdfAttestation.ts'
import type { RunTransaction, SqlTransaction } from './postgresWorkspace.ts'

async function setScope(tx: SqlTransaction, scope: PdfRevisionForVerification['scope']) {
  await tx.query("select set_config('app.workspace_id', $1::uuid::text, true)", [scope.workspaceId])
}

async function lockedRevision(tx: SqlTransaction, scope: PdfRevisionForVerification['scope']) {
  await setScope(tx, scope)
  const result = await tx.query<{ revision: PdfRevisionForVerification | null }>(`
    select myllo_v1.lock_pdf_revision_for_attestation($1, $2, $3, $4, $5) as revision
  `, [scope.workspaceId, scope.quoteId, scope.revisionId, scope.recoveryEpoch, issuedPdfRendererVersion])
  return result.rows[0]?.revision ?? null
}

/** Use only with the dedicated verifier role and a transaction on one connection. */
export function postgresPdfAttestation(
  transaction: RunTransaction,
  readSealedPdf: PdfAttestationPorts['readSealedPdf'],
): PdfAttestationPorts {
  return {
    readSealedPdf,
    loadRevision: scope => transaction(tx => lockedRevision(tx, scope)),
    storeIfCurrent: async (revision, receipt) => {
      const expected = {
        scope: revision.scope,
        sealedVersion: revision.pdf.identity.version,
        rendererVersion: revision.rendererVersion,
        snapshotSha256: revision.snapshotSha256,
        renderRequestSha256: revision.renderRequestSha256,
        mediaSetSha256: revision.mediaSetSha256,
        pdfSha256: revision.pdf.sha256,
      }
      if (!isDeepStrictEqual(receipt, expected)) return false
      return transaction(async tx => {
        await setScope(tx, revision.scope)
        // The database locks and rechecks the full revision after replay.
        const result = await tx.query<{ stored: boolean }>(
          'select myllo_v1.record_pdf_attestation($1::jsonb) as stored',
          [JSON.stringify(revision)],
        )
        return result.rows[0]?.stored === true
      })
    },
  }
}
