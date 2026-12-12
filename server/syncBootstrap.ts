import { randomUUID } from 'node:crypto'
import type { createSyncBootstrapCursorCodec, SyncBootstrapCursor } from './syncBootstrapCursor.ts'
import type { createSyncFeedCursorCodec } from './syncFeedCursor.ts'
import { syncLimits } from './sync.ts'
import type { VerifiedSession } from './workspace.ts'

const sections = ['records', 'revisions', 'activities', 'assets', 'access', 'commercialHeads'] as const
export type BootstrapState = { [K in typeof sections[number]]: readonly Record<string, unknown>[] }
export type BootstrapCapture = { recoveryEpoch: string; sequence: string; state: BootstrapState }
export type BootstrapScope = { recoveryEpoch: string; sequence: string; firstRetained: string }

type Snapshot = BootstrapCapture & {
  id: string
  workspaceId: string
  issuer: string
  subject: string
  expiresAt: number
}

export type BootstrapSnapshotStore = {
  /** Persist an immutable snapshot atomically. Reject duplicate IDs. */
  put(snapshot: Snapshot): Promise<void>
  /** Load an immutable snapshot within the specified workspace. */
  get(workspaceId: string, snapshotId: string): Promise<Snapshot | null>
}

type BootstrapPage = BootstrapState & {
  recoveryEpoch: string
  nextCursor: string | null
  resumeCursor: string | null
}

export type ReadBootstrap = (
  session: VerifiedSession, cursor: SyncBootstrapCursor | null, limit: number,
) => Promise<{ kind: 'page'; body: BootstrapPage } | { kind: 'not_authorized' | 'expired' | 'invalid_cursor' }>

export const bootstrapLimits = {
  pageDefault: 100,
  pageRows: 500,
  snapshotBytes: 5 * 1024 * 1024,
  snapshotRows: 10_000,
  lifetimeMs: 24 * 60 * 60 * 1000,
} as const
const pageBudget = syncLimits.pageBytes - 1024

type BootstrapDependencies = {
  capture(session: VerifiedSession): Promise<BootstrapCapture | null>
  scope(session: VerifiedSession): Promise<BootstrapScope | null>
  snapshots: BootstrapSnapshotStore
  cursors: ReturnType<typeof createSyncBootstrapCursorCodec>
  feedCursors: ReturnType<typeof createSyncFeedCursorCodec>
  clock?: () => number
}

function snapshotMatches(snapshot: Snapshot, session: VerifiedSession) {
  return snapshot.workspaceId === session.workspaceId && snapshot.issuer === session.issuer && snapshot.subject === session.subject
}

function paginate(state: BootstrapState, offset: number, limit: number) {
  const page: { [K in keyof BootstrapState]: Record<string, unknown>[] } =
    { records: [], revisions: [], activities: [], assets: [], access: [], commercialHeads: [] }
  const total = sections.reduce((rows, section) => rows + state[section].length, 0)
  let position = 0
  let count = 0
  let bytes = 0
  for (const section of sections) {
    for (const record of state[section]) {
      if (position++ < offset) continue
      if (count === limit) return { page, through: offset + count, total }
      const size = Buffer.byteLength(JSON.stringify(record)) + 1
      if (size > pageBudget) throw new Error('Un elemento dello snapshot supera il limite della pagina.')
      if (bytes + size > pageBudget) return { page, through: offset + count, total }
      page[section].push(record)
      bytes += size
      count++
    }
  }
  return { page, through: offset + count, total }
}

export function syncBootstrap({ capture, scope, snapshots, cursors, feedCursors, clock = Date.now }: BootstrapDependencies): ReadBootstrap {
  return async (session, cursor, limit) => {
    if (!Number.isInteger(limit) || limit < 1 || limit > bootstrapLimits.pageRows
      || (cursor && (cursor.workspaceId !== session.workspaceId || !Number.isSafeInteger(cursor.offset) || cursor.offset < 1))) {
      return { kind: 'invalid_cursor' }
    }

    let snapshot: Snapshot
    const offset = cursor?.offset ?? 0
    if (cursor) {
      const current = await scope(session)
      if (!current) return { kind: 'not_authorized' }
      if (current.recoveryEpoch !== cursor.recoveryEpoch) return { kind: 'expired' }
      const stored = await snapshots.get(session.workspaceId, cursor.snapshotId)
      if (!stored || stored.id !== cursor.snapshotId || stored.recoveryEpoch !== cursor.recoveryEpoch
        || clock() >= stored.expiresAt) return { kind: 'expired' }
      if (!snapshotMatches(stored, session)) return { kind: 'not_authorized' }
      snapshot = stored
    } else {
      const captured = await capture(session)
      if (!captured) return { kind: 'not_authorized' }
      const rows = sections.reduce((count, section) => count + captured.state[section].length, 0)
      if (rows > bootstrapLimits.snapshotRows || Buffer.byteLength(JSON.stringify(captured.state)) > bootstrapLimits.snapshotBytes) {
        throw new Error('Lo snapshot supera il limite del laboratorio.')
      }
      if (sections.some(section => captured.state[section].some(row => Buffer.byteLength(JSON.stringify(row)) + 1 > pageBudget))) {
        throw new Error('Un elemento dello snapshot supera il limite della pagina.')
      }
      snapshot = {
        ...captured, id: randomUUID(), workspaceId: session.workspaceId, issuer: session.issuer,
        subject: session.subject, expiresAt: clock() + bootstrapLimits.lifetimeMs,
      }
    }

    const { page, through, total } = paginate(snapshot.state, offset, limit)
    if (cursor && offset >= total) return { kind: 'invalid_cursor' }

    const invalidated = async () => {
      const current = await scope(session)
      if (!current) return { kind: 'not_authorized' } as const
      if (clock() >= snapshot.expiresAt || current.recoveryEpoch !== snapshot.recoveryEpoch
        || BigInt(snapshot.sequence) < BigInt(current.firstRetained) - 1n
        || BigInt(snapshot.sequence) > BigInt(current.sequence)) return { kind: 'expired' } as const
      return null
    }

    const stale = await invalidated()
    if (stale) return stale
    const more = through < total
    if (!cursor && more) {
      await snapshots.put(snapshot)
      const staleAfterSave = await invalidated()
      if (staleAfterSave) return staleAfterSave
    }

    const recoveryEpoch = snapshot.recoveryEpoch
    const nextCursor = more ? cursors.encode({ workspaceId: session.workspaceId, recoveryEpoch, snapshotId: snapshot.id, offset: through }) : null
    const resumeCursor = more ? null : feedCursors.encode({ workspaceId: session.workspaceId, recoveryEpoch, sequence: snapshot.sequence })
    return { kind: 'page', body: { ...page, recoveryEpoch, nextCursor, resumeCursor } }
  }
}
