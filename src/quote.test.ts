import { test } from 'node:test'
import assert from 'node:assert/strict'
import { estimate, hundredths, newDraft, newRoom, previewProblem, roomSurfaces } from './quote.ts'

test('interpreta importi con virgola, punto e zero senza arrotondare input illeggibili', () => {
  assert.equal(hundredths('12,50'), 1250)
  assert.equal(hundredths(' 1.5 '), 150)
  assert.equal(hundredths('0'), 0)
  for (const value of ['1,005', '1e3', '-10', '1.000,00', '']) assert.equal(hundredths(value), null)
})

test('somma voci a corpo e misurate con arrotondamento per riga', () => {
  const draft = newDraft('flat')
  draft.title = 'Ingresso'
  Object.assign(draft.flat[0], { label: 'Protezione', price: '10,50' })
  const room = newRoom()
  room.name = 'Ingresso'
  Object.assign(room.lines[0], { label: 'Finitura', price: '1,01', area: '0,50' })
  draft.rooms.push(room)
  draft.mode = 'room'
  assert.equal(estimate(draft).total, 1101)
  assert.equal(estimate(draft).ready, 2)
  assert.equal(previewProblem(draft), null)
})

test('ammette la bozza incompleta e segnala il campo che blocca l’anteprima', () => {
  const draft = newDraft('room')
  draft.title = 'Soggiorno'
  draft.rooms[0].name = 'Soggiorno'
  const [line] = draft.rooms[0].lines
  Object.assign(line, { label: 'Finitura', price: '8', area: '0' })
  assert.equal(estimate(draft).ready, 0)
  assert.equal(previewProblem(draft)?.field, `area-${line.id}`)
})

test('mantiene il preventivo a corpo da €350 salvato prima delle nuove unità', () => {
  const draft = { ...newDraft('flat'), title: 'Ritocchi', flat: [{ id: 'legacy', label: 'Lavoro', price: '350' }] }
  const result = estimate(draft)
  assert.equal(result.total, 35000)
  assert.equal(result.version, 4)
  assert.equal(previewProblem(draft), null)
})

test('somma voci esterne o generiche senza ambiente, incluso uno zero esplicito', () => {
  const draft = newDraft('flat')
  draft.title = 'Facciata'
  draft.flat = [
    { id: 'sqm', label: 'Facciata', unit: 'sqm', quantity: '12,5', price: '8' },
    { id: 'hour', label: 'Preparazione', unit: 'hour', quantity: '1,5', price: '32' },
    { id: 'zero', label: 'Controllo', unit: 'hour', quantity: '0', price: '32' },
    { id: 'free', label: 'Sopralluogo', unit: 'fixed', price: '0' },
  ]
  assert.deepEqual(estimate(draft).rows.map(row => row.amount), [10000, 4800, 0, 0])
  assert.equal(estimate(draft).total, 14800)
  assert.equal(previewProblem(draft), null)
  draft.flat[2].quantity = ''
  assert.equal(estimate(draft).rows[2].amount, null)
  assert.equal(previewProblem(draft)?.field, 'quantity-zero')
  draft.flat[2].quantity = '0'
  draft.flat[3].price = ''
  assert.equal(estimate(draft).rows[3].amount, null)
  assert.equal(previewProblem(draft)?.field, 'price-free')
})

test('ricostruisce i totali concordati usando le superfici già misurate', () => {
  const draft = newDraft('room')
  draft.title = 'Due ambienti'
  draft.discount = '20'
  draft.flat = [{ id: 'protect', label: 'Protezioni', price: '40' }]
  draft.rooms = [
    { id: 'a', name: 'Soggiorno', lines: [
      { id: 'aw', label: 'Pareti', area: '35,91', price: '8' },
      { id: 'ac', label: 'Soffitto', area: '12', price: '7' },
    ] },
    { id: 'b', name: 'Camera', lines: [
      { id: 'bw', label: 'Pareti', area: '32,40', price: '8' },
      { id: 'bc', label: 'Soffitto', area: '9', price: '7' },
    ] },
  ]
  assert.equal(estimate(draft).subtotal, 73348)
  assert.equal(estimate(draft).total, 71348)
  assert.equal(previewProblem(draft), null)
  draft.rooms.pop()
  draft.discount = '0'
  const [walls] = draft.rooms[0].lines
  const finish = { id: 'af', label: 'Finitura', area: '6', price: '25' }
  walls.area = '29,91'
  draft.rooms[0].lines.push(finish)
  assert.equal(estimate(draft).total, 51328)
  finish.area = '8'
  walls.area = '27,91'
  assert.equal(estimate(draft).total, 54728)
})

test('consente lo sconto al 100% e blocca valori superiori al subtotale o malformati', () => {
  const draft = newDraft('flat')
  draft.title = 'Ingresso'
  Object.assign(draft.flat[0], { label: 'Protezione', price: '25' })
  draft.discount = '25'
  assert.equal(estimate(draft).total, 0)
  assert.equal(previewProblem(draft), null)
  for (const discount of ['25,01', '-1', '1e2']) {
    draft.discount = discount
    assert.equal(estimate(draft).total, null)
    assert.equal(previewProblem(draft)?.field, 'discount')
  }
})

test('blocca un subtotale oltre il limite intero rappresentabile', () => {
  const draft = newDraft('flat')
  draft.title = 'Limite'
  draft.flat = Array.from({ length: 91 }, (_, id) => ({
    id: String(id), label: 'Voce', unit: 'hour', quantity: '999999,99', price: '999999,99',
  }))
  const result = estimate(draft)
  assert.equal(result.overflow, true)
  assert.equal(result.total, null)
  assert.equal(previewProblem(draft)?.field, 'works')
})

test('le fixture concordate partono da geometria, apertura e finitura collegate', () => {
  const draft = newDraft('room')
  draft.title = 'Due ambienti'
  draft.discount = '20'
  draft.flat = [{ id: 'protections', label: 'Protezioni', price: '40' }]
  const walls = { id: 'walls', label: 'Pareti', area: '', price: '8', source: { surface: 'walls' as const } }
  const ceiling = { id: 'ceiling', label: 'Soffitto', area: '', price: '7', source: { surface: 'ceiling' as const } }
  draft.rooms = [
    { id: 'living', name: 'Soggiorno', lines: [walls, ceiling], measures: {
      length: '4', width: '3', height: '2,7', openings: [{ id: 'door', width: '0,9', height: '2,10' }],
    } },
    { id: 'bedroom', name: 'Camera', lines: [{ ...walls, id: 'walls-2' }, { ...ceiling, id: 'ceiling-2' }],
      measures: { length: '3', width: '3', height: '2,7', openings: [] } },
  ]
  assert.deepEqual(roomSurfaces(draft.rooms[0].measures), { walls: 3591, ceiling: 1200 })
  assert.equal(estimate(draft).total, 71348)
  assert.equal(previewProblem(draft), null)
  draft.rooms.pop()
  draft.discount = '0'
  const finish = { id: 'finish', label: 'Finitura', price: '25', area: '6', source: { replaces: 'walls' } }
  draft.rooms[0].lines.push(finish)
  assert.equal(estimate(draft).total, 51328)
  finish.area = '8'
  assert.equal(estimate(draft).total, 54728)
  finish.area = '35,91'
  assert.equal(estimate(draft).rows[1].quantity, 0)
  assert.equal(previewProblem(draft), null)
  finish.area = '35,92'
  assert.equal(previewProblem(draft)?.field, 'source-walls')
})

test('le misure incomplete bloccano solo le voci collegate, lasciando intatte le quantità manuali', () => {
  const draft = newDraft('room')
  draft.title = 'Soggiorno'
  const room = draft.rooms[0]
  room.name = 'Soggiorno'
  room.measures = { length: '4', width: '3', height: '2,7', openings: [{ id: 'door', width: '', height: '2' }] }
  room.lines = [
    { id: 'linked', label: 'Pareti', price: '8', area: '99', source: { surface: 'walls' } },
    { id: 'manual', label: 'Preparazione', price: '5', area: '6' },
  ]
  assert.deepEqual(roomSurfaces(room.measures), { walls: null, ceiling: 1200 })
  assert.deepEqual(estimate(draft).rows.map(row => row.quantity), [null, 600])
  room.measures.openings[0].width = '1'
  room.measures.height = '3'
  assert.deepEqual(estimate(draft).rows.map(row => row.quantity), [4000, 600])
})

test('una superficie esterna condivisa ricalcola solo le voci collegate, senza una stanza', () => {
  const draft = { ...newDraft('flat'), title: 'Facciata', externalArea: '12,5' }
  draft.flat = [
    { id: 'a', label: 'Preparazione', unit: 'sqm', price: '4', quantitySource: 'external' },
    { id: 'b', label: 'Finitura', unit: 'sqm', price: '8', quantitySource: 'external' },
    { id: 'c', label: 'Muretto', unit: 'sqm', price: '5', quantity: '3' },
  ]
  assert.equal(estimate(draft).total, 16500)
  draft.externalArea = '15'
  assert.equal(estimate(draft).total, 19500)
  draft.externalArea = ''
  assert.equal(previewProblem(draft)?.field, 'external-area')
  assert.equal(estimate(draft).ready, 1)
})
