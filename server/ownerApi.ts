import { requireWorkspace, WorkspaceError, type FindOwnedWorkspace, type SessionVerifier } from './workspace.ts'

const privateHeaders = {
  'cache-control': 'private, no-store',
  'x-content-type-options': 'nosniff',
}

export function ownerApi(verifySession: SessionVerifier, findOwnedWorkspace: FindOwnedWorkspace, clock = Date.now) {
  return async (request: Request): Promise<Response> => {
    if (new URL(request.url).pathname !== '/v1/workspaces/self') return new Response(null, { status: 404, headers: privateHeaders })
    if (request.method !== 'GET') return new Response(null, { status: 405, headers: { ...privateHeaders, allow: 'GET' } })
    try {
      return Response.json(await requireWorkspace(request, verifySession, findOwnedWorkspace, clock()), { headers: privateHeaders })
    } catch (error) {
      const status = error instanceof WorkspaceError ? error.status : 500
      const title = error instanceof WorkspaceError ? error.message : 'Servizio temporaneamente non disponibile.'
      const code = status === 401 ? 'session_required' : status === 403 ? 'workspace_forbidden' : 'service_unavailable'
      return Response.json({ type: 'about:blank', title, status, code }, {
        status,
        headers: { ...privateHeaders, 'content-type': 'application/problem+json' },
      })
    }
  }
}
