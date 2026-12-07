export type IssuedPdfSnapshot = {
  reference: string
  title: string
  client: string
  issuedAt: number
  style: 'essential' | 'band'
  rows: { description: string; detail?: string; amount?: string }[]
  subtotal?: string
  discount?: string
  total: string
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function keys(value: Record<string, unknown>, required: string[], optional: string[]) {
  return required.every(key => Object.hasOwn(value, key))
    && Object.keys(value).every(key => required.includes(key) || optional.includes(key))
}

function string(value: unknown, limit: number): value is string {
  return typeof value === 'string' && value.length <= limit
}

export function isIssuedPdfSnapshot(value: unknown): value is IssuedPdfSnapshot {
  return object(value)
    && keys(value, ['reference', 'title', 'client', 'issuedAt', 'style', 'rows', 'total'], ['subtotal', 'discount'])
    && string(value.reference, 256) && value.reference.length > 0
    && string(value.title, 160) && value.title.length > 0
    && string(value.client, 120)
    && typeof value.issuedAt === 'number' && Number.isSafeInteger(value.issuedAt) && value.issuedAt >= 0 && value.issuedAt <= Date.now() + 365 * 24 * 60 * 60 * 1000
    && (value.style === 'essential' || value.style === 'band')
    && Array.isArray(value.rows) && value.rows.length > 0 && value.rows.length <= 5000
    && value.rows.every(row => object(row)
      && keys(row, ['description'], ['detail', 'amount'])
      && string(row.description, 1000)
      && (row.detail === undefined || string(row.detail, 1000))
      && (row.amount === undefined || string(row.amount, 100)))
    && string(value.total, 100)
    && (value.subtotal === undefined || string(value.subtotal, 100))
    && (value.discount === undefined || string(value.discount, 100))
}
