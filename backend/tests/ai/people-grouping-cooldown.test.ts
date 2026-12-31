import { beforeAll, test } from 'bun:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { loadProfileCatalog } from '../../src/modules/ai/profile-catalog.js'
import type { Dispatch, DispatchOptions } from '../../src/modules/ai/people-remote.js'
import type { Book, Face, Person } from '../../src/modules/ai/people/types.js'
import { groupingContract } from '../../src/modules/ai/people-remote-contract.js'
import { faceProfileId, faceVector } from './face-fixture.js'

process.env.FRONTEND_URL = 'http://localhost:3000'
process.env.DATABASE_URL = 'mysql://unused:unused@127.0.0.1:1/people_grouping_cooldown_test'
process.env.JWT_ACCESS_SECRET = 'a'.repeat(64)
process.env.TOKEN_ENCRYPTION_KEY = 'b'.repeat(64)
const { externalMergeProposal, externalLinkage, GroupingDispatchError } =
  await import('../../src/modules/ai/people-remote.js')
const { groupingCooldownActive, recordGroupingCapacity, recordGroupingFailure } =
  await import('../../src/modules/ai/people/grouping-cooldown.js')

beforeAll(loadProfileCatalog)

const LEFT = '22222222-2222-4222-8222-222222222222'
const RIGHT = '33333333-3333-4333-8333-333333333333'

function person(id: string): Person {
  return { id, name: 'private-name', identityId: 'private-identity', hidden: false, coverId: 'private-cover' }
}

function face(index: number, personId: string | null): Face {
  return {
    id: index.toString(16).padStart(64, '0'), fileId: `file-${index}`, resultId: `result-${index}`,
    slot: 0, space: faceProfileId, personId, confirmed: false, core: true, rejected: [], suggestion: null,
    skipped: false,
  }
}

function album() {
  const faces = [face(1, LEFT), face(2, LEFT), face(3, RIGHT), face(4, RIGHT)]
  return {
    book: {
      people: { [LEFT]: person(LEFT), [RIGHT]: person(RIGHT) },
      faces: Object.fromEntries(faces.map(row => [row.id, row])),
    } as Book,
    active: new Set(faces.map(row => row.id)),
    vectors: new Map(faces.map(row => [row.id, faceVector(1)] as const)),
  }
}

function linkageRequest() {
  return { scope: { ...groupingContract(faceProfileId), snapshot: randomUUID() }, nodes: [], blocked: [] }
}

test('grouping cooldown backs off exponentially, caps, expires and bounds retained entries', () => {
  const owner = randomUUID()
  const lane = 'proposal' as const
  const evidence = 'a'.repeat(64)
  let now = 1_000_000
  const retryAt = () => recordGroupingFailure({ userId: owner, lane, evidence, now })
  assert.equal(retryAt(), now + 60_000)
  assert.ok(groupingCooldownActive({ userId: owner, lane, evidence, now: now + 59_999 }))
  assert.equal(groupingCooldownActive({ userId: owner, lane, evidence, now: now + 60_000 }), false)
  now += 60_000
  assert.equal(retryAt(), now + 120_000)
  now += 120_000
  assert.equal(retryAt(), now + 240_000)
  now += 240_000
  assert.equal(retryAt(), now + 300_000)
  now += 300_000
  assert.equal(retryAt(), now + 300_000)

  const expired = 'b'.repeat(64)
  recordGroupingFailure({ userId: owner, lane, evidence: expired, now })
  const later = now + 900_001
  assert.equal(groupingCooldownActive({ userId: owner, lane, evidence: expired, now: later }), false)
  assert.equal(recordGroupingFailure({ userId: owner, lane, evidence: expired, now: later }), later + 60_000)

  const bounded = randomUUID()
  recordGroupingFailure({ userId: bounded, lane, evidence: 'first'.padEnd(64, '0'), now: 1_000 })
  for (let index = 0; index < 1_024; index++) {
    recordGroupingFailure({ userId: bounded, lane, evidence: index.toString(16).padStart(64, '0'), now: 1_000 })
  }
  assert.equal(groupingCooldownActive({ userId: bounded, lane, evidence: 'first'.padEnd(64, '0'), now: 1_001 }), false)
  const last = (1_023).toString(16).padStart(64, '0')
  assert.ok(groupingCooldownActive({ userId: bounded, lane, evidence: last, now: 1_001 }))

  recordGroupingCapacity({ userId: owner, lane, now })
  assert.equal(groupingCooldownActive({ userId: owner, lane, evidence, now }), false)
})

function proposalArgs(userId: string, target: string) {
  const { book, active, vectors } = album()
  return {
    userId, book,
    input: { target, vectors, active, complete: true },
  }
}

test('unchanged unavailable work cools down per owner and lane while checks stay prompt', async () => {
  const owner = randomUUID()
  const other = randomUUID()
  const calls: DispatchOptions[] = []
  let shouldFail = true
  let failController: AbortController | undefined
  const dispatch: Dispatch = async options => {
    calls.push(options)
    const request = options.params.request as Record<string, unknown>
    if ('nodes' in request) return { scope: request.scope, joins: [] }
    if (shouldFail && options.userId === owner) {
      failController?.abort(new DOMException('operation timed out', 'TimeoutError'))
      throw Object.assign(new Error('The operation was aborted'), { name: 'AbortError' })
    }
    options.onState?.({ status: 'leased', claimed: true })
    return { scope: request.scope, pairing: null }
  }
  const args = proposalArgs(owner, RIGHT)
  failController = new AbortController()
  await assert.rejects(externalMergeProposal({
    ...args, signal: failController.signal, dispatch,
  }), GroupingDispatchError)
  assert.equal(calls.length, 1)

  // A fresh snapshot for identical evidence is coalesced without dispatching.
  await assert.rejects(externalMergeProposal({
    ...args, signal: new AbortController().signal, dispatch,
  }), GroupingDispatchError)
  assert.equal(calls.length, 1)

  // A different producer lane remains independent.
  assert.deepEqual(await externalLinkage({ userId: owner, signal: new AbortController().signal, dispatch }, linkageRequest()), [])
  assert.equal(calls.length, 2)
  await assert.rejects(externalMergeProposal({
    ...args, signal: new AbortController().signal, dispatch,
  }), GroupingDispatchError)
  assert.equal(calls.length, 2)

  // Revocation is checked before the cooldown gate.
  await assert.rejects(externalMergeProposal({
    ...args, signal: new AbortController().signal, dispatch, check: async () => false,
  }), /no longer authorized/)
  assert.equal(calls.length, 2)

  // Another owner or changed evidence is never delayed by this cooldown.
  assert.deepEqual(await externalMergeProposal({
    ...proposalArgs(other, RIGHT), signal: new AbortController().signal, dispatch,
  }), { pairing: null })
  assert.equal(calls.length, 3)
  shouldFail = false
  assert.deepEqual(await externalMergeProposal({
    ...proposalArgs(owner, LEFT), signal: new AbortController().signal, dispatch,
  }), { pairing: null })
  assert.equal(calls.length, 4)

  // Observed capacity clears cool-downs for that owner and lane.
  assert.deepEqual(await externalMergeProposal({
    ...args, signal: new AbortController().signal, dispatch,
  }), { pairing: null })
  assert.equal(calls.length, 5)
})

test('caller cancellation does not create an unavailable cooldown', async () => {
  const owner = randomUUID()
  let calls = 0
  const dispatch: Dispatch = async options => {
    calls++
    if (calls === 1) {
      throw Object.assign(new Error('aborted'), { name: 'AbortError' })
    }
    const request = options.params.request as Record<string, unknown>
    return { scope: request.scope, pairing: null }
  }
  const args = proposalArgs(owner, RIGHT)
  await assert.rejects(externalMergeProposal({
    ...args, signal: new AbortController().signal, dispatch,
  }), GroupingDispatchError)
  assert.deepEqual(await externalMergeProposal({
    ...args, signal: new AbortController().signal, dispatch,
  }), { pairing: null })
  assert.equal(calls, 2)
})

test('malformed worker output does not create a capacity cooldown', async () => {
  const owner = randomUUID()
  let calls = 0
  const dispatch: Dispatch = async () => {
    calls++
    return calls === 1 ? {} : { scope: { snapshot: randomUUID() }, pairing: null }
  }
  const args = proposalArgs(owner, RIGHT)
  await assert.rejects(externalMergeProposal({
    ...args, signal: new AbortController().signal, dispatch,
  }), GroupingDispatchError)
  await assert.rejects(externalMergeProposal({
    ...args, signal: new AbortController().signal, dispatch,
  }), GroupingDispatchError)
  assert.equal(calls, 2)
})
