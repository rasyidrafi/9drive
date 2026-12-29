import { beforeAll, test } from 'bun:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { applyAction } from '../../src/modules/ai/people/actions.js'
import { matchingSpace, peopleConfig } from '../../src/modules/ai/people/config.js'
import { match } from '../../src/modules/ai/people/match.js'
import { digest, type Tx } from '../../src/modules/ai/people-repository.js'
import { hasIncompleteIndex } from '../../src/modules/ai/people-source-work.js'
import { decisionKey } from '../../src/modules/ai/people/work.js'
import { operationEntry, undoOperation } from '../../src/modules/ai/people/history.js'
import { assertNoHiddenReveal } from '../../src/modules/ai/people/identity.js'
import { faceGrant, faceProfileId, faceVector } from './face-fixture.js'
import type { Book, Face } from '../../src/modules/ai/people/types.js'
import { views } from '../../src/modules/ai/people/views.js'
import { findProfile, loadProfileCatalog, profileId, profiles } from '../../src/modules/ai/profile-catalog.js'
import { profileSpace } from '../../src/modules/ai/vector/points.js'
import type { VectorConfig } from '../../src/modules/ai/vector/types.js'

beforeAll(loadProfileCatalog)

function faceSpace() {
  const profile = findProfile(faceGrant)
  assert.ok(profile)
  const space = profileSpace(profile)
  assert.ok(space)
  return space
}

test('People requires activation but can start without an eligible matching space', () => {
  const spaces: VectorConfig['spaces'] = []
  const config = { spaces, intervalMs: 1000, store: {} } as VectorConfig
  const enabled = { AI_PEOPLE_ENABLED: 'true' }
  assert.equal(peopleConfig(config, {}), undefined)
  assert.equal(peopleConfig(undefined, enabled), undefined)
  assert.deepEqual(peopleConfig(config, enabled)?.spaces, spaces)
})

test('matching selects the requested approved profile, never the first space', () => {
  const space = faceSpace()
  const embedding = profiles().find(profile => profile.task === 'image.embedding')
  assert.ok(embedding)
  const other = profileSpace(embedding)
  assert.ok(other)
  const config = { spaces: [other, space], intervalMs: 1000, store: {} } as VectorConfig
  assert.equal(matchingSpace(config, other.profileId), undefined)
  assert.deepEqual(matchingSpace(config, space.profileId), space)
  config.spaces.reverse()
  assert.deepEqual(matchingSpace(config, space.profileId), space)
})

test('an incomplete index is isolated to its owner/profile pair, and work keys change on epoch', async () => {
  const space = faceSpace()
  const second = { ...space, profileId: profileId({ ...faceGrant, modelId: 'test/other-face' }) }
  const scope = { userId: 'owner', profileId: space.profileId, space, scopeEpoch: 1 }
  const secondScope = { ...scope, profileId: second.profileId, space: second }
  const tx = { $queryRaw: (_sql: TemplateStringsArray, ...values: unknown[]) => {
    const fragment = values[0] as { values: unknown[] }
    assert.ok(fragment.values.includes('owner'))
    return fragment.values.includes(second.profileId) ? [{ id: 'pending-result' }] : []
  } } as unknown as Tx
  assert.equal(await hasIncompleteIndex(tx, secondScope), true)
  assert.equal(await hasIncompleteIndex(tx, scope), false)
  assert.notEqual(decisionKey(scope), decisionKey(secondScope))
  assert.notEqual(decisionKey(scope), decisionKey({ ...scope, scopeEpoch: 2 }))
})

function photo(n: number): Face {
  return { id: digest(n), fileId: randomUUID(), resultId: randomUUID(), slot: 0, space: faceProfileId, quality: 1,
    personId: null, confirmed: false, rejected: [], suggestion: null, skipped: false }
}

test('Andi and Budi: eight bulk corrections change held-out synthetic decisions, undo only touches affected rows', () => {
  const andi = randomUUID()
  const observations = Array.from({ length: 100 }, (_, i) => ({ ...photo(i), personId: andi }))
  const heldOut = photo(100)
  const initial: Book = { people: { [andi]: { id: andi, name: 'Andi', hidden: false, coverId: null } },
    faces: Object.fromEntries(observations.map(f => [f.id, f])) }
  const ids = observations.slice(92).map(f => f.id)
  const active = new Set(Object.keys(initial.faces))
  const corrected = applyAction(initial, { action: { type: 'create', ids, name: 'Budi' }, active })
  const budi = corrected.faces[ids[0]].personId!
  assert.notEqual(budi, andi)
  for (const id of ids) {
    const face = corrected.faces[id]
    assert.ok(face.confirmed && face.personId === budi && face.rejected.includes(andi))
  }
  const vectors = new Map(observations.map((face, i) => [face.id, i < 92 ? faceVector(1) : faceVector(0.87,0.493)]))
  vectors.set(heldOut.id, faceVector(0.84,0.543))
  const decide = (book: Book) => match({ people: book.people, faces: { ...book.faces, [heldOut.id]: heldOut } },
    { target: heldOut.id, vectors, candidates: active, complete: true })
  assert.equal(decide(initial).faces[heldOut.id].personId, null)
  const after = decide(corrected)
  assert.equal(after.faces[heldOut.id].personId, budi)
  assert.equal(after.faces[heldOut.id].confirmed, false)
  const inverseEdit = operationEntry(initial, { after: corrected })
  const undone = undoOperation(after, { active, entry: inverseEdit })
  assert.ok(!undone.people[budi] && undone.faces[heldOut.id].personId === null)
  assert.ok(ids.every(id => undone.faces[id].personId === andi && !undone.faces[id].confirmed))
  delete after.faces[ids[0]]
  assert.ok(!undoOperation(after, { active, entry: inverseEdit }).faces[ids[0]])
})

test('restore returns an ignored observation to unassigned and an old undo cannot reactivate an ignore', () => {
  const ignored = { ...photo(7), ignored: true }
  const book: Book = { people: {}, faces: { [ignored.id]: ignored } }
  const restored = applyAction(book, { action: { type: 'restore', ids: [ignored.id] }, active: new Set(),
    ignored: new Set([ignored.id]) })
  assert.equal(restored.faces[ignored.id].personId, null)
  assert.equal(restored.faces[ignored.id].ignored, false)
  assert.equal(restored.faces[ignored.id].rejected.length, 0)

  const active = photo(8)
  const initial: Book = { people: {}, faces: { [active.id]: active } }
  const afterIgnore = applyAction(initial, { action: { type: 'ignore', ids: [active.id] }, active: new Set([active.id]) })
  const operation = { ...operationEntry(initial, { after: afterIgnore }), activeFaceIds: [active.id] }
  assert.throws(() => undoOperation(afterIgnore, { active: new Set(), entry: operation }), /Ignore and Restore changes cannot be undone/)
})

test('a rejected hidden-person face stays protected while explicit unassign is allowed', () => {
  const personId = randomUUID()
  const face = { ...photo(9), personId, confirmed: true }
  const book: Book = { people: { [personId]: { id: personId, name: null, hidden: true, coverId: null } }, faces: { [face.id]: face } }
  const active = new Set([face.id])
  const rejected = applyAction(book, { action: { type: 'reject', ids: [face.id], personId }, active })
  assert.throws(() => assertNoHiddenReveal({ before: book, after: rejected }), /Unhide the identity/)

  const unassigned = applyAction(book, { action: { type: 'unassign', ids: [face.id] }, active })
  assertNoHiddenReveal({ before: book, after: unassigned, allowDetach: true })
})

test('Trash excludes manual covers and suggestions immediately and never leaks hidden groups in review', () => {
  const id = randomUUID()
  const first = { ...photo(1), personId: id, confirmed: true }
  const second = { ...photo(2), personId: id }
  const other = randomUUID()
  const third = { ...photo(4), personId: other }
  const suggested = { ...photo(3), suggestion: id, alternative: other }
  const book: Book = { people: { [id]: { id, name: null, hidden: false, coverId: first.id },
    [other]: { id: other, name: null, hidden: false, coverId: null } },
    faces: { [first.id]: first, [second.id]: second, [suggested.id]: suggested, [third.id]: third } }
  const active = new Set(Object.keys(book.faces))
  const dates = new Map(Object.values(book.faces).map(f => [f.fileId, new Date()]))
  const view = () => views({ book, dates, active, need: [], stale: [], indexed: new Set() })
  assert.equal(view().people[0].manualCover, true)
  active.delete(first.id)
  assert.equal(view().people.find(person => person.id === id)?.coverId, second.id)
  assert.equal(view().people.find(person => person.id === id)?.manualCover, false)
  assert.equal(view().review, 1)
  book.people[id].hidden = true
  assert.equal(view().review, 0)
  book.people[id].hidden = false
  active.delete(second.id)
  assert.ok(!view().people.some(person => person.id === id))
  assert.equal(view().review, 0)
})
