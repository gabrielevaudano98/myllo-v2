/** Append-only record of quote handoffs and customer decisions. */
export const commercialChannels = {
  whatsapp: 'WhatsApp',
  email: 'Email',
  phone: 'Telefono',
  in_person: 'Di persona',
  other: 'Altro',
} as const

export type CommercialChannel = keyof typeof commercialChannels
export type CommercialOutcome = 'accepted' | 'rejected'
export type CommercialEventBase = {
  id: string
  draftId: string
  documentId: string
  /** Civil date the action happened, YYYY-MM-DD. */
  occurredOn: string
  /** UTC instant when this entry was recorded; controls log order. */
  recordedAt: number
  /** Recorded for every action as the source/channel of the information. */
  channel: CommercialChannel
  note?: string
}
export type CommercialSentEvent = CommercialEventBase & {
  type: 'sent'
  replacesDocumentId?: string
}
export type CommercialDecisionEvent = CommercialEventBase & { type: CommercialOutcome }
export type CommercialCorrectionEvent = CommercialEventBase & {
  type: 'correction'
  correctedType: 'sent' | CommercialOutcome
  correctionOfEventId: string
}
export type CommercialEvent = CommercialSentEvent | CommercialDecisionEvent | CommercialCorrectionEvent
export type CommercialState = { revision: number; events: CommercialEvent[] }

export const initialCommercial: CommercialState = { revision: 0, events: [] }
export const commercialLimits = { events: 10_000, note: 1_000 } as const

export class CommercialEventError extends Error {
  constructor(message: string) { super(message); this.name = 'CommercialEventError' }
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasKeys(value: Record<string, unknown>, required: string[], optional: string[] = []) {
  return required.every(key => Object.hasOwn(value, key))
    && Object.keys(value).every(key => required.includes(key) || optional.includes(key))
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value)
}

function validTime(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 8_640_000_000_000_000
}

export function validCommercialDay(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const date = new Date(`${value}T00:00:00.000Z`)
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value && value >= '1900-01-01'
}

function validChannel(value: unknown): value is CommercialChannel {
  return typeof value === 'string' && Object.hasOwn(commercialChannels, value)
}

function validBase(value: Record<string, unknown>) {
  return validId(value.id) && validId(value.draftId) && validId(value.documentId)
    && validCommercialDay(value.occurredOn) && validTime(value.recordedAt)
    && (value.note === undefined || typeof value.note === 'string' && value.note.length <= commercialLimits.note)
}

export function isCommercialEvent(value: unknown): value is CommercialEvent {
  if (!record(value) || !validBase(value)) return false
  if (value.type === 'sent') {
    return hasKeys(value, ['id', 'draftId', 'documentId', 'occurredOn', 'recordedAt', 'type', 'channel'], ['note', 'replacesDocumentId'])
      && validChannel(value.channel) && (value.replacesDocumentId === undefined || validId(value.replacesDocumentId))
  }
  if (value.type === 'accepted' || value.type === 'rejected') {
    return hasKeys(value, ['id', 'draftId', 'documentId', 'occurredOn', 'recordedAt', 'type', 'channel'], ['note'])
      && validChannel(value.channel)
  }
  if (value.type !== 'correction' || !['sent', 'accepted', 'rejected'].includes(String(value.correctedType))) return false
  return hasKeys(value, ['id', 'draftId', 'documentId', 'occurredOn', 'recordedAt', 'type', 'channel', 'correctedType', 'correctionOfEventId'], ['note'])
    && validChannel(value.channel) && validId(value.correctionOfEventId)
}

function currentSendEvent(events: CommercialEvent[], draftId: string): CommercialSentEvent | undefined {
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index]
    if (event.type === 'sent' && event.draftId === draftId) return event
  }
}

function eventClass(event: CommercialEvent): 'sent' | 'outcome' {
  return event.type === 'sent' || event.type === 'correction' && event.correctedType === 'sent'
    ? 'sent' : 'outcome'
}

/** Strict parser used for backups and persisted state. References must resolve to earlier log entries. */
export function isCommercialState(value: unknown): value is CommercialState {
  if (!record(value) || !hasKeys(value, ['revision', 'events']) || !validTime(value.revision)
    || !Array.isArray(value.events) || value.events.length > commercialLimits.events) return false
  const events = value.events as unknown[]
  const seen = new Map<string, CommercialEvent>()
  const currentByDraft = new Map<string, CommercialSentEvent>()
  const sentDocumentIds = new Map<string, Set<string>>()
  let previousTime = 0
  for (const candidate of events) {
    if (!isCommercialEvent(candidate) || seen.has(candidate.id) || candidate.recordedAt < previousTime) return false
    const event = candidate
    if (event.type === 'sent') {
      const current = currentByDraft.get(event.draftId)
      if (current && event.documentId !== current.documentId) {
        if (event.replacesDocumentId !== current.documentId) return false
      } else if (event.replacesDocumentId !== undefined) return false
      currentByDraft.set(event.draftId, event)
      const documents = sentDocumentIds.get(event.draftId) ?? new Set<string>()
      documents.add(event.documentId)
      sentDocumentIds.set(event.draftId, documents)
    } else if (event.type === 'accepted' || event.type === 'rejected') {
      if (!sentDocumentIds.get(event.draftId)?.has(event.documentId)) return false
    } else if (event.type === 'correction') {
      const target = seen.get(event.correctionOfEventId)
      if (!target || target.draftId !== event.draftId || target.documentId !== event.documentId || eventClass(event) !== eventClass(target)) return false
    }
    seen.set(event.id, event)
    previousTime = event.recordedAt
  }
  return true
}

export function currentSentDocument(state: CommercialState, draftId: string): string | undefined {
  return currentSendEvent(state.events, draftId)?.documentId
}

/** Latest explicit customer response for one issued PDF, including corrections to that response. */
export function commercialOutcome(state: CommercialState, documentId: string): CommercialOutcome | null {
  let outcome: CommercialOutcome | null = null
  for (const event of state.events) {
    if (event.documentId !== documentId) continue
    if (event.type === 'accepted' || event.type === 'rejected') outcome = event.type
    else if (event.type === 'correction' && (event.correctedType === 'accepted' || event.correctedType === 'rejected')) outcome = event.correctedType
  }
  return outcome
}

function canonicalEvent(event: CommercialEvent): string {
  return JSON.stringify({
    id: event.id, draftId: event.draftId, documentId: event.documentId,
    occurredOn: event.occurredOn, recordedAt: event.recordedAt, type: event.type,
    channel: event.channel,
    ...(event.type === 'correction' ? { correctedType: event.correctedType, correctionOfEventId: event.correctionOfEventId } : {}),
    ...(event.note === undefined ? {} : { note: event.note }),
    ...(event.type === 'sent' && event.replacesDocumentId !== undefined ? { replacesDocumentId: event.replacesDocumentId } : {}),
  })
}

/** Append an event. Repeating an identical ID is a no-op; conflicting reuse is rejected. */
export function appendCommercialEvent(
  state: CommercialState,
  input: CommercialEvent,
  options: { replaceCurrent?: boolean } = {},
): CommercialState {
  if (!isCommercialState(state) || !isCommercialEvent(input)) throw new CommercialEventError('La cronologia commerciale contiene dati non validi.')
  const duplicate = state.events.find(event => event.id === input.id)
  if (duplicate) {
    const comparableInput = input.type === 'sent' && input.replacesDocumentId === undefined && duplicate.type === 'sent'
      ? { ...input, replacesDocumentId: duplicate.replacesDocumentId } : input
    if (canonicalEvent(duplicate) === canonicalEvent(comparableInput)) return state
    throw new CommercialEventError('Questo identificativo evento è già associato a dati diversi.')
  }
  const last = state.events.at(-1)
  if (last && input.recordedAt < last.recordedAt) throw new CommercialEventError('Registra gli eventi in ordine cronologico.')
  let event = input
  if (input.type === 'sent') {
    const current = currentSendEvent(state.events, input.draftId)
    if (current && input.documentId !== current.documentId && !options.replaceCurrent) throw new CommercialEventError('Conferma la sostituzione del preventivo inviato in precedenza.')
    if (current && input.documentId !== current.documentId) event = { ...input, replacesDocumentId: current.documentId }
    else if (current && input.replacesDocumentId !== undefined) throw new CommercialEventError('Lo stesso preventivo non può sostituire sé stesso.')
    else if (input.replacesDocumentId !== undefined) throw new CommercialEventError('Non c’è un preventivo inviato da sostituire.')
  }
  const next = { ...state, events: [...state.events, event] }
  if (!isCommercialState(next)) throw new CommercialEventError('L’evento non è coerente con la cronologia del preventivo.')
  return next
}
