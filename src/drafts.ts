import { openDB, type DBSchema, type IDBPDatabase } from 'idb'
import { appendCommercialEvent, currentSentDocument, initialCommercial, type CommercialEvent, type CommercialState } from './commercial'
import type { ArchivedDocument } from './documents'
import type { CatalogItem } from './catalog'
import { completeCrmRecall, crmLimits, initialCrm, isCrmState, type CrmState } from './crm'
import type { Draft, Presentation } from './quote'

type WorkspaceSettings = { crm?: CrmState; preferredPresentation?: Presentation; commercial?: CommercialState }

interface LocalDatabase extends DBSchema {
  drafts: { key: string; value: Draft }
  documents: { key: string; value: ArchivedDocument }
  catalog: { key: string; value: CatalogItem }
  settings: { key: string; value: WorkspaceSettings }
}

let connection: ReturnType<typeof openDB<LocalDatabase>> | undefined

export class ArchiveUpgradeBlocked extends Error {}

function database() {
  if (connection) return connection
  const opening = new Promise<IDBPDatabase<LocalDatabase>>((resolve, reject) => {
    let blocked = false
    const request = openDB<LocalDatabase>('myllo-v2-guest', 3, {
      upgrade(db, oldVersion) {
        if (oldVersion < 1) db.createObjectStore('drafts', { keyPath: 'id' })
        if (oldVersion < 2) db.createObjectStore('documents', { keyPath: 'id' })
        if (oldVersion < 3) {
          db.createObjectStore('catalog', { keyPath: 'id' })
          db.createObjectStore('settings')
        }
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

export async function listCatalog() {
  const items = await (await database()).getAll('catalog')
  return items.sort((a, b) => a.name.localeCompare(b.name, 'it'))
}

export async function saveCatalogItem(item: CatalogItem) {
  const tx = (await database()).transaction('catalog', 'readwrite')
  const [existing, count] = await Promise.all([tx.store.getKey(item.id), tx.store.count()])
  if (!existing && count >= 1000) {
    await tx.done
    throw new Error('Hai raggiunto il limite del listino locale.')
  }
  await Promise.all([tx.store.put(item), tx.done])
}

export async function archiveCatalogItem(id: string) {
  const tx = (await database()).transaction('catalog', 'readwrite')
  const item = await tx.store.get(id)
  await Promise.all([item ? tx.store.put({ ...item, archived: true }) : Promise.resolve(), tx.done])
}

export async function loadWorkspaceSettings() {
  return (await (await database()).get('settings', 'workspace')) ?? {}
}

export async function saveCrm(next: CrmState) {
  if (!isCrmState(next)) throw new Error('Controlla i dati inseriti e i limiti dell’archivio locale.')
  const tx = (await database()).transaction('settings', 'readwrite')
  const existing = (await tx.store.get('workspace')) ?? {}
  if ((existing.crm ?? initialCrm).revision !== next.revision) {
    await tx.done
    throw new DraftConflict()
  }
  const saved = { ...next, revision: next.revision + 1 }
  await Promise.all([tx.store.put({ ...existing, crm: saved }, 'workspace'), tx.done])
  return saved
}

export async function savePreferredPresentation(preferredPresentation: Presentation) {
  const tx = (await database()).transaction('settings', 'readwrite')
  const existing = (await tx.store.get('workspace')) ?? {}
  await Promise.all([tx.store.put({ ...existing, preferredPresentation }, 'workspace'), tx.done])
}

export async function recordCommercial(event: CommercialEvent, revision: number, replaceCurrent: boolean) {
  const tx = (await database()).transaction(['settings', 'documents', 'drafts'], 'readwrite')
  try {
    const settings = tx.objectStore('settings')
    const [existing, document, draft] = await Promise.all([
      settings.get('workspace'), tx.objectStore('documents').get(event.documentId), tx.objectStore('drafts').get(event.draftId),
    ])
    if (!document || !draft || document.draftId !== event.draftId) throw new Error('La copia PDF selezionata non è disponibile.')
    const before = existing?.commercial ?? initialCommercial
    if (before.revision !== revision) throw new DraftConflict()
    const next = appendCommercialEvent(before, event, { replaceCurrent })
    if (next === before) {
      await tx.done
      return { commercial: before, crm: existing?.crm ?? initialCrm }
    }

    const commercial = { ...next, revision: before.revision + 1 }
    const currentCopy = currentSentDocument(before, event.draftId)
    const closeDocumentId = event.type === 'accepted' || event.type === 'rejected'
      ? event.documentId
      : event.type === 'sent' && currentCopy !== event.documentId ? currentCopy : undefined
    const crm = existing?.crm ?? initialCrm
    const jobs = closeDocumentId ? crm.jobs.map(job => job.id === draft.jobId && job.recall?.documentId === closeDocumentId
      ? completeCrmRecall(job, event.recordedAt) : job) : crm.jobs
    const revisedCrm = jobs.some((job, index) => job !== crm.jobs[index])
      ? { ...crm, jobs, revision: crm.revision + 1 } : crm
    await Promise.all([settings.put({ ...existing, commercial, crm: revisedCrm }, 'workspace'), tx.done])
    return { commercial, crm: revisedCrm }
  } catch (error) {
    try { tx.abort() } catch { /* The transaction may have already aborted. */ }
    await tx.done.catch(() => {})
    throw error
  }
}

export async function readLocalArchive() {
  const tx = (await database()).transaction(['drafts', 'documents', 'catalog', 'settings'])
  const [drafts, documents, catalog, settings] = await Promise.all([
    tx.objectStore('drafts').getAll(),
    tx.objectStore('documents').getAll(),
    tx.objectStore('catalog').getAll(),
    tx.objectStore('settings').get('workspace'),
    tx.done,
  ])
  return { drafts, documents, catalog, settings }
}

export async function mergeLocalArchive(archive: {
  drafts: Draft[]; documents: ArchivedDocument[]; catalog?: CatalogItem[]; settings?: WorkspaceSettings
}) {
  const { drafts, documents, catalog = [], settings = {} } = archive
  const tx = (await database()).transaction(['drafts', 'documents', 'catalog', 'settings'], 'readwrite')
  try {
    const draftStore = tx.objectStore('drafts')
    const documentStore = tx.objectStore('documents')
    const catalogStore = tx.objectStore('catalog')
    const settingsStore = tx.objectStore('settings')
    const [existingDrafts, existingDocuments, existingCatalog, workspace] = await Promise.all([
      draftStore.getAll(), documentStore.getAll(), catalogStore.getAll(), settingsStore.get('workspace'),
    ])
    const draftById = new Map(existingDrafts.map(item => [item.id, item]))
    const documentById = new Map(existingDocuments.map(item => [item.id, item]))
    const incomingDrafts = drafts.filter(item => !draftById.has(item.id))
    const incomingDocuments = documents.filter(item => !documentById.has(item.id))
    const catalogById = new Map(existingCatalog.map(item => [item.id, item]))
    const newCatalog = catalog.filter(item => !catalogById.has(item.id))
    const localCrm = workspace?.crm ?? initialCrm
    const importCrm = settings.crm
    const clientsById = new Map(localCrm.clients.map(item => [item.id, item]))
    const jobsById = new Map(localCrm.jobs.map(item => [item.id, item]))
    const newClients = importCrm?.clients.filter(item => !clientsById.has(item.id)) ?? []
    const newJobs = importCrm?.jobs.filter(item => !jobsById.has(item.id)) ?? []
    if (existingCatalog.length + newCatalog.length > 1000
      || localCrm.clients.length + newClients.length > crmLimits.clients
      || localCrm.jobs.length + newJobs.length > crmLimits.jobs) throw new Error('backup-size')
    const addToCrm = newClients.length > 0 || newJobs.length > 0
    const restoreProfile = !workspace?.preferredPresentation && settings.preferredPresentation
    const divergent = <T>(incoming: readonly T[], localById: Map<string, T>, key: (item: T) => string) =>
      incoming.filter(item => {
        const local = localById.get(key(item))
        return local && JSON.stringify(local) !== JSON.stringify(item)
      }).length
    const existingCommercial = workspace?.commercial ?? initialCommercial
    const importedCommercial = settings.commercial
    const archivedFiles = new Map(documents.map(item => [item.id, item]))
    const sameHistory = (a: CommercialEvent, b: CommercialEvent) => JSON.stringify(a) === JSON.stringify(b)
    const commonHistory = importedCommercial && existingCommercial.events
      .slice(0, importedCommercial.events.length).every((item, index) => sameHistory(item, importedCommercial.events[index]))
    const canExtendHistory = !!importedCommercial && commonHistory && importedCommercial.events.length > existingCommercial.events.length
      && importedCommercial.events.every(event => {
        const local = documentById.get(event.documentId)
        const incoming = archivedFiles.get(event.documentId)
        return incoming && (!local || local.sha256 === incoming.sha256 && local.draftId === incoming.draftId)
      })
    const historyConflict = importedCommercial && importedCommercial.events.length > 0 && !canExtendHistory
      && (!commonHistory || importedCommercial.events.length > existingCommercial.events.length)
    const otherConflicts = divergent(importCrm?.clients ?? [], clientsById, item => item.id)
      + divergent(importCrm?.jobs ?? [], jobsById, item => item.id)
      + divergent(catalog, catalogById, item => item.id) + (historyConflict ? 1 : 0)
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
      ...newCatalog.map(item => catalogStore.add(item)),
      ...(addToCrm || restoreProfile || canExtendHistory ? [settingsStore.put({
        ...workspace,
        ...(restoreProfile ? { preferredPresentation: restoreProfile } : {}),
        ...(canExtendHistory ? { commercial: { revision: existingCommercial.revision + 1, events: importedCommercial.events } } : {}),
        ...(addToCrm ? { crm: {
          revision: localCrm.revision + 1,
          clients: [...localCrm.clients, ...newClients],
          jobs: [...localCrm.jobs, ...newJobs],
        } } : {}),
      }, 'workspace')] : []),
      tx.done,
    ])
    return {
      drafts: incomingDrafts.length,
      documents: incomingDocuments.length,
      skipped: drafts.length + documents.length - incomingDrafts.length - incomingDocuments.length - conflicts,
      conflicts: conflicts + otherConflicts,
      addedCatalog: newCatalog.length, addedClients: newClients.length, addedJobs: newJobs.length,
    }
  } catch (error) {
    try { tx.abort() } catch { /* The transaction may have already aborted. */ }
    await tx.done.catch(() => {})
    throw error
  }
}
