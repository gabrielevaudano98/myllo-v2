import type { VerifiedSession, Workspace } from './workspace.ts'

export type SqlTransaction = {
  query: <T>(sql: string, values?: unknown[]) => Promise<{ rows: T[] }>
}
export type RunTransaction = <T>(work: (tx: SqlTransaction) => Promise<T>) => Promise<T>

export function postgresWorkspaceLookup(transaction: RunTransaction) {
  return (identity: VerifiedSession) => transaction(async tx => {
    // The verified provider context supplies the scope. Membership is then
    // checked in the same transaction against the server's own records.
    await tx.query("select set_config('app.workspace_id', $1, true)", [identity.workspaceId])
    const result = await tx.query<Workspace>(`
      select w.id::text as "workspaceId", m.role, w.recovery_epoch::text as "recoveryEpoch"
      from myllo_v1.login_identity i
      join myllo_v1.workspace_member m on m.principal_id = i.principal_id
      join myllo_v1.workspace w on w.id = m.workspace_id
      where i.issuer = $1 and i.subject = $2 and w.id = $3
        and m.role = 'owner' and m.revoked_at is null
    `, [identity.issuer, identity.subject, identity.workspaceId])
    return result.rows[0] ?? null
  })
}
