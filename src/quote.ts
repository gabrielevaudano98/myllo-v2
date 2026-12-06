export type Mode = 'flat' | 'room'
export type Line = { id: string; label: string; price: string }
export type MeasuredLine = Line & { area: string }
export type Room = { id: string; name: string; lines: MeasuredLine[] }
export type Draft = {
  id: string
  revision: number
  updatedAt: number
  mode: Mode
  title: string
  client: string
  flat: Line[]
  rooms: Room[]
}

export const newLine = (): Line => ({ id: crypto.randomUUID(), label: '', price: '' })
export const newRoom = (): Room => ({
  id: crypto.randomUUID(),
  name: '',
  lines: [{ ...newLine(), area: '' }],
})

export function newDraft(mode: Mode): Draft {
  return {
    id: crypto.randomUUID(), revision: 0, updatedAt: 0,
    mode, title: '', client: '',
    flat: mode === 'flat' ? [newLine()] : [],
    rooms: mode === 'room' ? [newRoom()] : [],
  }
}

const currency = new Intl.NumberFormat('it-IT', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
export const euro = (value: number) => `€ ${currency.format(value / 100)}`
export const displayTitle = (draft: Draft) => draft.title.trim() || 'Preventivo senza titolo'

export function hundredths(raw: string): number | null {
  const match = /^(\d{1,6})(?:[,.](\d{1,2}))?$/.exec(raw.trim())
  if (!match) return null
  return Number(match[1]) * 100 + Number((match[2] ?? '').padEnd(2, '0'))
}

export function estimate(draft: Draft) {
  function row(line: Line, room?: Room, area?: string) {
    const rate = hundredths(line.price)
    const quantity = area === undefined ? null : hundredths(area)
    const amount = !room ? rate : (quantity !== null && quantity > 0 && rate !== null)
      ? Number((BigInt(rate) * BigInt(quantity) + 50n) / 100n)
      : null
    return { line, room, area, amount }
  }
  const rows = [
    ...draft.flat.map(line => row(line)),
    ...draft.rooms.flatMap(room => room.lines.map(line => row(line, room, line.area))),
  ].filter(({ line, area }) => [line.label, line.price, area].some(value => value?.trim()))

  let total = 0
  let ready = 0
  for (const { amount } of rows) {
    if (amount === null) continue
    total += amount
    ready++
  }
  return { rows, total, ready, overflow: !Number.isSafeInteger(total) }
}

export function previewProblem(draft: Draft) {
  if (!draft.title.trim()) return { message: 'Inserisci il titolo del lavoro.', field: 'title' }
  const { rows, overflow } = estimate(draft)
  if (overflow) return { message: 'Il totale supera l’importo supportato.', field: 'works' }
  if (!rows.length) return { message: 'Aggiungi almeno una lavorazione.', field: 'works' }
  for (const { line, room, area, amount } of rows) {
    if (room && !room.name.trim()) return { message: 'Dai un nome all’ambiente.', field: `room-${room.id}` }
    if (!line.label.trim()) return { message: 'Dai un nome alla lavorazione.', field: `name-${line.id}` }
    if (area !== undefined && (hundredths(area) ?? 0) <= 0) {
      return { message: 'Inserisci una superficie maggiore di zero con al massimo due decimali.', field: `area-${line.id}` }
    }
    if (amount === null) return { message: 'Inserisci un prezzo valido con al massimo due decimali.', field: `price-${line.id}` }
  }
  return null
}
