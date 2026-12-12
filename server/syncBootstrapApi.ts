import { bootstrapLimits, type ReadBootstrap } from './syncBootstrap.ts'
import type { createSyncBootstrapCursorCodec } from './syncBootstrapCursor.ts'
import { syncReadEndpoint, syncReadJson, syncReadProblem, syncReadQuery, type SyncReadAccess } from './syncReadHttp.ts'
import { WorkspaceError } from './workspace.ts'

type SyncBootstrapApiDependencies = SyncReadAccess & {
  readBootstrap: ReadBootstrap
  cursors: ReturnType<typeof createSyncBootstrapCursorCodec>
}

const invalidQuery = () => syncReadProblem(422, 'invalid_bootstrap_cursor', 'Il cursore o il limite richiesto non è valido.')

export function syncBootstrapApi({ readBootstrap, cursors, ...access }: SyncBootstrapApiDependencies) {
  return syncReadEndpoint('/v1/sync/bootstrap', access, async (session, params) => {
    const query = syncReadQuery(params, cursors.decode, bootstrapLimits.pageDefault, bootstrapLimits.pageRows)
    if (!query) return invalidQuery()
    const result = await readBootstrap(session, query.cursor, query.limit)
    switch (result.kind) {
      case 'page': return syncReadJson(result.body)
      case 'not_authorized': throw new WorkspaceError(403)
      case 'expired': return syncReadProblem(410, 'bootstrap_expired', 'La copia dello spazio è scaduta. Richiedi la prima pagina.')
      case 'invalid_cursor': return invalidQuery()
    }
  })
}
