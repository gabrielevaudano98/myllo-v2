import type { ReadSyncFeed } from './postgresSyncFeed.ts'
import type { createSyncFeedCursorCodec } from './syncFeedCursor.ts'
import { syncLimits } from './sync.ts'
import { syncHttpEndpoint, syncHttpJson, syncHttpProblem, syncReadQuery, type SyncHttpAccess } from './syncHttp.ts'
import { WorkspaceError } from './workspace.ts'

type SyncFeedApiDependencies = SyncHttpAccess & {
  readFeed: ReadSyncFeed
  cursors: ReturnType<typeof createSyncFeedCursorCodec>
}

const invalidQuery = () => syncHttpProblem(422, 'invalid_change_cursor', 'Il cursore o il limite richiesto non è valido.')

export function syncFeedApi({ readFeed, cursors, ...access }: SyncFeedApiDependencies) {
  return syncHttpEndpoint('/v1/sync/changes', 'GET', access, async (session, _request, { searchParams }) => {
    const query = syncReadQuery(searchParams, cursors.decode, syncLimits.pageGroups, 100)
    if (!query) return invalidQuery()
    const page = await readFeed(session, query.cursor, query.limit)
    if (page.kind === 'not_authorized') throw new WorkspaceError(403)
    if (page.kind === 'bootstrap_required') {
      return syncHttpProblem(410, 'sync_bootstrap_required', 'Scarica una nuova copia dello spazio per riprendere la sincronizzazione.')
    }
    if (page.kind === 'invalid_cursor') return invalidQuery()
    const nextCursor = cursors.encode({ workspaceId: session.workspaceId, recoveryEpoch: page.recoveryEpoch, sequence: page.sequence })
    return syncHttpJson({ groups: page.groups, recoveryEpoch: page.recoveryEpoch, nextCursor, hasMore: page.hasMore })
  })
}
