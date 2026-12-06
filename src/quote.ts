export type Mode = 'flat' | 'room'
export type Unit = 'fixed' | 'sqm' | 'hour'
export type Line = { id: string; label: string; price: string }
export type WorkLine = Line & { unit?: Unit; quantity?: string }
export type MeasuredLine = Line & { area: string }
export type Room = { id: string; name: string; lines: MeasuredLine[] }
export type Draft = {
  id: string
  revision: number
  updatedAt: number
  mode: Mode
  title: string
  client: string
  discount?: string
  flat: WorkLine[]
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

const wholeFormat = new Intl.NumberFormat('it-IT')
const quantityFormat = new Intl.NumberFormat('it-IT', { maximumFractionDigits: 2 })
export const quantityText = (value: number) => quantityFormat.format(value / 100)
export const euro = (value: number) => {
  const cents = BigInt(value)
  return `€ ${wholeFormat.format(cents / 100n)},${String(cents % 100n).padStart(2, '0')}`
}
export const calculationVersion = 2 as const
export const displayTitle = (draft: Draft) => draft.title.trim() || 'Preventivo senza titolo'

export function hundredths(raw: string): number | null {
  const match = /^(\d{1,6})(?:[,.](\d{1,2}))?$/.exec(raw.trim())
  if (!match) return null
  return Number(match[1]) * 100 + Number((match[2] ?? '').padEnd(2, '0'))
}

export function estimate(draft: Draft) {
  function row(line: Line, unit: Unit, rawQuantity: string, room?: Room) {
    const rate = hundredths(line.price)
    const quantity = unit === 'fixed' ? 100 : hundredths(rawQuantity)
    const validQuantity = quantity !== null && (!room || quantity > 0)
    const amount = validQuantity && rate !== null
      ? Number((BigInt(rate) * BigInt(quantity) + 50n) / 100n)
      : null
    return { line, room, unit, quantity, rawQuantity, validQuantity, rate, amount }
  }
  const rows = [
    ...draft.flat.map(line => row(line, line.unit ?? 'fixed', line.unit && line.unit !== 'fixed' ? line.quantity ?? '' : '')),
    ...draft.rooms.flatMap(room => room.lines.map(line => row(line, 'sqm', line.area, room))),
  ].filter(({ line, rawQuantity }) => [line.label, line.price, rawQuantity].some(value => value.trim()))

  let sum = 0n
  let ready = 0
  for (const { amount } of rows) {
    if (amount === null) continue
    sum += BigInt(amount)
    ready++
  }
  const rawDiscount = draft.discount?.trim()
  const requested = rawDiscount ? hundredths(rawDiscount) : 0
  const overflow = sum > BigInt(Number.MAX_SAFE_INTEGER)
  const subtotal = overflow ? null : Number(sum)
  const invalidDiscount = requested === null || (subtotal !== null && ready === rows.length && rows.length > 0 && requested > subtotal)
  const discount = requested !== null && subtotal !== null && requested <= subtotal ? requested : 0
  const total = subtotal === null || invalidDiscount ? null : subtotal - discount
  return { version: calculationVersion, rows, subtotal, discount, total, ready, overflow, invalidDiscount }
}

export function previewProblem(draft: Draft) {
  if (!draft.title.trim()) return { message: 'Inserisci il titolo del lavoro.', field: 'title' }
  const { rows, overflow, invalidDiscount } = estimate(draft)
  if (overflow) return { message: 'Il totale supera l’importo supportato.', field: 'works' }
  if (!rows.length) return { message: 'Aggiungi almeno una lavorazione.', field: 'works' }
  for (const { line, room, validQuantity, rate } of rows) {
    if (room && !room.name.trim()) return { message: 'Dai un nome all’ambiente.', field: `room-${room.id}` }
    if (!line.label.trim()) return { message: 'Dai un nome alla lavorazione.', field: `name-${line.id}` }
    if (!validQuantity) return room
      ? { message: 'Inserisci una superficie maggiore di zero con al massimo due decimali.', field: `area-${line.id}` }
      : { message: 'Inserisci una quantità con al massimo due decimali.', field: `quantity-${line.id}` }
    if (rate === null) return { message: 'Inserisci un prezzo valido con al massimo due decimali.', field: `price-${line.id}` }
  }
  if (invalidDiscount) return { message: 'Inserisci uno sconto valido che non superi il subtotale.', field: 'discount' }
  return null
}
