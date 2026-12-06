import { openDB, type DBSchema, type IDBPDatabase } from 'idb'
import type { ArchivedDocument } from './documents'
import type { Draft } from './quote'

interface LocalDatabase extends DBSchema {
  drafts: { key: string; value: Draft }
  documents: { key: string; value: ArchivedDocument }
}

let connection: ReturnType<typeof openDB<LocalDatabase>> | undefined

export class ArchiveUpgradeBlocked extends Error {}

function database() {
  if (connection) return connection
  const opening = new Promise<IDBPDatabase<LocalDatabase>>((resolve, reject) => {
    let blocked = false
    const request = openDB<LocalDatabase>('myllo-v2-guest', 2, {
      upgrade(db, oldVersion) {
        if (oldVersion < 1) db.createObjectStore('drafts', { keyPath: 'id' })
        if (oldVersion < 2) db.createObjectStore('documents', { keyPath: 'id' })
      },
      blocked() {
        blocked = true
        reject(new ArchiveUpgradeBlocked())
      },
      blocking() {
        void request.then(db => db.close())
        if (connection === opening) connection = undefined
      },
    })
    request.then(db => { if (blocked) db.close(); else resolve(db) }, reject)
  })
  connection = opening
  void opening.catch(() => { if (connection === opening) connection = undefined })
  return opening
}

export class DraftConflict extends Error {}

export async function listDrafts() {
  const drafts = await (await database()).getAll('drafts')
  return drafts.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))
}

export async function listDocuments() {
  const documents = await (await database()).getAll('documents')
  return documents.sort((a, b) => b.snapshot.issuedAt - a.snapshot.issuedAt || a.id.localeCompare(b.id))
}

export async function saveDraft(draft: Draft, document?: ArchivedDocument) {
  if (document && (document.draftId !== draft.id || document.draftRevision !== draft.revision + 1)) {
    throw new Error('archive-draft-mismatch')
  }
  const tx = (await database()).transaction(['drafts', 'documents'], 'readwrite')
  const existing = await tx.objectStore('drafts').get(draft.id)
  if ((existing?.revision ?? 0) !== draft.revision) {
    await tx.done
    throw new DraftConflict()
  }
  const saved = { ...draft, revision: draft.revision + 1, updatedAt: Date.now() }
  try {
    await Promise.all([
      tx.objectStore('drafts').put(saved),
      ...(document ? [tx.objectStore('documents').add(document)] : []),
      tx.done,
    ])
  } catch (error) {
    try { tx.abort() } catch { /* The transaction may have already aborted. */ }
    await tx.done.catch(() => {})
    throw error
  }
  return saved
}

export async function readLocalArchive() {
  const tx = (await database()).transaction(['drafts', 'documents'])
  const [drafts, documents] = await Promise.all([
    tx.objectStore('drafts').getAll(),
    tx.objectStore('documents').getAll(),
    tx.done,
  ])
  return { drafts, documents }
}

export async function mergeLocalArchive(drafts: Draft[], documents: ArchivedDocument[]) {
  const tx = (await database()).transaction(['drafts', 'documents'], 'readwrite')
  try {
    const draftStore = tx.objectStore('drafts')
    const documentStore = tx.objectStore('documents')
    const [existingDrafts, existingDocuments] = await Promise.all([draftStore.getAll(), documentStore.getAll()])
    const draftById = new Map(existingDrafts.map(item => [item.id, item]))
    const documentById = new Map(existingDocuments.map(item => [item.id, item]))
    const incomingDrafts = drafts.filter(item => !draftById.has(item.id))
    const incomingDocuments = documents.filter(item => !documentById.has(item.id))
    const conflicts = drafts.filter(item => {
      const local = draftById.get(item.id)
      return local && JSON.stringify(local) !== JSON.stringify(item)
    }).length + documents.filter(item => {
      const local = documentById.get(item.id)
      return local && (local.sha256 !== item.sha256 || local.draftId !== item.draftId)
    }).length
    await Promise.all([
      ...incomingDrafts.map(item => draftStore.add(item)),
      ...incomingDocuments.map(item => documentStore.add(item)),
      tx.done,
    ])
    return {
      drafts: incomingDrafts.length,
      documents: incomingDocuments.length,
      skipped: drafts.length + documents.length - incomingDrafts.length - incomingDocuments.length - conflicts,
      conflicts,
    }
  } catch (error) {
    try { tx.abort() } catch { /* The transaction may have already aborted. */ }
    await tx.done.catch(() => {})
    throw error
  }
}
