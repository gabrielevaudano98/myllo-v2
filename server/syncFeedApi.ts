import type { ReadSyncFeed } from './postgresSyncFeed.ts'
import type { createSyncFeedCursorCodec } from './syncFeedCursor.ts'
import { syncLimits } from './sync.ts'
import { requireSession, WorkspaceError, type SessionVerifier } from './workspace.ts'

type SyncFeedApiDependencies = {
  verifySession: SessionVerifier
  readFeed: ReadSyncFeed
  cursors: ReturnType<typeof createSyncFeedCursorCodec>
  browserOrigins: ReadonlySet<string>
  clock?: () => number
}

const privateHeaders = {
  'cache-control': 'private, no-store',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'x-robots-tag': 'noindex, nofollow',
}

function problem(status: number, code: string, title: string) {
  return Response.json({ type: 'about:blank', title, status, code }, {
    status,
    headers: {
      ...privateHeaders,
      'content-type': 'application/problem+json',
      ...(status === 503 ? { 'retry-after': '5' } : {}),
    },
  })
}

function authenticationRequest(request: Request, url: URL, browserOrigins: ReadonlySet<string>) {
  const headers = new Headers(request.headers)
  const origin = headers.get('origin')
  if (origin !== null && (origin !== url.origin || !browserOrigins.has(origin))) {
    throw new WorkspaceError(403)
  }
  const authorization = headers.get('authorization')
  if (authorization !== null) {
    if (!/^Bearer [^\s,]+$/i.test(authorization)) throw new WorkspaceError(401)
    headers.delete('cookie')
  } else if (headers.has('cookie')) {
    // Same-origin browser GETs can omit Origin. Fetch Metadata is set by the browser.
    if (!browserOrigins.has(url.origin)
      || (origin === null && headers.get('sec-fetch-site') !== 'same-origin')) {
      throw new WorkspaceError(403)
    }
  } else {
    throw new WorkspaceError(401)
  }
  return new Request(url, { method: 'GET', headers })
}

export function syncFeedApi({ verifySession, readFeed, cursors, browserOrigins, clock = Date.now }: SyncFeedApiDependencies) {
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url)
    if (url.pathname !== '/v1/sync/changes') return new Response(null, { status: 404, headers: privateHeaders })
    if (request.method !== 'GET') {
      return new Response(null, { status: 405, headers: { ...privateHeaders, allow: 'GET' } })
    }

    try {
      const session = await requireSession(authenticationRequest(request, url, browserOrigins), verifySession, clock())
      if (session.workspaceId !== session.workspaceId.toLowerCase()) throw new WorkspaceError(403)
      const limits = url.searchParams.getAll('limit')
      const tokens = url.searchParams.getAll('cursor')
      const limit = limits.length ? Number(limits[0]) : syncLimits.pageGroups
      const cursor = tokens.length ? cursors.decode(tokens[0]) : null
      if (limits.length > 1 || (limits.length && !/^(?:[1-9][0-9]?|100)$/u.test(limits[0]))
        || tokens.length > 1 || (tokens.length && cursor === null)) {
        return problem(422, 'invalid_change_cursor', 'Il cursore o il limite richiesto non è valido.')
      }

      const page = await readFeed(session, cursor, limit)
      if (session.expiresAt <= clock()) throw new WorkspaceError(401)
      if (page.kind === 'not_authorized') throw new WorkspaceError(403)
      if (page.kind === 'bootstrap_required') {
        return problem(410, 'sync_bootstrap_required', 'Scarica una nuova copia dello spazio per riprendere la sincronizzazione.')
      }
      if (page.kind === 'invalid_cursor') {
        return problem(422, 'invalid_change_cursor', 'Il cursore o il limite richiesto non è valido.')
      }
      const nextCursor = cursors.encode({ workspaceId: session.workspaceId, recoveryEpoch: page.recoveryEpoch, sequence: page.sequence })
      return Response.json({ groups: page.groups, recoveryEpoch: page.recoveryEpoch, nextCursor, hasMore: page.hasMore }, { headers: privateHeaders })
    } catch (error) {
      if (error instanceof WorkspaceError) {
        return problem(error.status, error.status === 401 ? 'session_required' : 'workspace_forbidden', error.message)
      }
      return problem(503, 'service_unavailable', 'Servizio temporaneamente non disponibile.')
    }
  }
}
