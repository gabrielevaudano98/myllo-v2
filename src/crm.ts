export type CrmClient = { id: string; name: string; phone: string; email: string }

export const crmChannels = {
  none: 'Da indicare',
  phone: 'Telefono',
  whatsapp: 'WhatsApp',
  email: 'Email',
  other: 'Altro',
} as const

export type CrmChannel = keyof typeof crmChannels

export type CrmRecall = { text: string; dueOn: string; completedAt?: number; documentId?: string }
export type CrmJob = {
  id: string
  clientId?: string
  title: string
  location: string
  notes: string
  channel: CrmChannel
  createdAt: number
  recall?: CrmRecall
}

export type CrmState = { revision: number; clients: CrmClient[]; jobs: CrmJob[] }

export const initialCrm: CrmState = { revision: 0, clients: [], jobs: [] }

export const crmLimits = {
  clients: 1_000,
  jobs: 3_000,
  name: 120,
  phone: 40,
  email: 254,
  title: 160,
  location: 160,
  notes: 1_000,
  recall: 160,
} as const

const italianDay = new Intl.DateTimeFormat('it-IT', {
  year: 'numeric', month: '2-digit', day: '2-digit', timeZone: 'Europe/Rome',
})

export function crmDay(now = new Date()): string {
  const values = Object.fromEntries(italianDay.formatToParts(now).map(part => [part.type, part.value]))
  return `${values.year}-${values.month}-${values.day}`
}

export function validRecallDay(day: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return false
  const parsed = new Date(`${day}T00:00:00Z`)
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === day && day >= '1900-01-01'
}

export function recallDayLabel(day: string): string {
  const [year, month, date] = day.split('-')
  return `${date}/${month}/${year}`
}

export function crmAgenda(jobs: CrmJob[], today: string) {
  const active = jobs.filter(job => job.recall?.dueOn && job.recall.completedAt === undefined)
  active.sort((a, b) => a.recall!.dueOn.localeCompare(b.recall!.dueOn) || a.createdAt - b.createdAt || a.id.localeCompare(b.id))
  return {
    overdue: active.filter(job => job.recall!.dueOn < today),
    today: active.filter(job => job.recall!.dueOn === today),
    upcoming: active.filter(job => job.recall!.dueOn > today),
  }
}

export function updateCrmJob(state: CrmState, job: CrmJob): CrmState {
  return { ...state, jobs: state.jobs.map(current => current.id === job.id ? job : current) }
}

export function completeCrmRecall(job: CrmJob, now = Date.now()): CrmJob {
  if (!job.recall || job.recall.completedAt !== undefined) return job
  return { ...job, recall: { ...job.recall, completedAt: now } }
}

export function crmContact(job: CrmJob, client?: CrmClient): { href: string; label: string } | undefined {
  if (!client) return undefined
  if (job.channel === 'phone' && /^[+\d\s().-]+$/.test(client.phone)) {
    const number = client.phone.replace(/[\s().-]/g, '')
    if (/^\+?\d{5,20}$/.test(number)) return { href: `tel:${number}`, label: 'Apri telefono' }
  }
  if (job.channel === 'email' && /^[A-Z0-9._+%-]+@[A-Z0-9.-]+\.[A-Z]{2,}$/i.test(client.email)) {
    return { href: `mailto:${encodeURIComponent(client.email).replace('%40', '@')}`, label: 'Apri email' }
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function keys(value: Record<string, unknown>, required: string[], optional: string[] = []) {
  return required.every(key => Object.hasOwn(value, key))
    && Object.keys(value).every(key => required.includes(key) || optional.includes(key))
}

function text(value: unknown, limit: number, required = false): value is string {
  return typeof value === 'string' && value.length <= limit && (!required || value.trim().length > 0)
}

function id(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value)
}

function timestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 8_640_000_000_000_000
}

function isClient(value: unknown): value is CrmClient {
  return record(value) && keys(value, ['id', 'name', 'phone', 'email'])
    && id(value.id) && text(value.name, crmLimits.name, true)
    && text(value.phone, crmLimits.phone) && text(value.email, crmLimits.email)
}

function isRecall(value: unknown): value is CrmRecall {
  return record(value) && keys(value, ['text', 'dueOn'], ['completedAt', 'documentId'])
    && text(value.text, crmLimits.recall, true)
    && typeof value.dueOn === 'string' && (value.dueOn === '' || validRecallDay(value.dueOn))
    && (value.completedAt === undefined || timestamp(value.completedAt))
    && (value.documentId === undefined || id(value.documentId))
}

function isJob(value: unknown): value is CrmJob {
  return record(value) && keys(value, ['id', 'title', 'location', 'notes', 'channel', 'createdAt'], ['clientId', 'recall'])
    && id(value.id) && (value.clientId === undefined || id(value.clientId))
    && text(value.title, crmLimits.title, true) && text(value.location, crmLimits.location) && text(value.notes, crmLimits.notes)
    && typeof value.channel === 'string' && Object.hasOwn(crmChannels, value.channel) && timestamp(value.createdAt)
    && (value.recall === undefined || isRecall(value.recall))
}

export function isCrmState(value: unknown): value is CrmState {
  if (!record(value) || !keys(value, ['revision', 'clients', 'jobs']) || !timestamp(value.revision)
    || !Array.isArray(value.clients) || value.clients.length > crmLimits.clients || !value.clients.every(isClient)
    || !Array.isArray(value.jobs) || value.jobs.length > crmLimits.jobs || !value.jobs.every(isJob)) return false
  const clientIds = new Set(value.clients.map(client => client.id))
  const jobIds = new Set(value.jobs.map(job => job.id))
  return clientIds.size === value.clients.length && jobIds.size === value.jobs.length
    && value.jobs.every(job => job.clientId === undefined || clientIds.has(job.clientId))
}
