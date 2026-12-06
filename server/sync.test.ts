import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  applySyncBatch, createSyncState, pullSyncChanges, syncBootstrap, syncLimits,
  type SyncCommand, type SyncMutation, type SyncState,
} from './sync.ts'

const scope = { workspaceId: 'workspace-a', recoveryEpoch: 'epoch-1', deviceId: 'phone-a' }
const first = () => createSyncState(scope.workspaceId, scope.recoveryEpoch)
const beginning = { workspaceId: scope.workspaceId, recoveryEpoch: scope.recoveryEpoch, sequence: 0 }

function create(id: string, title = 'Sopralluogo'): SyncMutation {
  return { kind: 'create', entity: 'draft', id, expectedVersion: 0, data: { title } }
}

function patch(id: string, expectedVersion: number, fields: { [key: string]: string }): SyncMutation {
  return { kind: 'patch', entity: 'draft', id, expectedVersion, fields }
}

function apply(state: SyncState, commands: SyncCommand[], deviceId = scope.deviceId) {
  const result = applySyncBatch(state, { ...scope, deviceId, commands })
  assert.equal(result.ok, true)
  return result
}

test('replays a canonical request after a lost response and keeps workspace/device scopes', () => {
  const initial = first()
  const op: SyncCommand = {
    opId: 'op-1', changes: [{ ...create('draft-a'), kind: 'create', data: { title: 'Primo', extra: 'A' } }],
  }
  const created = apply(initial, [op])
  assert.equal(initial.sequence, 0)
  assert.equal(initial.records.size, 0)
  assert.equal(created.state.sequence, 1)
  const reordered: SyncCommand = {
    changes: [{ kind: 'create', entity: 'draft', id: 'draft-a', expectedVersion: 0, data: { extra: 'A', title: 'Primo' } }],
    opId: 'op-1',
  }
  const retry = apply(created.state, [reordered])
  assert.deepEqual(retry.receipts, created.receipts)
  assert.equal(retry.state.sequence, 1)
  assert.equal(retry.state.groups.length, 1)

  const wrong = apply(retry.state, [{ opId: 'op-1', changes: [create('draft-a', 'Altro')] }])
  assert.deepEqual(wrong.receipts, [{ opId: 'op-1', status: 'idempotency_mismatch' }])
  const anotherDevice = apply(wrong.state, [{ opId: 'op-1', changes: [create('draft-b')] }], 'tablet-a')
  assert.equal(anotherDevice.receipts[0].status, 'applied')
  assert.equal(anotherDevice.state.sequence, 2)
  const foreign = applySyncBatch(wrong.state, { ...scope, workspaceId: 'workspace-b', commands: [op] })
  assert.deepEqual(foreign, { ok: false, status: 403, error: 'wrong_workspace' })
})

test('applies each group atomically and allows independent operations after a failure', () => {
  const seeded = apply(first(), [{ opId: 'seed', changes: [create('existing')] }]).state
  const result = apply(seeded, [
    { opId: 'bad-group', changes: [create('never-written'), create('existing')] },
    { opId: 'depends', dependsOn: ['bad-group'], changes: [create('never-attempted')] },
    { opId: 'independent', changes: [create('first'), create('second')] },
  ])
  assert.deepEqual(result.receipts.map(item => item.status), ['conflict', 'dependency_failed', 'applied'])
  assert.deepEqual(syncBootstrap(result.state).records.map(record => record.id), ['existing', 'first', 'second'])
  assert.deepEqual(result.state.groups.map(group => [group.firstSequence, group.lastSequence]), [[1, 1], [2, 3]])
  assert.equal(seeded.records.size, 1)
})

test('merges disjoint field edits and treats an already-converged replay as a no-op', () => {
  const seeded = apply(first(), [{
    opId: 'seed',
    changes: [{ kind: 'create', entity: 'draft', id: 'd', expectedVersion: 0, data: { title: 'Casa', location: 'Pisa', future: 'keep' } }],
  }]).state
  const title = apply(seeded, [{ opId: 'title', changes: [patch('d', 1, { title: 'Appartamento' })] }]).state
  const location = apply(title, [{ opId: 'location', changes: [patch('d', 1, { location: 'Roma' })] }], 'tablet')
  const merged = syncBootstrap(location.state).records[0]
  assert.equal(merged.version, 3)
  assert.deepEqual(merged.data, { title: 'Appartamento', location: 'Roma', future: 'keep' })

  const divergent = apply(location.state, [{ opId: 'divergent', changes: [patch('d', 1, { title: 'Villetta', future: 'never' })] }])
  assert.deepEqual(divergent.receipts, [{
    opId: 'divergent', status: 'conflict', conflict: { entity: 'draft', id: 'd', expectedVersion: 1, actualVersion: 3, fields: ['title'] },
  }])
  assert.deepEqual(syncBootstrap(divergent.state).records[0], merged)

  const converged = apply(location.state, [{ opId: 'converged', changes: [patch('d', 1, { title: 'Appartamento' })] }])
  assert.deepEqual(converged.receipts, [{ opId: 'converged', status: 'applied', committedThrough: 3 }])
  assert.equal(converged.state.sequence, location.state.sequence)
})

test('prevents stale deletion, new writes into a tombstone, and field resurrection', () => {
  const seeded = apply(first(), [{ opId: 'seed', changes: [create('d')] }]).state
  const fresh = apply(seeded, [{ opId: 'update', changes: [patch('d', 1, { title: 'Camera' })] }]).state
  const stale = apply(fresh, [{ opId: 'delete-stale', changes: [{ kind: 'delete', entity: 'draft', id: 'd', expectedVersion: 1 }] }])
  assert.equal(stale.receipts[0].status, 'conflict')
  const deleted = apply(stale.state, [{ opId: 'delete-current', changes: [{ kind: 'delete', entity: 'draft', id: 'd', expectedVersion: 2 }] }])
  assert.equal(deleted.receipts[0].status, 'applied')
  const further = apply(deleted.state, [
    { opId: 'create-after-deletion', changes: [create('d')] },
    { opId: 'edit-after-deletion', changes: [patch('d', 3, { title: 'Replayed' })] },
  ])
  assert.deepEqual(further.receipts.map(item => item.status), ['conflict', 'conflict'])
  assert.deepEqual(syncBootstrap(further.state).records, [{ entity: 'draft', id: 'd', version: 3, data: null }])
})

test('separates write acknowledgements from a feed cursor and pages at commit boundaries', () => {
  const write = apply(first(), [
    { opId: 'group-1', changes: [create('d1'), create('d2'), create('d3')] },
    { opId: 'group-2', changes: [create('d4')] },
  ])
  assert.equal(write.receipts[1].status, 'applied')
  const page = pullSyncChanges(write.state, beginning, 1)
  assert.equal(page.ok, true)
  assert.equal(page.groups.length, 1)
  assert.deepEqual(page.groups[0].events.map(event => event.sequence), [1, 2, 3])
  assert.deepEqual(page.cursor, { ...beginning, sequence: 3 })
  assert.equal(page.hasMore, true)
  assert.deepEqual(pullSyncChanges(write.state, { ...beginning, sequence: 2 }), {
    ok: false, status: 409, error: 'cursor_not_at_commit_boundary',
  })
  const next = pullSyncChanges(write.state, page.cursor, 1)
  assert.equal(next.ok, true)
  assert.deepEqual(next.groups[0].events.map(event => event.sequence), [4])
  assert.equal(next.hasMore, false)
  assert.equal(syncBootstrap(write.state).cursor.sequence, 4)
})

test('rejects stale epoch on reads and writes before considering receipts or cursor', () => {
  const wrote = apply(first(), [{ opId: 'earlier', changes: [create('earlier')] }])
  const recovered = createSyncState(scope.workspaceId, 'epoch-recovered')
  const stale = { ok: false, status: 410, error: 'stale_epoch', recoveryEpoch: 'epoch-recovered' }
  assert.deepEqual(pullSyncChanges(recovered, syncBootstrap(wrote.state).cursor), stale)
  assert.deepEqual(applySyncBatch(recovered, { ...scope, commands: [{ opId: 'earlier', changes: [create('earlier')] }] }), stale)
  assert.equal(syncBootstrap(recovered).cursor.recoveryEpoch, 'epoch-recovered')
})

test('expired lease can resolve a known receipt while new writes require reconciliation', () => {
  const committedCommand = { opId: 'committed', writeLease: 'original-lease', changes: [create('d')] }
  const opened = applySyncBatch(first(), { ...scope, commands: [committedCommand] }, {
    validateLease: (lease, authorized) => lease === 'original-lease' && authorized.deviceId === scope.deviceId,
  })
  assert.equal(opened.ok, true)
  const expired = applySyncBatch(opened.state, {
    ...scope, commands: [committedCommand, { opId: 'new', writeLease: 'original-lease', changes: [create('nope')] }],
  }, { validateLease: () => false })
  assert.equal(expired.ok, true)
  assert.deepEqual(expired.receipts, [opened.receipts[0], { opId: 'new', status: 'reconciliation_required' }])
  assert.equal(expired.state.sequence, 1)
})

test('fails closed on oversized, protected and malformed writes', () => {
  const initial = first()
  const oversized = Array.from({ length: syncLimits.batchCommands + 1 }, (_, index) => ({ opId: `op-${index}`, changes: [create(`d-${index}`)] }))
  assert.deepEqual(applySyncBatch(initial, { ...scope, commands: oversized }), { ok: false, status: 400, error: 'invalid_request' })
  const enormous = 'x'.repeat(syncLimits.requestBytes)
  assert.equal(applySyncBatch(initial, { ...scope, commands: [{ opId: 'big', changes: [create('huge', enormous)] }] }).ok, false)
  const bad = apply(initial, [
    { opId: 'commercial', changes: [{ kind: 'create', entity: 'quote', id: 'q', expectedVersion: 0, data: { currentRevisionId: 'forged' } }] },
    { opId: 'repeated-target', changes: [create('x'), patch('x', 1, { title: 'Changed' })] },
  ])
  assert.deepEqual(bad.receipts.map(receipt => receipt.status), ['invalid', 'invalid'])
  assert.equal(bad.state.records.size, 0)
})
