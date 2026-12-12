import type { RunTransaction } from './postgresWorkspace.ts'
import type { FindOwnedWorkspace, VerifiedSession, Workspace } from './workspace.ts'

type Identity = Pick<VerifiedSession, 'issuer' | 'subject'>

/** Resolve the identity with the restricted owner-session database role. */
export function postgresOwnerIdentity(transaction: RunTransaction) {
  function lookup(identity: Identity, expectedWorkspace: string | null) {
    return transaction(async tx => {
      const result = await tx.query<{ workspace: Workspace | null }>(
        'select myllo_v1.owner_workspace_for_identity($1,$2,$3) as workspace',
        [identity.issuer, identity.subject, expectedWorkspace],
      )
      return result.rows[0]?.workspace ?? null
    })
  }

  return {
    resolveOwnedWorkspace: async (identity: Identity) => (await lookup(identity, null))?.workspaceId ?? null,
    findOwnedWorkspace: ((session: VerifiedSession) => lookup(session, session.workspaceId)) satisfies FindOwnedWorkspace,
  }
}
