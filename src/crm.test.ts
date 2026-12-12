import { test } from 'node:test'
import assert from 'node:assert/strict'
import { completeCrmRecall, crmAgenda, crmContact, crmDay, initialCrm, isCrmState, validRecallDay, type CrmJob } from './crm.ts'

function job(id: string, dueOn: string, completedAt?: number): CrmJob {
  return { id, title: 'Rilievo', location: '', notes: '', channel: 'none', createdAt: 1, recall: { dueOn, text: 'Richiama', completedAt } }
}

test('la data di Oggi segue il fuso italiano e rifiuta giorni impossibili', () => {
  assert.equal(crmDay(new Date('2026-07-14T22:15:00Z')), '2026-07-15')
  assert.equal(validRecallDay('2028-02-29'), true)
  assert.equal(validRecallDay('2027-02-29'), false)
  assert.equal(validRecallDay('2026-13-01'), false)
})

test('ordina arretrati, azioni odierne e future, preservando richieste e richiami chiusi', () => {
  const jobs = [job('future', '2026-08-03'), job('overdue2', '2026-08-01'), job('today', '2026-08-02'),
    job('overdue1', '2026-07-31'), job('unscheduled', ''), job('closed', '2026-08-02', 3)]
  const agenda = crmAgenda(jobs, '2026-08-02')
  assert.deepEqual(agenda.overdue.map(item => item.id), ['overdue1', 'overdue2'])
  assert.deepEqual(agenda.today.map(item => item.id), ['today'])
  assert.deepEqual(agenda.upcoming.map(item => item.id), ['future'])
  assert.equal(jobs[0].id, 'future')
  assert.deepEqual(completeCrmRecall(jobs[2], 12).recall, { dueOn: '2026-08-02', text: 'Richiama', completedAt: 12 })
})

test('riconosce due lavori dello stesso cliente e rifiuta duplicati e riferimenti persi', () => {
  const client = { id: 'cliente-1', name: 'Cliente', phone: '', email: '' }
  const first = { ...job('a', ''), clientId: client.id }
  const second = { ...job('b', ''), clientId: client.id }
  const state = { ...initialCrm, clients: [client], jobs: [first, second] }
  assert.equal(isCrmState(state), true)
  assert.equal(isCrmState({ ...state, jobs: [first, first] }), false)
  assert.equal(isCrmState({ ...state, clients: [] }), false)
  assert.equal(isCrmState({ ...state, jobs: [job('a', '2026-02-30')] }), false)
})

test('apre solo recapiti del canale registrato e codifica i caratteri del contatto', () => {
  const client = { id: 'cliente', name: 'Cliente', phone: '+39 333 123 0000', email: 'persona+test@example.com' }
  assert.equal(crmContact({ ...job('a', ''), channel: 'phone' }, client)?.href, 'tel:+393331230000')
  assert.equal(crmContact({ ...job('a', ''), channel: 'email' }, client)?.href, 'mailto:persona%2Btest@example.com')
  assert.equal(crmContact({ ...job('a', ''), channel: 'email' }, { ...client, email: 'person@example.com?bcc=x@example.com' }), undefined)
  assert.equal(crmContact({ ...job('a', ''), channel: 'whatsapp' }, client), undefined)
})

test('conserva il riferimento della revisione quando il richiamo è concluso', () => {
  const item = job('lavoro-1', '2026-08-02')
  const documentId = 'c0d19f93-ba79-4019-af18-7a34ab2c91fd'
  item.recall = { ...item.recall!, documentId }
  const closed = completeCrmRecall(item, 10)
  assert.equal(closed.recall?.documentId, documentId)
  assert.equal(isCrmState({ ...initialCrm, jobs: [closed] }), true)
  assert.equal(isCrmState({ ...initialCrm, jobs: [{ ...closed, recall: { ...closed.recall, documentId: 'ref con spazi' } }] }), false)
})
