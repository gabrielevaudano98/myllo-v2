import { requireSession, WorkspaceError, type SessionVerifier, type VerifiedSession } from './workspace.ts'

export type SyncHttpAccess = {
  verifySession: SessionVerifier
  browserOrigins: ReadonlySet<string>
  clock?: () => number
}

const privateHeaders = {
  'cache-control': 'private, no-store',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'x-robots-tag': 'noindex, nofollow',
}

export function syncHttpProblem(status: number, code: string, title: string) {
  return Response.json({ type: 'about:blank', title, status, code }, {
    status,
    headers: {
      ...privateHeaders,
      'content-type': 'application/problem+json',
      ...(status === 503 ? { 'retry-after': '5' } : {}),
    },
  })
}

export function syncHttpJson(body: object, status = 200) {
  return Response.json(body, { headers: privateHeaders, status })
}

function authenticationRequest(request: Request, url: URL, browserOrigins: ReadonlySet<string>) {
  const headers = new Headers(request.headers)
  const origin = headers.get('origin')
  if (origin !== null && (origin !== url.origin || !browserOrigins.has(origin))) throw new WorkspaceError(403)

  const authorization = headers.get('authorization')
  if (authorization !== null) {
    if (!/^Bearer [^\s,]+$/i.test(authorization)) throw new WorkspaceError(401)
    headers.delete('cookie')
  } else if (headers.has('cookie')) {
    // Same-origin browser GETs can omit Origin. Fetch Metadata is set by the browser.
    if (!browserOrigins.has(url.origin)
      || (origin === null && (request.method !== 'GET' || headers.get('sec-fetch-site') !== 'same-origin'))) throw new WorkspaceError(403)
  } else {
    throw new WorkspaceError(401)
  }
  return new Request(url, { method: request.method, headers })
}

export function syncReadQuery<T>(params: URLSearchParams, decode: (token: string) => T | null, defaultLimit: number, maxLimit: number) {
  const limits = params.getAll('limit')
  const tokens = params.getAll('cursor')
  if (limits.length > 1 || tokens.length > 1) return null
  const limit = limits.length ? Number(limits[0]) : defaultLimit
  if (limits.length && (!Number.isInteger(limit) || limit < 1 || limit > maxLimit || String(limit) !== limits[0])) return null
  const cursor = tokens.length ? decode(tokens[0]) : null
  return tokens.length && cursor === null ? null : { limit, cursor }
}

export function syncHttpEndpoint(
  path: string, method: 'GET' | 'POST', { verifySession, browserOrigins, clock = Date.now }: SyncHttpAccess,
  handle: (session: VerifiedSession, request: Request, url: URL) => Promise<Response>,
) {
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url)
    if (url.pathname !== path) return new Response(null, { status: 404, headers: privateHeaders })
    if (request.method !== method) return new Response(null, { status: 405, headers: { ...privateHeaders, allow: method } })
    try {
      const session = await requireSession(authenticationRequest(request, url, browserOrigins), verifySession, clock())
      if (session.workspaceId !== session.workspaceId.toLowerCase()) throw new WorkspaceError(403)
      const response = await handle(session, request, url)
      if (session.expiresAt <= clock()) throw new WorkspaceError(401)
      return response
    } catch (error) {
      if (error instanceof WorkspaceError) {
        return syncHttpProblem(error.status, error.status === 401 ? 'session_required' : 'workspace_forbidden', error.message)
      }
      return syncHttpProblem(503, 'service_unavailable', 'Servizio temporaneamente non disponibile.')
    }
  }
}
