import { openDB, type DBSchema } from 'idb'
import type { Draft } from './quote'

interface LocalDatabase extends DBSchema {
  drafts: { key: string; value: Draft }
}

let connection: ReturnType<typeof openDB<LocalDatabase>> | undefined

function database() {
  connection ??= openDB<LocalDatabase>('myllo-v2-guest', 1, {
    upgrade(db) {
      db.createObjectStore('drafts', { keyPath: 'id' })
    },
  }).catch(error => {
    connection = undefined
    throw error
  })
  return connection
}

export class DraftConflict extends Error {}

export async function listDrafts() {
  const drafts = await (await database()).getAll('drafts')
  return drafts.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))
}

export async function saveDraft(draft: Draft) {
  const tx = (await database()).transaction('drafts', 'readwrite')
  const existing = await tx.store.get(draft.id)
  if ((existing?.revision ?? 0) !== draft.revision) {
    await tx.done
    throw new DraftConflict()
  }
  const saved = { ...draft, revision: draft.revision + 1, updatedAt: Date.now() }
  await tx.store.put(saved)
  await tx.done
  return saved
}
