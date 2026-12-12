import { createSyncCursorToken, cursorUuid } from './syncCursorToken.ts'

export type SyncFeedCursor = { workspaceId: string; recoveryEpoch: string; sequence: string }

const payloadPattern = new RegExp(`^(${cursorUuid})/(${cursorUuid})/(0|[1-9][0-9]{0,18})$`, 'u')
const maxSequence = 9_223_372_036_854_775_807n

function readPayload(payload: string): SyncFeedCursor | null {
  const parsed = payloadPattern.exec(payload)
  if (!parsed || parsed[0] !== payload || BigInt(parsed[3]) > maxSequence) return null
  const [, workspaceId, recoveryEpoch, sequence] = parsed
  return { workspaceId, recoveryEpoch, sequence }
}

export function createSyncFeedCursorCodec(key: Uint8Array) {
  const tokens = createSyncCursorToken(key, 'changes')

  return {
    encode(cursor: SyncFeedCursor): string {
      const { workspaceId, recoveryEpoch, sequence } = cursor
      const payload = `${workspaceId}/${recoveryEpoch}/${sequence}`
      const parsed = readPayload(payload)
      if (!parsed || parsed.workspaceId !== workspaceId || parsed.recoveryEpoch !== recoveryEpoch || parsed.sequence !== sequence) {
        throw new TypeError('Invalid sync feed cursor')
      }
      return tokens.encode(payload)
    },

    decode(token: string): SyncFeedCursor | null {
      const payload = tokens.decode(token)
      return payload === null ? null : readPayload(payload)
    },
  }
}
