import { hundredths, newLine, type Unit, type WorkLine } from './quote.ts'

/** A personal, reusable price-list entry. Existing quote rows are always copies. */
export type CatalogItem = {
  id: string
  name: string
  unit: Unit
  /** Empty means that the user chooses the price in each quote. */
  price?: string
  archived?: boolean
}

export type CatalogInput = Omit<CatalogItem, 'id'> & { id?: string }

export function isCatalogItem(value: unknown): value is CatalogItem {
  if (!value || typeof value !== 'object') return false
  const item = value as Partial<CatalogItem>
  const keys = Object.keys(value)
  return keys.every(key => ['id', 'name', 'unit', 'price', 'archived'].includes(key)) &&
    typeof item.id === 'string' && item.id.length > 0 && item.id.length <= 128 &&
    typeof item.name === 'string' && item.name.trim().length > 0 && item.name.length <= 120 &&
    (item.archived === undefined || typeof item.archived === 'boolean') &&
    (item.unit === 'fixed' || item.unit === 'sqm' || item.unit === 'hour') &&
    (item.price === undefined || (typeof item.price === 'string' && item.price.length <= 9 && (!item.price.trim() || hundredths(item.price) !== null)))
}

export function normalizeCatalogItem(input: CatalogInput): CatalogItem {
  return {
    id: input.id || crypto.randomUUID(),
    name: input.name.trim(),
    unit: input.unit,
    price: input.price?.trim() ?? '',
  }
}

/** Make an independent quote-line snapshot; later catalog edits cannot mutate it. */
export function copyCatalogItemToWorkLine(item: CatalogItem): WorkLine {
  return { ...newLine(), label: item.name, price: item.price ?? '', unit: item.unit,
    ...(item.unit === 'fixed' ? {} : { quantity: '' }) }
}
