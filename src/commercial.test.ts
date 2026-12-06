import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  appendCommercialEvent, commercialOutcome, currentSentDocument, initialCommercial,
  isCommercialEvent, isCommercialState, type CommercialEvent,
} from './commercial.ts'

const sent = (id: string, documentId: string, recordedAt: number, draftId = 'draft-1'): CommercialEvent => ({
  id, draftId, documentId, type: 'sent', channel: 'whatsapp', occurredOn: '2026-05-04', recordedAt,
})
const decision = (id: string, documentId: string, type: 'accepted' | 'rejected', recordedAt: number): CommercialEvent => ({
  id, draftId: 'draft-1', documentId, type, channel: 'phone', occurredOn: '2026-05-04', recordedAt,
})

test('sent quote replacement needs explicit acknowledgement and points to previous issued copy', () => {
  const first = appendCommercialEvent(initialCommercial, sent('send-1', 'pdf-1', 10))
  assert.equal(currentSentDocument(first, 'draft-1'), 'pdf-1')
  assert.throws(() => appendCommercialEvent(first, sent('send-2', 'pdf-2', 20)), /Conferma/)
  const replaced = appendCommercialEvent(first, sent('send-2', 'pdf-2', 20), { replaceCurrent: true })
  assert.equal(replaced.events[1].type, 'sent')
  assert.equal(replaced.events[1].replacesDocumentId, 'pdf-1')
  assert.equal(currentSentDocument(replaced, 'draft-1'), 'pdf-2')
  assert.equal(isCommercialState(replaced), true)
})

test('late response stays attached to exact old copy after replacement', () => {
  let state = appendCommercialEvent(initialCommercial, sent('send-1', 'pdf-1', 10))
  state = appendCommercialEvent(state, sent('send-2', 'pdf-2', 20), { replaceCurrent: true })
  state = appendCommercialEvent(state, decision('answer-1', 'pdf-1', 'accepted', 30))
  assert.equal(currentSentDocument(state, 'draft-1'), 'pdf-2')
  assert.equal(commercialOutcome(state, 'pdf-1'), 'accepted')
  assert.equal(commercialOutcome(state, 'pdf-2'), null)
})

test('corrections can reverse a decision on the same issued copy without changing the head', () => {
  let state = appendCommercialEvent(initialCommercial, sent('send-1', 'pdf-1', 10))
  state = appendCommercialEvent(state, decision('answer-1', 'pdf-1', 'rejected', 20))
  const correction: CommercialEvent = {
    id: 'fix-1', draftId: 'draft-1', documentId: 'pdf-1', type: 'correction',
    correctedType: 'accepted', correctionOfEventId: 'answer-1', channel: 'email',
    occurredOn: '2026-05-05', recordedAt: 30, note: 'Esito riferito alla telefonata successiva',
  }
  state = appendCommercialEvent(state, correction)
  assert.equal(commercialOutcome(state, 'pdf-1'), 'accepted')
  assert.equal(currentSentDocument(state, 'draft-1'), 'pdf-1')
  assert.equal(isCommercialEvent(correction), true)
})

test('correction of a send record references the same PDF and leaves current document unchanged', () => {
  let state = appendCommercialEvent(initialCommercial, sent('send-1', 'pdf-1', 10))
  state = appendCommercialEvent(state, {
    id: 'fix-send', draftId: 'draft-1', documentId: 'pdf-1', type: 'correction', correctedType: 'sent',
    correctionOfEventId: 'send-1', channel: 'email', occurredOn: '2026-05-04', recordedAt: 20,
  })
  assert.equal(currentSentDocument(state, 'draft-1'), 'pdf-1')
  assert.equal(isCommercialState(state), true)
  assert.equal(isCommercialState({ ...state, events: [...state.events, { ...state.events[1], documentId: 'pdf-other', id: 'bad' }] }), false)
})

test('event IDs are idempotent only for identical payloads and log order is monotonic', () => {
  const first = sent('send-1', 'pdf-1', 10)
  const state = appendCommercialEvent(initialCommercial, first)
  assert.equal(appendCommercialEvent(state, first), state)
  assert.throws(() => appendCommercialEvent(state, { ...first, channel: 'email' }), /identificativo/)
  assert.throws(() => appendCommercialEvent(state, decision('older', 'pdf-1', 'accepted', 9)), /ordine cronologico/)
})

test('validates civil dates, channels, IDs and strict state structure for backup', () => {
  assert.equal(isCommercialEvent({ ...sent('x', 'p', 0), occurredOn: '2026-02-30' }), false)
  assert.equal(isCommercialEvent({ ...sent('x', 'p', 0), channel: 'telegram' }), false)
  assert.equal(isCommercialState({ ...initialCommercial, extra: true }), false)
  assert.equal(isCommercialState({ revision: 0, events: [decision('orphan', 'missing', 'accepted', 10)] }), false)
})
