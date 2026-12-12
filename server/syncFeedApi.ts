import type { ReadSyncFeed } from './postgresSyncFeed.ts'
import type { createSyncFeedCursorCodec } from './syncFeedCursor.ts'
import { syncLimits } from './sync.ts'
import { syncReadEndpoint, syncReadJson, syncReadProblem, syncReadQuery, type SyncReadAccess } from './syncReadHttp.ts'
import { WorkspaceError } from './workspace.ts'

type SyncFeedApiDependencies = SyncReadAccess & {
  readFeed: ReadSyncFeed
  cursors: ReturnType<typeof createSyncFeedCursorCodec>
}

const invalidQuery = () => syncReadProblem(422, 'invalid_change_cursor', 'Il cursore o il limite richiesto non è valido.')

export function syncFeedApi({ readFeed, cursors, ...access }: SyncFeedApiDependencies) {
  return syncReadEndpoint('/v1/sync/changes', access, async (session, params) => {
    const query = syncReadQuery(params, cursors.decode, syncLimits.pageGroups, 100)
    if (!query) return invalidQuery()
    const page = await readFeed(session, query.cursor, query.limit)
    if (page.kind === 'not_authorized') throw new WorkspaceError(403)
    if (page.kind === 'bootstrap_required') {
      return syncReadProblem(410, 'sync_bootstrap_required', 'Scarica una nuova copia dello spazio per riprendere la sincronizzazione.')
    }
    if (page.kind === 'invalid_cursor') return invalidQuery()
    const nextCursor = cursors.encode({ workspaceId: session.workspaceId, recoveryEpoch: page.recoveryEpoch, sequence: page.sequence })
    return syncReadJson({ groups: page.groups, recoveryEpoch: page.recoveryEpoch, nextCursor, hasMore: page.hasMore })
  })
}
