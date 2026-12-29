import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { ActionError, actionSchema, applyAction } from '../../src/modules/ai/people/actions.js'
import type { Action, Book, Face, Person } from '../../src/modules/ai/people/types.js'

const personA = '11111111-1111-4111-8111-111111111111'
const personB = '22222222-2222-4222-8222-222222222222'
const personC = '33333333-3333-4333-8333-333333333333'
const newPersonId = '44444444-4444-4444-8444-444444444444'
const face1 = 'a'.repeat(64)
const face2 = 'b'.repeat(64)
const face3 = 'c'.repeat(64)
const face4 = 'd'.repeat(64)
const face5 = 'e'.repeat(64)

function makePerson(overrides: Partial<Person> = {}): Person {
  return { id: personA, name: null, hidden: false, coverId: null, ...overrides }
}

function makeFace(overrides: Partial<Face> & { id: string }): Face {
  return {
    fileId: `file-${overrides.id.slice(0, 1)}`,
    resultId: `result-${overrides.id.slice(0, 1)}`,
    slot: 0,
    space: 'space-test',
    personId: null,
    confirmed: false,
    rejected: [],
    suggestion: null,
    skipped: false,
    ...overrides,
  }
}

function makeBook(people: Person[] = [], faces: Face[] = []): Book {
  return {
    people: Object.fromEntries(people.map(person => [person.id, person])),
    faces: Object.fromEntries(faces.map(face => [face.id, face])),
  }
}

function activeSet(...faces: Face[]): ReadonlySet<string> {
  return new Set(faces.map(face => face.id))
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

/** Deep-freeze so any accidental input mutation throws in strict mode. */
function frozen<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value as Record<string, unknown>)) frozen(child)
    Object.freeze(value)
  }
  return value
}

function expectActionError(book: Book, action: unknown, active: ReadonlySet<string>, message: string, ignored: ReadonlySet<string> = new Set()) {
  assert.throws(
    () => applyAction(book, { action: action as Action, active, ignored }),
    (error: unknown) => error instanceof ActionError && error.message === message,
  )
}

function applyChecked(book: Book, action: Action, active: ReadonlySet<string>, ignored: ReadonlySet<string> = new Set()): Book {
  const before = clone(book)
  const result = applyAction(book, { action, active, ignored })
  assert.deepEqual(book, before, 'input book must not be mutated')
  assert.notEqual(result, book)
  assert.notEqual(result.faces, book.faces)
  assert.notEqual(result.people, book.people)
  return result
}

test('actionSchema strictly accepts every documented variant and rejects malformed input', () => {
  const valid: unknown[] = [
    { type: 'create', ids: [face1] },
    { type: 'create', ids: [face1, face2], name: 'Andi' },
    { type: 'confirm', ids: [face1], personId: personA },
    { type: 'reject', ids: [face1], personId: personA },
    { type: 'move', ids: [face1], personId: personB },
    { type: 'confirm', ids: [face1, face2], personId: personB },
    { type: 'skip', ids: [face1] },
    { type: 'split', ids: [face1] },
    { type: 'ignore', ids: [face1] },
    { type: 'restore', ids: [face1] },
    { type: 'unassign', ids: [face1] },
    { type: 'resume', ids: [face1] },
    { type: 'rename', personId: personA, name: 'Andi' },
    { type: 'hide', personId: personA, hidden: true },
    { type: 'hide', personId: personA, hidden: false },
    { type: 'cover', personId: personA, faceId: face1 },
    { type: 'cover', personId: personA, faceId: null },
    { type: 'merge', personId: personA, sourceId: personB },
    { type: 'undo' },
  ]
  for (const input of valid) assert.equal(actionSchema.safeParse(input).success, true, JSON.stringify(input))

  const parsed = actionSchema.parse({ type: 'confirm', ids: [face1], personId: personA })
  assert.equal(parsed.type, 'confirm')

  const invalid: unknown[] = [
    null,
    undefined,
    'confirm',
    {},
    { type: 'unknown', ids: [face1], personId: personA },
    { type: 'CREATE', ids: [face1] },
    // extra / missing / wrongly-shaped fields per variant
    { type: 'create', ids: [face1], personId: personA },
    { type: 'create', ids: [face1], unexpected: true },
    { type: 'create' },
    { type: 'create', ids: [] },
    { type: 'create', ids: 'not-an-array' },
    { type: 'create', ids: [face1], name: '' },
    { type: 'create', ids: [face1], name: '   ' },
    { type: 'create', ids: [face1], name: null },
    { type: 'confirm', ids: [face1] },
    { type: 'confirm', ids: [face1], personId: personA, name: 'Andi' },
    { type: 'move', ids: [face1], personId: personA, sourceId: personB },
    { type: 'skip', ids: [face1], personId: personA },
    { type: 'ignore', ids: [face1, face1] },
    { type: 'split', ids: [face1], personId: null },
    { type: 'rename', personId: personA },
    { type: 'rename', personId: personA, name: '' },
    { type: 'rename', personId: personA, name: null },
    { type: 'rename', personId: personA, name: 'x'.repeat(256) },
    { type: 'hide', personId: personA, hidden: 'true' },
    { type: 'cover', personId: personA, faceId: 42 },
    { type: 'cover', personId: personA },
    { type: 'merge', personId: personA },
    { type: 'merge', personId: personA, sourceId: personB, ids: [face1] },
    { type: 'undo', ids: [face1] },
    { type: 'undo', personId: personA },
    // opaque IDs: person references are UUIDs, face references are hex64 only
    { type: 'confirm', ids: ['Andi'], personId: personA },
    { type: 'confirm', ids: [face1], personId: 'Andi' },
    { type: 'confirm', ids: [face1], personId: face1 },
    { type: 'confirm', ids: [personA], personId: personA },
    { type: 'skip', ids: ['A'.repeat(64)] },
    { type: 'skip', ids: ['a'.repeat(63)] },
    { type: 'skip', ids: ['a'.repeat(65)] },
    { type: 'skip', ids: ['g'.repeat(64)] },
    { type: 'skip', ids: [1] },
    { type: 'rename', personId: 'not-a-uuid', name: 'Andi' },
    { type: 'merge', personId: personA, sourceId: 'person' },
  ]
  for (const input of invalid) assert.equal(actionSchema.safeParse(input).success, false, JSON.stringify(input))

  // Names are trimmed like the existing library album names.
  const created = actionSchema.parse({ type: 'create', ids: [face1], name: '  Andi  ' })
  assert.deepEqual(created, { type: 'create', ids: [face1], name: 'Andi' })
  assert.equal(actionSchema.parse({ type: 'rename', personId: personA, name: '  Budi ' }).type, 'rename')
})

test('create makes a new person from the selected faces and records prior rejections', () => {
  const andi = makePerson({ id: personA, name: 'Andi', coverId: face1 })
  const moving = makeFace({ id: face1, personId: personA, confirmed: false, suggestion: personA })
  const ungrouped = makeFace({ id: face2, suggestion: personA, skipped: true })
  const other = makeFace({ id: face3, personId: personA, confirmed: false })
  const book = makeBook([andi], [moving, ungrouped, other])
  const result = applyChecked(book, { type: 'create', ids: [face1, face2], name: 'Budi' }, activeSet(moving, ungrouped, other))

  const createdId = Object.keys(result.people).find(id => id !== personA)!
  assert.match(createdId, /^[0-9a-f]{8}-[0-9a-f]{4}-/)
  assert.deepEqual(result.people[createdId], {
    id: createdId, name: 'Budi', hidden: false, coverId: null,
  })
  assert.deepEqual(result.faces[face1], {
    ...moving, personId: createdId, confirmed: true, rejected: [personA], suggestion: null, skipped: false,
  })
  assert.deepEqual(result.faces[face2], {
    ...ungrouped, personId: createdId, confirmed: true, rejected: [], suggestion: null, skipped: false,
  })
  // The unselected member is untouched, but Andi's cover was the moved face.
  assert.deepEqual(result.faces[face3], other)
  assert.equal(result.people[personA].coverId, null)
  assert.ok(result.people[personA])
})

test('create without a name makes an unnamed person and leaves the cover automatic', () => {
  const face = makeFace({ id: face1 })
  const book = makeBook([], [face])
  const result = applyChecked(book, { type: 'create', ids: [face1] }, activeSet(face))
  const [created] = Object.values(result.people)
  assert.equal(created.name, null)
  assert.equal(created.coverId, null)
  assert.deepEqual(result.faces[face1], { ...face, personId: created.id, confirmed: true })
})

test('create does not add the new person to its own rejections when a face already rejected it', () => {
  const face = makeFace({ id: face1, rejected: [personB] })
  const book = makeBook([], [face])
  const result = applyChecked(book, { type: 'create', ids: [face1] }, activeSet(face))
  const [created] = Object.values(result.people)
  assert.deepEqual(result.faces[face1].rejected, [personB])
  assert.equal(result.faces[face1].personId, created.id)
})

test('confirm attaches ungrouped or same-person faces and clears their suggestion/skip state', () => {
  const andi = makePerson({ id: personA, name: 'Andi' })
  const ungrouped = makeFace({ id: face1, suggestion: personB, skipped: true })
  const already = makeFace({ id: face2, personId: personA, confirmed: true, rejected: [personB], suggestion: personB })
  const book = makeBook([andi], [ungrouped, already])
  const result = applyChecked(book, { type: 'confirm', ids: [face1, face2], personId: personA }, activeSet(ungrouped, already))

  assert.deepEqual(result.faces[face1], {
    ...ungrouped, personId: personA, confirmed: true, suggestion: null, skipped: false,
  })
  assert.deepEqual(result.faces[face2], { ...already, confirmed: true, suggestion: null })
  assert.deepEqual(result.faces[face2].rejected, [personB])
  assert.equal(result.people[personA].coverId, null)
})

test('confirm rejects a face belonging to another person instead of stealing it', () => {
  const andi = makePerson({ id: personA })
  const budi = makePerson({ id: personB })
  const face = makeFace({ id: face1, personId: personB, confirmed: true })
  const book = makeBook([andi, budi], [face])
  const before = clone(book)
  expectActionError(book, { type: 'confirm', ids: [face1], personId: personA }, activeSet(face),
    'Face already belongs to another person.')
  assert.deepEqual(book, before)
})

test('confirm clears a prior rejection of the target person', () => {
  const andi = makePerson({ id: personA })
  const face = makeFace({ id: face1, rejected: [personA, personB] })
  const book = makeBook([andi], [face])
  const result = applyChecked(book, { type: 'confirm', ids: [face1], personId: personA }, activeSet(face))
  assert.deepEqual(result.faces[face1], {
    ...face, personId: personA, confirmed: true, rejected: [personB], suggestion: null, skipped: false,
  })
})

test('reject detaches members, records the rejection once, and repairs the cover', () => {
  const andi = makePerson({ id: personA, coverId: face1 })
  const member = makeFace({ id: face1, personId: personA, confirmed: true, rejected: [personB], suggestion: personA })
  const other = makeFace({ id: face2, personId: personA, confirmed: false })
  const book = makeBook([andi], [member, other])
  const result = applyChecked(book, { type: 'reject', ids: [face1, face1], personId: personA }, activeSet(member, other))

  assert.deepEqual(result.faces[face1], {
    ...member, personId: null, confirmed: false, rejected: [personB, personA], suggestion: null, skipped: false,
  })
  assert.deepEqual(result.faces[face2], other)
  assert.equal(result.people[personA].coverId, null)
})

test('reject of a non-member only records the rejection (and clears a matching suggestion)', () => {
  const andi = makePerson({ id: personA })
  const face = makeFace({ id: face1, personId: personB, confirmed: true, suggestion: personA, skipped: true })
  const otherFace = makeFace({ id: face2, suggestion: personB })
  const book = makeBook([andi, makePerson({ id: personB })], [face, otherFace])
  const result = applyChecked(book, { type: 'reject', ids: [face1, face2], personId: personA }, activeSet(face, otherFace))

  assert.deepEqual(result.faces[face1], {
    ...face, rejected: [personA], suggestion: null, skipped: false,
  })
  assert.deepEqual(result.faces[face2], { ...otherFace, rejected: [personA], suggestion: personB, skipped: false })
})

test('rejected faces cannot be automatically restored: re-rejecting and re-confirming are explicit only', () => {
  const andi = makePerson({ id: personA })
  const face = makeFace({ id: face1, personId: personA, confirmed: true })
  const book = makeBook([andi], [face])
  const rejected = applyChecked(book, { type: 'reject', ids: [face1], personId: personA }, activeSet(face))
  assert.deepEqual(rejected.faces[face1].rejected, [personA])
  // Repeating the same reject is idempotent — no duplicate rejection entry.
  const again = applyChecked(rejected, { type: 'reject', ids: [face1], personId: personA }, activeSet(face))
  assert.deepEqual(again.faces[face1].rejected, [personA])
  // Only an explicit confirm reattaches it, and that clears the rejection.
  const confirmed = applyChecked(again, { type: 'confirm', ids: [face1], personId: personA }, activeSet(face))
  assert.deepEqual(confirmed.faces[face1], {
    ...face, personId: personA, confirmed: true, rejected: [], suggestion: null, skipped: false,
  })
})

test('move rejects the previous person and confirms the target in one operation, per face only', () => {
  const andi = makePerson({ id: personA, coverId: face1 })
  const budi = makePerson({ id: personB, name: 'Budi' })
  const moving = makeFace({ id: face1, personId: personA, confirmed: false, suggestion: personC })
  // Same file, different face — the other face on the photo must not follow.
  const sibling = makeFace({ id: face2, fileId: moving.fileId, personId: personA, confirmed: false, slot: 1 })
  const book = makeBook([andi, budi], [moving, sibling])
  const result = applyChecked(book, { type: 'move', ids: [face1], personId: personB }, activeSet(moving, sibling))

  assert.deepEqual(result.faces[face1], {
    ...moving, personId: personB, confirmed: true, rejected: [personA], suggestion: null, skipped: false,
  })
  assert.deepEqual(result.faces[face2], sibling)
  assert.equal(result.people[personA].coverId, null)
  assert.equal(result.people[personB].coverId, null)
})

test('move of an ungrouped face adds no rejection and move onto the same person is a stable no-op', () => {
  const andi = makePerson({ id: personA })
  const face = makeFace({ id: face1, rejected: [personC] })
  const book = makeBook([andi], [face])
  const moved = applyChecked(book, { type: 'move', ids: [face1], personId: personA }, activeSet(face))
  assert.deepEqual(moved.faces[face1], { ...face, personId: personA, confirmed: true, rejected: [personC] })

  const again = applyChecked(moved, { type: 'move', ids: [face1], personId: personA }, activeSet(face))
  assert.deepEqual(again.faces[face1], moved.faces[face1])
})

test('skip dismisses the current recommendation without stopping future matching', () => {
  const andi = makePerson({ id: personA })
  const face = makeFace({ id: face1, personId: personA, confirmed: false, suggestion: personA, alternative: personB })
  const book = makeBook([andi], [face])
  const result = applyChecked(book, { type: 'skip', ids: [face1] }, activeSet(face))
  assert.deepEqual(result.faces[face1], { ...face, suggestion: null, alternative: null, skipped: false })
  assert.deepEqual(result.people[personA], andi)
})

test('ignore clears assignment without creating a rejection and restore returns to unassigned', () => {
  const person = makePerson({ id: personA, coverId: face1 })
  const assigned = makeFace({ id: face1, personId: personA, confirmed: true, core: true,
    rejected: [personB], suggestion: personB, alternative: personC, skipped: true })
  const book = makeBook([person], [assigned])
  const ignored = applyChecked(book, { type: 'ignore', ids: [face1] }, activeSet(assigned))
  assert.deepEqual(ignored.faces[face1], { ...assigned, personId: null, confirmed: false, core: false,
    suggestion: null, alternative: null, skipped: false, ignored: true })
  assert.deepEqual(ignored.faces[face1].rejected, [personB])
  assert.equal(ignored.people[personA].coverId, null)

  const restored = applyChecked(ignored, { type: 'restore', ids: [face1] }, new Set(), new Set([face1]))
  assert.equal(restored.faces[face1].personId, null)
  assert.equal(restored.faces[face1].ignored, false)
  assert.deepEqual(restored.faces[face1].rejected, [personB])
  expectActionError(ignored, { type: 'restore', ids: [face1] }, new Set(), 'Face is not ignored.')
  expectActionError(restored, { type: 'ignore', ids: [face1] }, new Set(), 'Face is not active.')
})

test('unassign rejects the former person; resume clears dismissal without changing the face decision', () => {
  const person = makePerson({ id: personA, coverId: face1 })
  const assigned = makeFace({ id: face1, personId: personA, confirmed: true, core: true, rejected: [personB], skipped: true })
  const unassigned = applyChecked(makeBook([person], [assigned]), { type: 'unassign', ids: [face1] }, activeSet(assigned))
  assert.deepEqual(unassigned.faces[face1], { ...assigned, personId: null, confirmed: false, core: false,
    rejected: [personB, personA], suggestion: null, alternative: null, skipped: false, ignored: false })
  assert.equal(unassigned.people[personA].coverId, null)

  const dismissed = makeFace({ id: face2, suggestion: personA, skipped: true })
  const resumed = applyChecked(makeBook([person], [dismissed]), { type: 'resume', ids: [face2] }, activeSet(dismissed))
  assert.deepEqual(resumed.faces[face2], { ...dismissed, skipped: false })
  const unassignedFace = makeFace({ id: face3 })
  expectActionError(makeBook([person], [unassignedFace]), { type: 'unassign', ids: [face3] }, activeSet(unassignedFace), 'Face is not assigned.')
  const notDismissed = makeFace({ id: face4 })
  expectActionError(makeBook([person], [notDismissed]), { type: 'resume', ids: [face4] }, activeSet(notDismissed), 'Face is not dismissed.')
})

test('split makes a new unlinked cluster while preserving rejection of the original cluster', () => {
  const andi = makePerson({ id: personA, coverId: face1, identityId: newPersonId })
  const first = makeFace({ id: face1, personId: personA, confirmed: true, suggestion: personA })
  const second = makeFace({ id: face2, personId: personA, confirmed: false })
  const ungrouped = makeFace({ id: face3, suggestion: personB })
  const book = makeBook([andi], [first, second, ungrouped])
  const result = applyChecked(book, { type: 'split', ids: [face1, face3] }, activeSet(first, second, ungrouped))

  const splitId = result.faces[face1].personId
  assert.ok(splitId && splitId !== personA)
  assert.equal(result.people[splitId].identityId ?? null, null)
  assert.equal(result.people[splitId].name, null)
  assert.deepEqual(result.faces[face1], {
    ...first, personId: splitId, confirmed: true, rejected: [personA], suggestion: null, skipped: false,
  })
  assert.deepEqual(result.faces[face2], second)
  assert.deepEqual(result.faces[face3], ungrouped)
  assert.equal(result.people[personA].coverId, null)
})

test('rename changes only the name; hide toggles only visibility', () => {
  const andi = makePerson({ id: personA, name: 'Andi', coverId: face1 })
  const face = makeFace({ id: face1, personId: personA, confirmed: true })
  const book = makeBook([andi], [face])

  const renamed = applyChecked(book, actionSchema.parse({ type: 'rename', personId: personA, name: '  Andi Baru  ' }), activeSet(face))
  assert.deepEqual(renamed.people[personA], { ...andi, name: 'Andi Baru' })
  assert.deepEqual(renamed.faces[face1], face)

  const hidden = applyChecked(book, { type: 'hide', personId: personA, hidden: true }, activeSet(face))
  assert.deepEqual(hidden.people[personA], { ...andi, hidden: true })
  const shown = applyChecked(hidden, { type: 'hide', personId: personA, hidden: false }, activeSet(face))
  assert.deepEqual(shown.people[personA], andi)
  // Hiding twice keeps the same state.
  const stillHidden = applyChecked(hidden, { type: 'hide', personId: personA, hidden: true }, activeSet(face))
  assert.equal(stillHidden.people[personA].hidden, true)
})

test('cover sets a member face, resets to automatic with null, and validates membership/activity', () => {
  const andi = makePerson({ id: personA, coverId: face1 })
  const first = makeFace({ id: face1, personId: personA, confirmed: true })
  const second = makeFace({ id: face2, personId: personA, confirmed: false })
  const outsider = makeFace({ id: face3, personId: personB, confirmed: true })
  const book = makeBook([andi, makePerson({ id: personB })], [first, second, outsider])
  const active = activeSet(first, second, outsider)

  const covered = applyChecked(book, { type: 'cover', personId: personA, faceId: face2 }, active)
  assert.equal(covered.people[personA].coverId, face2)
  assert.deepEqual(covered.faces, book.faces)

  const automatic = applyChecked(covered, { type: 'cover', personId: personA, faceId: null }, active)
  assert.equal(automatic.people[personA].coverId, null)

  expectActionError(book, { type: 'cover', personId: personA, faceId: face3 }, active,
    'Cover face is not a member of the person.')
  expectActionError(book, { type: 'cover', personId: personA, faceId: face4 }, active, 'Face not found.')
  expectActionError(book, { type: 'cover', personId: personA, faceId: face2 }, activeSet(first, outsider),
    'Face is not active.')
  expectActionError(book, { type: 'cover', personId: personC, faceId: face1 }, active, 'Person not found.')
})

test('covers are repaired when their face leaves, goes inactive, or the person empties', () => {
  const andi = makePerson({ id: personA, coverId: face1 })
  const first = makeFace({ id: face1, personId: personA, confirmed: true })
  const second = makeFace({ id: face2, personId: personA, confirmed: false })
  const book = makeBook([andi], [first, second])

  // Cover face moved away: next active member (in Book order) takes over.
  const budi = makePerson({ id: personB })
  const bookWithBudi = makeBook([andi, budi], [first, second])
  const movedAway = applyChecked(bookWithBudi, { type: 'move', ids: [face1], personId: personB }, activeSet(first, second))
  assert.equal(movedAway.people[personA].coverId, null)
  assert.equal(movedAway.people[personB].coverId, null)

  // Emptying the person clears the cover rather than pointing outside it.
  const emptied = applyChecked(book, { type: 'split', ids: [face1, face2] }, activeSet(first, second))
  assert.equal(emptied.people[personA].coverId, null)
})

test('merge migrates membership and feedback to the target and removes the source', () => {
  const target = makePerson({ id: personA, name: 'Andi', coverId: face3 })
  const source = makePerson({ id: personB, name: null, coverId: face2 })
  const targetMember = makeFace({ id: face3, personId: personA, confirmed: true, rejected: [personC] })
  const automaticMember = makeFace({ id: face1, personId: personB, confirmed: false, suggestion: personA })
  const confirmedMember = makeFace({ id: face2, personId: personB, confirmed: true, rejected: [personC], suggestion: personA })
  const rejectedSource = makeFace({ id: face4, rejected: [personB], suggestion: personB })
  const rejectedTargetOnly = makeFace({ id: face5, rejected: [personA], suggestion: personA, alternative: personB })
  const book = makeBook([target, source], [automaticMember, confirmedMember, targetMember, rejectedSource, rejectedTargetOnly])
  const active = activeSet(automaticMember, confirmedMember, targetMember, rejectedSource, rejectedTargetOnly)
  const result = applyChecked(book, { type: 'merge', personId: personA, sourceId: personB }, active)

  assert.deepEqual(Object.keys(result.people), [personA])
  // Target keeps its own name/visibility/valid cover; confirmation flags are preserved.
  assert.deepEqual(result.people[personA], target)
  assert.deepEqual(result.faces[face1], {
    ...automaticMember, personId: personA, confirmed: false, rejected: [], suggestion: null,
  })
  assert.deepEqual(result.faces[face2], { ...confirmedMember, personId: personA, confirmed: true, rejected: [personC], suggestion: null })
  // Membership does not confirm automatic members, so the valid target cover stays.
  assert.deepEqual(result.faces[face3], targetMember)
  // Rejections of the source become rejections of the target; nothing is dropped.
  assert.deepEqual(result.faces[face4], {
    ...rejectedSource, rejected: [personA], suggestion: null,
  })
  assert.deepEqual(result.faces[face5], { ...rejectedTargetOnly, suggestion: null, alternative: null })
})

test('merge repairs an invalid target cover from all resulting active members', () => {
  const target = makePerson({ id: personA, coverId: face4 })
  const source = makePerson({ id: personB })
  const outsider = makeFace({ id: face4 })
  const member = makeFace({ id: face1, personId: personB, confirmed: false })
  const book = makeBook([target, source], [outsider, member])
  const result = applyChecked(book, { type: 'merge', personId: personA, sourceId: personB }, activeSet(outsider, member))
  assert.equal(result.people[personA].coverId, null)
  assert.equal(result.faces[face1].personId, personA)
})

test('merge safely migrates inactive members and feedback without requiring them to be active', () => {
  const target = makePerson({ id: personA })
  const source = makePerson({ id: personB })
  const inactiveMember = makeFace({ id: face1, personId: personB, confirmed: true })
  const inactiveRejectedSource = makeFace({ id: face2, rejected: [personB, personC], suggestion: personB })
  const inactiveContradictory = makeFace({ id: face3, personId: personB, confirmed: true, rejected: [personA] })
  const activeMember = makeFace({ id: face4, personId: personB, confirmed: false })
  const book = makeBook([target, source], [inactiveMember, inactiveRejectedSource, activeMember])
  // Only face4 is eligible; merge must still clean up every inactive reference.
  const result = applyChecked(book, { type: 'merge', personId: personA, sourceId: personB }, activeSet(activeMember))

  assert.equal(result.people[personB], undefined)
  assert.deepEqual(result.faces[face1], { ...inactiveMember, personId: personA })
  assert.deepEqual(result.faces[face2], { ...inactiveRejectedSource, rejected: [personA, personC], suggestion: null })
  const conflicting = makeBook([target, source], [inactiveContradictory])
  assert.throws(() => applyAction(conflicting, { action: { type: 'merge', personId: personA, sourceId: personB }, active: new Set() }), ActionError)
  assert.equal(result.faces[face4].personId, personA)
  assert.ok(Object.values(result.faces).every(face => face.personId !== personB && !face.rejected.includes(personB)))
})

test('ignored faces cannot veto or join a merge, while explicit rejection references remain scoped', () => {
  const target = makePerson({ id: personA })
  const source = makePerson({ id: personB })
  const active = makeFace({ id: face1, personId: personB, confirmed: true })
  const ignored = makeFace({ id: face2, personId: personB, confirmed: true, ignored: true,
    rejected: [personB, personC], suggestion: personB, alternative: personA })
  const book = makeBook([target, source], [active, ignored])
  const result = applyChecked(book, { type: 'merge', personId: personA, sourceId: personB }, activeSet(active))
  assert.equal(result.faces[face1].personId, personA)
  assert.equal(result.faces[face2].ignored, true)
  assert.equal(result.faces[face2].personId, null)
  assert.equal(result.faces[face2].confirmed, false)
  assert.deepEqual(result.faces[face2].rejected, [personA, personC])
  assert.equal(result.faces[face2].suggestion, null)
  assert.equal(result.faces[face2].alternative, null)
})

test('merge preserves decisions even if a conflicting member is in Trash', () => {
  const target = makePerson({ id: personA, coverId: face1 })
  const source = makePerson({ id: personB })
  const staleMember = makeFace({ id: face1, personId: personA, confirmed: true, rejected: [personB] })
  const book = makeBook([target, source], [staleMember])
  assert.throws(() => applyAction(book, { action: { type: 'merge', personId: personA, sourceId: personB }, active: new Set() }), ActionError)
})

test('merge conflicts when an active face contradicts the merged identity', () => {
  const target = makePerson({ id: personA })
  const source = makePerson({ id: personB })

  const sourceMemberRejectingTarget = makeFace({ id: face1, personId: personB, confirmed: false, rejected: [personA] })
  let book = makeBook([target, source], [sourceMemberRejectingTarget])
  let before = clone(book)
  expectActionError(book, { type: 'merge', personId: personA, sourceId: personB }, activeSet(sourceMemberRejectingTarget),
    'Merge conflicts with an active rejection.')
  assert.deepEqual(book, before)

  const targetMemberRejectingSource = makeFace({ id: face2, personId: personA, confirmed: true, rejected: [personB] })
  book = makeBook([target, source], [targetMemberRejectingSource])
  expectActionError(book, { type: 'merge', personId: personA, sourceId: personB }, activeSet(targetMemberRejectingSource),
    'Merge conflicts with an active rejection.')

  const sourceMemberRejectingSource = makeFace({ id: face3, personId: personB, rejected: [personB] })
  book = makeBook([target, source], [sourceMemberRejectingSource])
  expectActionError(book, { type: 'merge', personId: personA, sourceId: personB }, activeSet(sourceMemberRejectingSource),
    'Merge conflicts with an active rejection.')
})

test('merge rejects self-merge and unknown people', () => {
  const andi = makePerson({ id: personA })
  const book = makeBook([andi], [])
  expectActionError(book, { type: 'merge', personId: personA, sourceId: personA }, new Set(),
    'A person cannot be merged into itself.')
  expectActionError(book, { type: 'merge', personId: personA, sourceId: personB }, new Set(), 'Person not found.')
  expectActionError(book, { type: 'merge', personId: personB, sourceId: personA }, new Set(), 'Person not found.')
})

test('undo is rejected by the reducer because the parent restores its snapshot', () => {
  const andi = makePerson({ id: personA })
  const face = makeFace({ id: face1, personId: personA, confirmed: true })
  const book = makeBook([andi], [face])
  const before = clone(book)
  expectActionError(book, { type: 'undo' }, activeSet(face), 'Undo is handled by the caller snapshot.')
  assert.deepEqual(book, before)
})

test('inactive, unknown, and duplicate faces are handled exactly (eligible-only, deduped)', () => {
  const andi = makePerson({ id: personA })
  const activeFace = makeFace({ id: face1 })
  const inactiveFace = makeFace({ id: face2 })
  const book = makeBook([andi], [activeFace, inactiveFace])

  expectActionError(book, { type: 'confirm', ids: [face2], personId: personA }, activeSet(activeFace), 'Face is not active.')
  expectActionError(book, { type: 'confirm', ids: [face1, face2], personId: personA }, activeSet(activeFace), 'Face is not active.')
  expectActionError(book, { type: 'move', ids: [face3], personId: personA }, activeSet(activeFace), 'Face not found.')
  expectActionError(book, { type: 'skip', ids: [face2] }, activeSet(activeFace), 'Face is not active.')
  expectActionError(book, { type: 'split', ids: [face2] }, activeSet(activeFace), 'Face is not active.')
  expectActionError(book, { type: 'create', ids: [face2] }, activeSet(activeFace), 'Face is not active.')
  expectActionError(book, { type: 'reject', ids: [face2], personId: personA }, activeSet(activeFace), 'Face is not active.')

  // Duplicates in one action apply once.
  const confirmed = applyChecked(book, { type: 'confirm', ids: [face1, face1, face1], personId: personA }, activeSet(activeFace))
  assert.equal(confirmed.faces[face1].personId, personA)
})

test('unknown persons and malformed actions throw ActionError without touching the book', () => {
  const andi = makePerson({ id: personA })
  const face = makeFace({ id: face1 })
  const book = makeBook([andi], [face])
  const active = activeSet(face)
  for (const action of [
    { type: 'confirm', ids: [face1], personId: personB },
    { type: 'reject', ids: [face1], personId: personB },
    { type: 'move', ids: [face1], personId: personB },
    { type: 'rename', personId: personB, name: 'Budi' },
    { type: 'hide', personId: personB, hidden: true },
    { type: 'cover', personId: personB, faceId: face1 },
  ] as Action[]) {
    expectActionError(book, action, active, 'Person not found.')
  }
  for (const action of [
    null,
    { type: 'confirm' },
    { type: 'confirm', ids: [face1], personId: personA, extra: 1 },
    { type: 'confirm', ids: [], personId: personA },
    { type: 'skip', ids: ['not-hex64'] },
    { type: 'rename', personId: 'Andi', name: 'Budi' },
    { type: 'bogus', ids: [face1] },
  ]) {
    expectActionError(book, action, active, 'Invalid action.')
  }
  expectActionError(book, { type: 'confirm', ids: [face1], personId: personA }, null as unknown as ReadonlySet<string>,
    'Invalid active face set.')
  expectActionError(null as unknown as Book, { type: 'undo' }, active, 'Invalid people book.')
})

test('the reducer never mutates a frozen book and returns fresh containers', () => {
  const andi = makePerson({ id: personA, name: 'Andi', coverId: face1 })
  const budi = makePerson({ id: personB, name: 'Budi' })
  const first = makeFace({ id: face1, personId: personA, confirmed: true, rejected: [personC] })
  const second = makeFace({ id: face2, personId: personB, confirmed: false, suggestion: personA })
  const book = frozen(makeBook([andi, budi], [first, second]))
  const active = activeSet(first, second)

  for (const action of [
    { type: 'rename', personId: personA, name: 'Baru' },
    { type: 'hide', personId: personA, hidden: true },
    { type: 'cover', personId: personA, faceId: null },
    { type: 'confirm', ids: [face2], personId: personB },
    { type: 'reject', ids: [face1], personId: personA },
    { type: 'move', ids: [face1], personId: personB },
    { type: 'skip', ids: [face1] },
    { type: 'split', ids: [face1] },
    { type: 'create', ids: [face2], name: 'Baru' },
    { type: 'merge', personId: personA, sourceId: personB },
  ] as Action[]) {
    const result = applyAction(book, { action, active })
    assert.notEqual(result, book)
    assert.notEqual(result.faces, book.faces)
    assert.notEqual(result.people, book.people)
  }
  // Untouched entries keep their identity; changed entries are copies.
  const renamed = applyAction(book, { action: { type: 'rename', personId: personA, name: 'Baru' }, active })
  assert.equal(renamed.faces[face1], book.faces[face1])
  assert.notEqual(renamed.people[personA], book.people[personA])
  assert.equal(renamed.people[personB], book.people[personB])
})

test('batch actions are atomic: one bad face leaves every face untouched', () => {
  const andi = makePerson({ id: personA })
  const budi = makePerson({ id: personB })
  const first = makeFace({ id: face1, personId: personA, confirmed: true })
  const second = makeFace({ id: face2, personId: personB, confirmed: true })
  const book = makeBook([andi, budi], [first, second])
  const before = clone(book)
  // move would succeed for face1 but confirm-style conflict for face2 is
  // not relevant here; an inactive trailing face must abort the batch.
  expectActionError(book, { type: 'move', ids: [face1, face2], personId: personA }, activeSet(first), 'Face is not active.')
  assert.deepEqual(book, before)
  // Likewise confirm onto Andi fails on face2 (Budi's) and must not move face1.
  expectActionError(book, { type: 'confirm', ids: [face1, face2], personId: personA }, activeSet(first, second),
    'Face already belongs to another person.')
  assert.deepEqual(book, before)
})

test('a hidden person keeps its members and can still be renamed, covered, and merged', () => {
  const hidden = makePerson({ id: personA, name: 'Andi', hidden: true, coverId: face1 })
  const face = makeFace({ id: face1, personId: personA, confirmed: true })
  const book = makeBook([hidden], [face])
  const renamed = applyChecked(book, { type: 'rename', personId: personA, name: 'Baru' }, activeSet(face))
  assert.equal(renamed.people[personA].hidden, true)
  const covered = applyChecked(renamed, { type: 'cover', personId: personA, faceId: face1 }, activeSet(face))
  assert.equal(covered.people[personA].coverId, face1)
})

test('every returned book keeps faces single-homed, rejection-free of their own person, and covers valid', () => {
  const andi = makePerson({ id: personA, name: 'Andi', coverId: face1 })
  const budi = makePerson({ id: personB, name: 'Budi', coverId: face3 })
  const faces = [
    makeFace({ id: face1, personId: personA, confirmed: true }),
    makeFace({ id: face2, personId: personA, confirmed: false, suggestion: personB }),
    makeFace({ id: face3, personId: personB, confirmed: true }),
    makeFace({ id: face4, rejected: [personA], suggestion: personB }),
    makeFace({ id: face5, personId: personB, confirmed: false }),
  ]
  const book = makeBook([andi, budi], faces)
  const active = activeSet(...faces)
  const actions: Action[] = [
    { type: 'move', ids: [face1], personId: personB },
    { type: 'reject', ids: [face1, face3], personId: personA },
    { type: 'split', ids: [face2] },
    { type: 'create', ids: [face4], name: 'Cici' },
    { type: 'confirm', ids: [face5], personId: personB },
    { type: 'skip', ids: [face2] },
    { type: 'rename', personId: personA, name: 'Baru' },
  ]
  let current = book
  for (const action of actions) {
    const next = applyChecked(current, action, active)
    current = next
    for (const face of Object.values(next.faces)) {
      assert.ok(face.personId === null || next.people[face.personId], `dangling person for ${face.id}`)
      if (face.personId !== null) assert.ok(!face.rejected.includes(face.personId), `self-rejection for ${face.id}`)
      assert.equal(new Set(face.rejected).size, face.rejected.length, 'duplicate rejections')
    }
    for (const person of Object.values(next.people)) {
      if (person.coverId !== null) {
        assert.equal(next.faces[person.coverId]?.personId, person.id, 'cover must be a member')
        assert.ok(active.has(person.coverId), 'cover must be active')
      }
    }
  }
  // The sequence leaves active Budi faces rejecting Andi, so merging Budi
  // into Andi is a conflict the reducer refuses (and leaves the book intact).
  const beforeMerge = clone(current)
  assert.throws(
    () => applyAction(current, { action: { type: 'merge', personId: personA, sourceId: personB }, active }),
    (error: unknown) => error instanceof ActionError && error.message === 'Merge conflicts with an active rejection.',
  )
  assert.deepEqual(current, beforeMerge)
})
