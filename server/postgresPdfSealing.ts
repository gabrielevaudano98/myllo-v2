import type { PdfSealingPorts } from './pdfSealing.ts'
import type { RunTransaction, SqlTransaction } from './postgresWorkspace.ts'

type Reservation = NonNullable<Awaited<ReturnType<PdfSealingPorts['loadReservation']>>>
type UploadScope = Reservation['scope']

async function setWorkspace(tx: SqlTransaction, workspaceId: string) {
  await tx.query("select set_config('app.workspace_id', $1::uuid::text, true)", [workspaceId])
}

/** Both reservation and completion use a dedicated database role on an authorized workspace. */
export function postgresPdfSealing(
  transaction: RunTransaction,
  storage: Pick<PdfSealingPorts, 'readStagedPdf' | 'findSealedVersion' | 'createSealedPdf' | 'readSealedPdf'>,
) {
  const ports: PdfSealingPorts = {
    ...storage,
    loadReservation: scope => transaction(async tx => {
      await setWorkspace(tx, scope.workspaceId)
      const result = await tx.query<{ reservation: Reservation | null }>(
        'select myllo_v1.load_pdf_upload($1,$2,$3) as reservation',
        [scope.workspaceId, scope.documentId, scope.recoveryEpoch],
      )
      return result.rows[0]?.reservation ?? null
    }),
    commitIfCurrent: (reservation, sealed) => transaction(async tx => {
      await setWorkspace(tx, reservation.scope.workspaceId)
      const result = await tx.query<{ confirmed: boolean }>(
        'select myllo_v1.confirm_pdf_upload($1::jsonb,$2::jsonb) as confirmed',
        [JSON.stringify(reservation), JSON.stringify(sealed)],
      )
      return result.rows[0]?.confirmed === true
    }),
  }

  return {
    ports,
    reserve: (scope: UploadScope, sha256: string, byteCount: number) => transaction(async tx => {
      await setWorkspace(tx, scope.workspaceId)
      const result = await tx.query<{ reserved: boolean }>(
        'select myllo_v1.reserve_pdf_upload($1,$2,$3,$4,$5) as reserved',
        [scope.workspaceId, scope.documentId, scope.recoveryEpoch, sha256, byteCount],
      )
      return result.rows[0]?.reserved === true
    }),
  }
}
