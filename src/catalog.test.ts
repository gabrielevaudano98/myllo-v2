import { test } from 'node:test'
import assert from 'node:assert/strict'
import { copyCatalogItemToWorkLine, isCatalogItem, normalizeCatalogItem } from './catalog.ts'

test('normalizes personal catalog entries and validates persisted input', () => {
  const item = normalizeCatalogItem({ id: 'paint', name: '  Tinteggiatura  ', unit: 'sqm', price: '12,50' })
  assert.deepEqual(item, { id: 'paint', name: 'Tinteggiatura', unit: 'sqm', price: '12,50' })
  assert.equal(isCatalogItem(item), true)
  assert.equal(isCatalogItem({ ...item, unit: 'litre' }), false)
  assert.equal(isCatalogItem({ ...item, name: ' ' }), false)
  assert.equal(isCatalogItem({ ...item, price: '1,005' }), false)
  assert.equal(isCatalogItem({ ...item, other: 'ignored' }), false)
  assert.equal(isCatalogItem({ ...item, name: 'x'.repeat(121) }), false)
})

test('copies a catalog row into an independent quote snapshot', () => {
  const item = { id: 'ceiling', name: 'Soffitto', unit: 'sqm' as const, price: '8,50' }
  const line = copyCatalogItemToWorkLine(item)
  assert.notEqual(line.id, item.id)
  assert.deepEqual({ label: line.label, unit: line.unit, price: line.price, quantity: line.quantity }, {
    label: 'Soffitto', unit: 'sqm', price: '8,50', quantity: '',
  })
  item.name = 'Edited catalog name'
  item.price = '10'
  assert.equal(line.label, 'Soffitto')
  assert.equal(line.price, '8,50')
})

test('fixed price entry preserves optional price without a quantity field', () => {
  const line = copyCatalogItemToWorkLine({ id: 'fixed', name: 'Protezione', unit: 'fixed' })
  assert.equal(line.unit, 'fixed')
  assert.equal(line.price, '')
  assert.equal(line.quantity, undefined)
})
