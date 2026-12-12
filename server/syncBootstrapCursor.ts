import { createSyncCursorToken, cursorUuid } from './syncCursorToken.ts'

export type SyncBootstrapCursor = { workspaceId: string; recoveryEpoch: string; snapshotId: string; offset: number }

const payloadPattern = new RegExp(`^(${cursorUuid})/(${cursorUuid})/(${cursorUuid})/([1-9][0-9]{0,15})$`, 'u')

function readPayload(payload: string): SyncBootstrapCursor | null {
  const parsed = payloadPattern.exec(payload)
  if (!parsed || parsed[0] !== payload) return null
  const [, workspaceId, recoveryEpoch, snapshotId, digits] = parsed
  const offset = Number(digits)
  if (!Number.isSafeInteger(offset)) return null
  return { workspaceId, recoveryEpoch, snapshotId, offset }
}

export function createSyncBootstrapCursorCodec(key: Uint8Array) {
  const tokens = createSyncCursorToken(key, 'bootstrap')
  return {
    encode({ workspaceId, recoveryEpoch, snapshotId, offset }: SyncBootstrapCursor): string {
      const payload = `${workspaceId}/${recoveryEpoch}/${snapshotId}/${offset}`
      const parsed = readPayload(payload)
      if (!parsed || parsed.workspaceId !== workspaceId || parsed.recoveryEpoch !== recoveryEpoch
        || parsed.snapshotId !== snapshotId || parsed.offset !== offset) {
        throw new TypeError('Invalid sync bootstrap cursor')
      }
      return tokens.encode(payload)
    },
    decode(token: string): SyncBootstrapCursor | null {
      const payload = tokens.decode(token)
      return payload === null ? null : readPayload(payload)
    },
  }
}
