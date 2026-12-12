import { bootstrapLimits, type ReadBootstrap } from './syncBootstrap.ts'
import type { createSyncBootstrapCursorCodec } from './syncBootstrapCursor.ts'
import { syncHttpEndpoint, syncHttpJson, syncHttpProblem, syncReadQuery, type SyncHttpAccess } from './syncHttp.ts'
import { WorkspaceError } from './workspace.ts'

type SyncBootstrapApiDependencies = SyncHttpAccess & {
  readBootstrap: ReadBootstrap
  cursors: ReturnType<typeof createSyncBootstrapCursorCodec>
}

const invalidQuery = () => syncHttpProblem(422, 'invalid_bootstrap_cursor', 'Il cursore o il limite richiesto non è valido.')

export function syncBootstrapApi({ readBootstrap, cursors, ...access }: SyncBootstrapApiDependencies) {
  return syncHttpEndpoint('/v1/sync/bootstrap', 'GET', access, async (session, _request, { searchParams }) => {
    const query = syncReadQuery(searchParams, cursors.decode, bootstrapLimits.pageDefault, bootstrapLimits.pageRows)
    if (!query) return invalidQuery()
    const result = await readBootstrap(session, query.cursor, query.limit)
    switch (result.kind) {
      case 'page': return syncHttpJson(result.body)
      case 'not_authorized': throw new WorkspaceError(403)
      case 'expired': return syncHttpProblem(410, 'bootstrap_expired', 'La copia dello spazio è scaduta. Richiedi la prima pagina.')
      case 'invalid_cursor': return invalidQuery()
    }
  })
}
