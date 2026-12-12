export type VerifiedSession = {
  issuer: string
  subject: string
  workspaceId: string
  expiresAt: number
}

export type Workspace = { workspaceId: string; role: 'owner'; recoveryEpoch: string }
export type SessionVerifier = (request: Request) => Promise<VerifiedSession | null>
export type FindOwnedWorkspace = (session: VerifiedSession) => Promise<Workspace | null>

export class WorkspaceError extends Error {
  status: 401 | 403

  constructor(status: 401 | 403) {
    super(status === 401 ? 'Sessione assente o scaduta.' : 'Spazio non autorizzato.')
    this.status = status
  }
}

export const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export async function requireSession(
  request: Request,
  verifySession: SessionVerifier,
  now = Date.now(),
): Promise<VerifiedSession> {
  const session = await verifySession(request)
  if (!session || !Number.isSafeInteger(session.expiresAt) || session.expiresAt <= now) throw new WorkspaceError(401)
  if (!session.issuer || !session.subject || !uuid.test(session.workspaceId)) throw new WorkspaceError(403)
  return session
}

export async function requireWorkspace(
  request: Request,
  verifySession: SessionVerifier,
  findOwnedWorkspace: FindOwnedWorkspace,
  now = Date.now(),
): Promise<Workspace> {
  const session = await requireSession(request, verifySession, now)
  const workspace = await findOwnedWorkspace(session)
  if (!workspace || workspace.workspaceId !== session.workspaceId || workspace.role !== 'owner') throw new WorkspaceError(403)
  return workspace
}
