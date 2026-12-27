import { beforeAll, test } from 'bun:test'
import assert from 'node:assert/strict'
import { ActionError, applyAction } from '../../src/modules/ai/people/actions.js'
import { autoMerge as mergeWithPolicy, proposeMerge } from '../../src/modules/ai/people/auto-merge.js'
import { operationEntry, undoOperation } from '../../src/modules/ai/people/history.js'
import { withPeoplePolicy } from '../../src/modules/ai/people/policy.js'
import type { Book, Face, Person } from '../../src/modules/ai/people/types.js'
import { loadProfileCatalog, profiles } from '../../src/modules/ai/profile-catalog.js'

beforeAll(loadProfileCatalog)

const a = '11111111-1111-4111-8111-111111111111'
const b = '22222222-2222-4222-8222-222222222222'
const c = '33333333-3333-4333-8333-333333333333'
const p1 = '44444444-4444-4444-8444-444444444444'
const p2 = '55555555-5555-4555-8555-555555555555'

function faceProfile() {
  const profile = profiles().find(profile => profile.task === 'face.analysis' && profile.peoplePolicy)
  assert.ok(profile)
  return profile
}

function autoMerge(book: Book, input: Parameters<typeof mergeWithPolicy>[1]) {
  return withPeoplePolicy(faceProfile().id, () => mergeWithPolicy(book, input))
}

function vector(x: number, y: number) {
  return [x, y, ...new Array<number>(faceProfile().dimension - 2).fill(0)]
}

function person(id: string): Person {
  return { id, name: null, hidden: false, coverId: null }
}

function member(n: number, personId: string | null): Face {
  const id = n.toString(16).padStart(64, '0')
  return { id, fileId: `file-${n}`, resultId: `result-${n}`, slot: 0, space: faceProfile().id, personId,
    confirmed: false, core: true, rejected: [], suggestion: null, skipped: false }
}

function duplicateAlbums() {
  const left = member(1, a), right = member(2, a), one = member(3, b), two = member(4, b)
  const faces = [left, right, one, two]
  const book: Book = { people: { [a]: person(a), [b]: person(b) }, faces: Object.fromEntries(faces.map((face) => [face.id, face])) }
  const vectors = new Map(faces.map((face) => [face.id, vector(1, 0)]))
  const active = new Set(vectors.keys())
  return { book, input: { active, vectors, complete: true, target: b }, left, right, one, two }
}

test('duplicate albums merge reciprocally with the same canonical ID and preserve decisions', () => {
  const { book, input, one } = duplicateAlbums()
  book.people[b].name = 'Andi'
  book.people[b].coverId = one.id
  one.confirmed = true
  const result = autoMerge(book, input)
  assert.ok(result)
  assert.deepEqual(autoMerge(book, { ...input, target: a }), result)
  assert.equal(result.personId, a)
  assert.equal(result.sourceId, b)
  assert.deepEqual(result.book.people[a], { ...book.people[a], name: 'Andi', coverId: one.id })
  assert.equal(result.book.faces[one.id].confirmed, true)
  assert.equal(Object.values(result.book.faces).filter((face) => face.confirmed).length, 1)
  assert.equal(book.faces[one.id].personId, b)
})

test('a bridge, incomplete evidence, a burst, and a competing identity defer merging', () => {
  const { book, input, one, two } = duplicateAlbums()
  input.vectors.set(two.id, vector(0, 1))
  assert.equal(autoMerge(book, input), undefined)
  input.vectors.set(two.id, vector(1, 0))
  assert.equal(autoMerge(book, { ...input, complete: false }), undefined)
  one.evidenceKey = two.evidenceKey = 'burst'
  assert.equal(autoMerge(book, input), undefined)
  delete two.evidenceKey
  const challenger = member(5, c)
  book.people[c] = person(c)
  book.faces[challenger.id] = challenger
  input.vectors.set(challenger.id, vector(1, 0))
  input.active.add(challenger.id)
  assert.equal(autoMerge(book, input), undefined)
})

test('linked identity conflicts, rejection, separation and inactive co-visibility block auto-merge', () => {
  const { book, input, one, left } = duplicateAlbums()
  book.people[b].hidden = true
  assert.equal(autoMerge(book, input), undefined)
  book.people[b].hidden = false
  book.people[a].identityId = p1
  book.people[b].identityId = p2
  book.people[a].name = book.people[b].name = 'Andi'
  assert.equal(autoMerge(book, input), undefined)
  assert.equal(withPeoplePolicy(faceProfile().id, () => proposeMerge(book, input)?.needsReview), true)
  delete book.people[a].identityId
  delete book.people[b].identityId
  book.people[a].name = null
  book.people[b].name = null
  one.rejected = [a]
  assert.equal(autoMerge(book, input), undefined)
  one.rejected = []
  book.people[b].separated = [a]
  assert.equal(autoMerge(book, input), undefined)
  delete book.people[b].separated
  const inactive = { ...member(5, b), fileId: left.fileId }
  book.faces[inactive.id] = inactive
  assert.equal(autoMerge(book, input), undefined)
})

test('a nearby negative vetoes a merge outside the sampled references', () => {
  const { book, input } = duplicateAlbums()
  for (let i = 0; i <= 12; i++) {
    const veto = { ...member(i + 5, null), core: false, rejected: [a] }
    book.faces[veto.id] = veto
    input.active.add(veto.id)
    input.vectors.set(veto.id, i === 12 ? vector(1, 0) : vector(0, 1))
  }
  assert.equal(autoMerge(book, input), undefined)
})

test('a merged album cannot absorb a near-neighbor that only agrees with half its anchors', () => {
  const { book, input, one, two } = duplicateAlbums()
  input.vectors.set(one.id, vector(0.92, 0.392))
  input.vectors.set(two.id, vector(0.92, 0.392))
  const first = autoMerge(book, input)
  assert.ok(first)
  first.book.people[c] = person(c)
  for (const face of [member(5, c), member(6, c)]) {
    first.book.faces[face.id] = face
    input.vectors.set(face.id, vector(0.69, 0.724))
    input.active.add(face.id)
  }
  assert.equal(autoMerge(first.book, { ...input, target: c }), undefined)
})

test('undo restores source membership, keeps later manual edits, clears later auto adds and vetoes remerge', () => {
  const { book, input, left, one, two } = duplicateAlbums()
  book.people[b].coverId = one.id
  const merge = autoMerge(book, input)
  assert.ok(merge)
  const entry: unknown = JSON.parse(JSON.stringify(operationEntry(book, { after: merge.book, merge })))
  const later = member(5, a), manual = { ...member(6, a), confirmed: true }
  const current = applyAction(merge.book, { action: { type: 'rename', personId: a, name: 'New name' }, active: input.active })
  current.faces[later.id] = later
  current.faces[manual.id] = manual
  input.active.add(later.id)
  input.active.add(manual.id)
  input.active.delete(one.id)
  const undone = undoOperation(current, { active: input.active, entry })
  assert.equal(undone.people[a].name, 'New name')
  assert.equal(undone.people[b].coverId, null)
  assert.deepEqual(undone.people[a].separated, [b])
  assert.deepEqual(undone.people[b].separated, [a])
  assert.equal(undone.faces[left.id].personId, a)
  assert.equal(undone.faces[one.id].personId, a)
  assert.equal(undone.faces[two.id].personId, b)
  assert.equal(undone.faces[later.id].personId, null)
  assert.equal(undone.faces[manual.id].personId, a)
  assert.equal(autoMerge(undone, { ...input, active: new Set(input.vectors.keys()) }), undefined)
})

test('undo does not revive a deleted source and refuses an absorbed canonical album', () => {
  const { book, input, one, two } = duplicateAlbums()
  const merge = autoMerge(book, input)
  assert.ok(merge)
  const entry = operationEntry(book, { after: merge.book, merge })
  delete merge.book.faces[one.id]
  assert.equal(undoOperation(merge.book, { active: input.active, entry }).faces[one.id], undefined)
  delete merge.book.faces[two.id]
  assert.throws(() => undoOperation(merge.book, { active: input.active, entry }), /no original source members/)
  delete merge.book.people[a]
  assert.throws(() => undoOperation(merge.book, { active: input.active, entry }), ActionError)
})

test('chain undo restores albums newest first and retains a post-merge rejection', () => {
  const { book, input, one, two } = duplicateAlbums()
  book.people[c] = person(c)
  const other = member(5, c)
  book.faces[other.id] = other
  input.active.add(other.id)
  const first = autoMerge(book, input)
  assert.ok(first)
  const firstEntry = operationEntry(book, { after: first.book, merge: first })
  const dependency = { type: 'merge', personId: c, sourceId: a } as const
  const second = applyAction(first.book, { action: dependency, active: input.active })
  const secondEntry = operationEntry(first.book, { after: second, merge: dependency })
  assert.throws(() => undoOperation(second, { active: input.active, entry: firstEntry }), /later merge/)
  const rewound = undoOperation(second, { active: input.active, entry: secondEntry })
  const corrected = applyAction(rewound, { action: { type: 'reject', ids: [one.id], personId: a }, active: input.active })
  const result = undoOperation(corrected, { active: input.active, entry: firstEntry })
  assert.equal(result.faces[two.id].personId, b)
  assert.equal(result.faces[one.id].personId, null)
  assert.deepEqual(result.faces[one.id].rejected, [a, b])
  assert.deepEqual(result.people[a].separated, [b, c])
})

test('undo removes a newly created album after reload adds default values', () => {
  const face = member(1, null)
  const book: Book = { people: {}, faces: { [face.id]: face } }
  const active = new Set([face.id])
  const after = applyAction(book, { active, action: { type: 'create', ids: [face.id] } })
  const entry = operationEntry(book, { after })
  for (const row of Object.values(after.people)) {
    row.provisional = false
    row.separated = []
  }
  assert.deepEqual(undoOperation(after, { active, entry }), book)
})
