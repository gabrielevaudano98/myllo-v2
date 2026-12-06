import { test } from 'node:test'
import assert from 'node:assert/strict'
import { estimate, hundredths, newDraft, newRoom, previewProblem } from './quote.ts'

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
