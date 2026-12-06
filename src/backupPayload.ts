import { isCommercialState, type CommercialState } from './commercial.ts'
import { isCatalogItem, type CatalogItem } from './catalog.ts'
import { isCrmState, type CrmState } from './crm.ts'
import type { ArchivedDocument } from './documents'
import type { Draft, MeasuredLine, Presentation, Room, RoomMeasures, WorkLine } from './quote'

const FORMAT = 'myllo-local-backup'
const CURRENT_VERSION = 3
const MAX_JSON_BYTES = 10 * 1024 * 1024
const MAX_DRAFTS = 1000
const MAX_DOCUMENTS = 500
const MAX_ROWS = 5000
const MAX_PDF_BYTES = 8 * 1024 * 1024
const MAX_TEXT = 100_000

type PortableDocument = Omit<ArchivedDocument, 'pdf'> & { pdfBase64: string }
type BackupSettings = { crm?: CrmState; preferredPresentation?: Presentation; commercial?: CommercialState }
export type LocalBackup = { drafts: Draft[]; documents: ArchivedDocument[]; catalog?: CatalogItem[]; settings?: BackupSettings }

export class BackupPayloadError extends Error {
  constructor() {
    super('Il contenuto del backup non è valido o supera i limiti consentiti.')
    this.name = 'BackupPayloadError'
  }
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function keys(value: Record<string, unknown>, required: string[], optional: string[] = []) {
  const actual = Object.keys(value)
  return required.every(key => Object.hasOwn(value, key))
    && actual.every(key => required.includes(key) || optional.includes(key))
}

function string(value: unknown, limit = MAX_TEXT): value is string {
  return typeof value === 'string' && value.length <= limit
}

function id(value: unknown): value is string {
  return string(value, 256) && value.length > 0
}

function integer(value: unknown, minimum = 0, maximum = Number.MAX_SAFE_INTEGER): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum && value <= maximum
}

function validLine(value: unknown): value is WorkLine | MeasuredLine {
  if (!object(value) || !id(value.id) || !string(value.label, 120) || !string(value.price, 32)) return false
  if (Object.hasOwn(value, 'area')) {
    if (!keys(value, ['id', 'label', 'price', 'area'], ['source']) || !string(value.area, 32)) return false
    if (value.source === undefined) return true
    if (!object(value.source)) return false
    if (keys(value.source, ['surface']) && (value.source.surface === 'walls' || value.source.surface === 'ceiling')) return true
    return keys(value.source, ['replaces']) && id(value.source.replaces)
  }
  return keys(value, ['id', 'label', 'price'], ['unit', 'quantity', 'quantitySource'])
    && (value.unit === undefined || ['fixed', 'sqm', 'hour'].includes(String(value.unit)))
    && (value.quantity === undefined || string(value.quantity, 32))
    && (value.quantitySource === undefined || value.quantitySource === 'external' && value.unit === 'sqm')
}

function validMeasures(value: unknown): value is RoomMeasures {
  return object(value) && keys(value, ['length', 'width', 'height', 'openings'])
    && string(value.length, 32) && string(value.width, 32) && string(value.height, 32)
    && Array.isArray(value.openings) && value.openings.length <= 100
    && value.openings.every(opening => object(opening)
      && keys(opening, ['id', 'width', 'height'])
      && id(opening.id) && string(opening.width, 32) && string(opening.height, 32))
}

function validRoom(value: unknown): value is Room {
  return object(value)
    && keys(value, ['id', 'name', 'lines'], ['measures'])
    && id(value.id) && string(value.name, 120)
    && Array.isArray(value.lines) && value.lines.length <= MAX_ROWS
    && value.lines.every(validLine) && value.lines.every(line => Object.hasOwn(line, 'area'))
    && (value.measures === undefined || validMeasures(value.measures))
}

function validPresentation(value: unknown): value is Presentation {
  return object(value) && keys(value, ['style', 'showMeasures', 'showRowAmounts'])
    && (value.style === 'essential' || value.style === 'band')
    && typeof value.showMeasures === 'boolean'
    && typeof value.showRowAmounts === 'boolean'
}

function validDraft(value: unknown): value is Draft {
  if (!object(value)
    || !keys(value, ['id', 'revision', 'updatedAt', 'mode', 'title', 'client', 'flat', 'rooms'], ['presentation', 'discount', 'jobId', 'externalArea'])
    || !id(value.id) || !integer(value.revision) || !integer(value.updatedAt)
    || value.updatedAt > Date.now() + 365 * 24 * 60 * 60 * 1000
    || (value.mode !== 'flat' && value.mode !== 'room')
    || !string(value.title, 160) || !string(value.client, 120)
    || !Array.isArray(value.flat) || !Array.isArray(value.rooms)
    || value.flat.length > MAX_ROWS || value.rooms.length > MAX_ROWS
    || !value.flat.every(validLine) || value.flat.some(line => Object.hasOwn(line, 'area'))
    || !value.rooms.every(validRoom)
    || value.rooms.reduce((count, room) => count + room.lines.length, value.flat.length) > MAX_ROWS) return false
  if (value.jobId !== undefined && !id(value.jobId)) return false
  if (value.externalArea !== undefined && !string(value.externalArea, 32)) return false
  if (value.discount !== undefined && !string(value.discount, 32)) return false
  if (value.presentation !== undefined && !validPresentation(value.presentation)) return false

  // IDs are used as keys during draft reconstruction. Reject collisions and
  // dangling finish references before any draft can reach the repository.
  const ids = new Set<string>([value.id])
  const addId = (candidate: string) => {
    if (ids.has(candidate)) return false
    ids.add(candidate)
    return true
  }
  for (const line of value.flat) if (!addId(line.id)) return false
  for (const room of value.rooms) {
    if (!addId(room.id)) return false
    for (const opening of room.measures?.openings ?? []) if (!addId(opening.id)) return false
    const lines = new Map(room.lines.map(line => [line.id, line]))
    for (const line of room.lines) {
      if (!addId(line.id)) return false
      if (line.source && 'replaces' in line.source) {
        const target = lines.get(line.source.replaces)
        if (!target?.source || !('surface' in target.source)) return false
      }
    }
  }
  return true
}

function validSnapshot(value: unknown) {
  return object(value)
    && keys(value, ['reference', 'title', 'client', 'issuedAt', 'style', 'rows', 'total'], ['subtotal', 'discount'])
    && string(value.reference, 256) && value.reference.length > 0
    && string(value.title, 160) && value.title.length > 0
    && string(value.client, 120)
    && integer(value.issuedAt) && value.issuedAt <= Date.now() + 365 * 24 * 60 * 60 * 1000
    && (value.style === 'essential' || value.style === 'band')
    && Array.isArray(value.rows) && value.rows.length > 0 && value.rows.length <= MAX_ROWS
    && value.rows.every(row => object(row)
      && keys(row, ['description'], ['detail', 'amount'])
      && string(row.description, 1000)
      && (row.detail === undefined || string(row.detail, 1000))
      && (row.amount === undefined || string(row.amount, 100)))
    && string(value.total, 100)
    && (value.subtotal === undefined || string(value.subtotal, 100))
    && (value.discount === undefined || string(value.discount, 100))
}

function validDocument(value: unknown): value is PortableDocument {
  return object(value)
    && keys(value, ['id', 'draftId', 'draftRevision', 'calculationVersion', 'rendererVersion', 'sha256', 'snapshot', 'pdfBase64'])
    && id(value.id) && id(value.draftId)
    && integer(value.draftRevision)
    && integer(value.calculationVersion, 1, 100)
    && integer(value.rendererVersion, 1, 100)
    && typeof value.sha256 === 'string' && /^[a-f0-9]{64}$/.test(value.sha256)
    && validSnapshot(value.snapshot)
    && typeof value.pdfBase64 === 'string'
}

function decodePdf(value: string) {
  if (value.length > Math.ceil(MAX_PDF_BYTES / 3) * 4
    || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    throw new BackupPayloadError()
  }
  let binary: string
  try { binary = atob(value) } catch { throw new BackupPayloadError() }
  if (!binary.length || binary.length > MAX_PDF_BYTES || !binary.startsWith('%PDF-') || !binary.includes('%%EOF')) {
    throw new BackupPayloadError()
  }
  return Uint8Array.from(binary, character => character.charCodeAt(0))
}

async function sha256(bytes: Uint8Array) {
  const copy = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
  const hash = await crypto.subtle.digest('SHA-256', copy)
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('')
}

function validBackupSettings(value: unknown, version: number): value is BackupSettings {
  return object(value) && keys(value, [], version >= 3 ? ['crm', 'preferredPresentation', 'commercial'] : ['crm', 'preferredPresentation'])
    && (value.commercial === undefined || isCommercialState(value.commercial))
    && (value.crm === undefined || isCrmState(value.crm))
    && (value.preferredPresentation === undefined || validPresentation(value.preferredPresentation))
}

export async function parseLocalBackup(value: string): Promise<LocalBackup> {
  if (typeof value !== 'string' || new TextEncoder().encode(value).byteLength > MAX_JSON_BYTES) throw new BackupPayloadError()
  let parsed: unknown
  try { parsed = JSON.parse(value) } catch { throw new BackupPayloadError() }
  if (!object(parsed)
    || !keys(parsed, ['format', 'version', 'drafts', 'documents'], (parsed.version === CURRENT_VERSION || parsed.version === 2)
      ? ['exportedAt', 'catalog', 'settings'] : ['exportedAt'])
    || parsed.format !== FORMAT || (parsed.version !== 1 && parsed.version !== 2 && parsed.version !== CURRENT_VERSION)
    || (parsed.exportedAt !== undefined && (!integer(parsed.exportedAt) || parsed.exportedAt > Date.now() + 365 * 24 * 60 * 60 * 1000))
    || !Array.isArray(parsed.drafts) || parsed.drafts.length > MAX_DRAFTS
    || !Array.isArray(parsed.documents) || parsed.documents.length > MAX_DOCUMENTS
    || !parsed.drafts.every(validDraft) || !parsed.documents.every(validDocument)
    || (parsed.catalog !== undefined && (!Array.isArray(parsed.catalog) || parsed.catalog.length > 1000
      || !parsed.catalog.every(isCatalogItem) || new Set(parsed.catalog.map(item => item.id)).size !== parsed.catalog.length))
    || (parsed.settings !== undefined && !validBackupSettings(parsed.settings, parsed.version))) throw new BackupPayloadError()

  const draftIds = new Set((parsed.drafts as Draft[]).map(draft => draft.id))
  const documentIds = new Set<string>()
  const documents: ArchivedDocument[] = []
  let totalPdfBytes = 0
  for (const candidate of parsed.documents as PortableDocument[]) {
    if (documentIds.has(candidate.id) || !draftIds.has(candidate.draftId)) throw new BackupPayloadError()
    documentIds.add(candidate.id)
    const bytes = decodePdf(candidate.pdfBase64)
    totalPdfBytes += bytes.byteLength
    if (totalPdfBytes > MAX_PDF_BYTES || await sha256(bytes) !== candidate.sha256) throw new BackupPayloadError()
    const { pdfBase64, ...metadata } = candidate
    documents.push({ ...metadata, pdf: new Blob([bytes], { type: 'application/pdf' }) })
  }
  if (draftIds.size !== parsed.drafts.length) throw new BackupPayloadError()
  const settings = parsed.settings as BackupSettings | undefined
  if (settings?.commercial) {
    const documentsById = new Map(documents.map(item => [item.id, item]))
    if (!settings.commercial.events.every(event => documentsById.get(event.documentId)?.draftId === event.draftId)) {
      throw new BackupPayloadError()
    }
  }
  return { drafts: parsed.drafts as Draft[], documents,
    catalog: parsed.catalog as CatalogItem[] | undefined, settings }
}
