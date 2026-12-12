export type Mode = 'flat' | 'room'
export type Unit = 'fixed' | 'sqm' | 'hour'
export type Line = { id: string; label: string; price: string }
export type WorkLine = Line & { unit?: Unit; quantity?: string; quantitySource?: 'external' }
export type Surface = 'walls' | 'ceiling'
export type AreaSource = { surface: Surface } | { replaces: string }
export type Opening = { id: string; width: string; height: string }
export type RoomMeasures = { length: string; width: string; height: string; openings: Opening[] }
export type MeasuredLine = Line & { area: string; source?: AreaSource }
export type Room = { id: string; name: string; lines: MeasuredLine[]; measures?: RoomMeasures }
export type Presentation = {
  style: 'essential' | 'band'
  showMeasures: boolean
  showRowAmounts: boolean
}
export const defaultPresentation: Presentation = { style: 'essential', showMeasures: true, showRowAmounts: true }

export type Draft = {
  id: string
  revision: number
  updatedAt: number
  mode: Mode
  title: string
  client: string
  jobId?: string
  externalArea?: string
  presentation?: Presentation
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
export const calculationVersion = 4 as const
export const displayTitle = (draft: Draft) => draft.title.trim() || 'Preventivo senza titolo'

export function hundredths(raw: string): number | null {
  const match = /^(\d{1,6})(?:[,.](\d{1,2}))?$/.exec(raw.trim())
  if (!match) return null
  return Number(match[1]) * 100 + Number((match[2] ?? '').padEnd(2, '0'))
}

export const blankMeasures = (): RoomMeasures => ({ length: '', width: '', height: '', openings: [] })

function positiveMeasure(raw: string): bigint | null {
  const value = hundredths(raw)
  return value !== null && value > 0 ? BigInt(value) : null
}

// Dimensions are centimetres. Round surface once, after subtracting the openings.
export function roomSurfaces(measures?: RoomMeasures): Record<Surface, number | null> {
  const length = positiveMeasure(measures?.length ?? '')
  const width = positiveMeasure(measures?.width ?? '')
  const height = positiveMeasure(measures?.height ?? '')
  const area = (squareCentimetres: bigint) => {
    const rounded = (squareCentimetres + 50n) / 100n
    return rounded > 0n && rounded <= 99_999_999n ? Number(rounded) : null
  }
  if (length === null || width === null) return { walls: null, ceiling: null }
  const ceiling = area(length * width)
  if (height === null) return { walls: null, ceiling }
  let netWalls = 2n * (length + width) * height
  for (const opening of measures?.openings ?? []) {
    const openingWidth = positiveMeasure(opening.width)
    const openingHeight = positiveMeasure(opening.height)
    if (openingWidth === null || openingHeight === null) return { walls: null, ceiling }
    netWalls -= openingWidth * openingHeight
  }
  return { walls: area(netWalls), ceiling }
}

function measuredRows(room: Room) {
  const surfaces = roomSurfaces(room.measures)
  const linesById = new Map(room.lines.map(line => [line.id, line]))
  const replacedById = new Map<string, number | null>()
  for (const { source, area: rawArea } of room.lines) {
    if (!source || !('replaces' in source)) continue
    const area = hundredths(rawArea)
    const previous = replacedById.get(source.replaces)
    const counted = previous === undefined ? 0 : previous
    replacedById.set(source.replaces, area && counted !== null ? counted + area : null)
  }

  return room.lines.map(line => {
    const source = line.source
    if (!source) {
      const area = hundredths(line.area)
      return { line, quantity: area && area > 0 ? area : null }
    }

    const targetId = 'replaces' in source ? source.replaces : line.id
    const target = linesById.get(targetId)
    if (!target?.source || !('surface' in target.source)) return { line, quantity: null }
    const surfaceArea = surfaces[target.source.surface]
    const deducted = replacedById.get(targetId)
    const replaced = deducted === undefined ? 0 : deducted
    if (surfaceArea === null || replaced === null || replaced > surfaceArea) return { line, quantity: null }
    const quantity = 'replaces' in source ? hundredths(line.area) : surfaceArea - replaced
    return { line, quantity }
  })
}

export function estimate(draft: Draft) {
  function row(line: Line, unit: Unit, quantity: number | null, room?: Room, external = false) {
    const rate = hundredths(line.price)
    const amount = quantity !== null && rate !== null
      ? Number((BigInt(rate) * BigInt(quantity) + 50n) / 100n)
      : null
    return { line, room, unit, quantity, validQuantity: quantity !== null, external, rate, amount }
  }
  const rows = [
    ...draft.flat.filter(line => line.quantitySource || [line.label, line.price,
      line.unit && line.unit !== 'fixed' ? line.quantity : ''].some(value => value?.trim()))
      .map(line => {
        const unit = line.unit ?? 'fixed'
        const external = unit === 'sqm' && line.quantitySource === 'external'
        const measured = hundredths(external ? draft.externalArea ?? '' : line.quantity ?? '')
        return row(line, unit, unit === 'fixed' ? 100 : external && !measured ? null : measured, undefined, external)
      }),
    ...draft.rooms.flatMap(room => measuredRows(room)
      .filter(({ line }) => line.source || [line.label, line.price, line.area].some(value => value.trim()))
      .map(({ line, quantity }) => row(line, 'sqm', quantity, room))),
  ]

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
  for (const { line, room, validQuantity, rate, external } of rows) {
    if (room && !room.name.trim()) return { message: 'Dai un nome all’ambiente.', field: `room-${room.id}` }
    if (!line.label.trim()) return { message: 'Dai un nome alla lavorazione.', field: `name-${line.id}` }
    if (!validQuantity && room) {
      const source = room.lines.find(entry => entry.id === line.id)?.source
      if (source) return {
        message: 'Controlla le misure e le aperture dell’ambiente. Le finiture devono rientrare nella superficie collegata.',
        field: `source-${line.id}`,
      }
      return { message: 'Inserisci una superficie maggiore di zero con al massimo due decimali.', field: `area-${line.id}` }
    }
    if (!validQuantity && external) return { message: 'Inserisci la superficie esterna condivisa in m².', field: 'external-area' }
    if (!validQuantity) return { message: 'Inserisci una quantità con al massimo due decimali.', field: `quantity-${line.id}` }
    if (rate === null) return { message: 'Inserisci un prezzo valido con al massimo due decimali.', field: `price-${line.id}` }
  }
  if (invalidDiscount) return { message: 'Inserisci uno sconto valido che non superi il subtotale.', field: 'discount' }
  return null
}
