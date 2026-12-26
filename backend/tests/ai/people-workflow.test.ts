import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { applyAction } from '../../src/modules/ai/people/actions.js'
import { peopleConfig } from '../../src/modules/ai/people/config.js'
import { match } from '../../src/modules/ai/people/match.js'
import { digest, inverse, restore } from '../../src/modules/ai/people-repository.js'
import type { Book, Face } from '../../src/modules/ai/people/types.js'
import { views } from '../../src/modules/ai/people/views.js'
import { parseSpaces } from '../../src/modules/ai/vector/points.js'
import type { VectorConfig } from '../../src/modules/ai/vector/types.js'

const profile = { task: 'face.analysis', modelId: 'fixture', modelRevision: 'v2', dimension: 3 }
const spaces = parseSpaces([profile])
const space = spaces[0].collection
const gates = { accept: 0.95, review: 0.8, margin: 0.05 }

test('People requires explicit activation and exact unambiguous calibration; no implicit biometric defaults', t => {
  const config = { spaces, intervalMs: 1000, store: {} } as VectorConfig
  const enabled = { AI_PEOPLE_ENABLED: 'true' }
  assert.equal(peopleConfig(config, {}), undefined)
  assert.equal(peopleConfig(undefined, enabled), undefined)
  assert.equal(peopleConfig(config, enabled)?.rules.size, 0)
  const { modelId, modelRevision, dimension } = profile
  const rule = { modelId, modelRevision, dimension, ...gates }
  const apply = (r: unknown[]) => peopleConfig(config, { ...enabled, AI_PEOPLE_CALIBRATIONS: JSON.stringify(r) })?.rules
  assert.deepEqual(apply([rule])?.get(space), gates)
  t.mock.method(console, 'warn', () => {})
  for (const invalid of [[rule, rule], [{ ...rule, modelRevision: 'v1' }], [{ ...rule, dimension: 4 }],
    [{ ...rule, margin: 0 }], [{ ...rule, review: rule.accept }]]) assert.equal(apply(invalid)?.size, 0)
})

function photo(n: number): Face {
  return { id: digest(n), fileId: randomUUID(), jobId: randomUUID(), slot: 0, space,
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
  const vectors = new Map(observations.map((face, i) => [face.id, i < 92 ? [1,0,0] : [0.87,0.493,0]]))
  vectors.set(heldOut.id, [0.84,0.543,0])
  const decide = (book: Book) => match({ people: book.people, faces: { ...book.faces, [heldOut.id]: heldOut } },
    { target: heldOut.id, vectors, candidates: active, calibration: gates })
  assert.equal(decide(initial).faces[heldOut.id].personId, null)
  const after = decide(corrected)
  assert.equal(after.faces[heldOut.id].personId, budi)
  assert.equal(after.faces[heldOut.id].confirmed, false)
  const inverseEdit = inverse(initial, corrected)
  const undone = restore(after, { active, entry: inverseEdit })
  assert.ok(!undone.people[budi] && undone.faces[heldOut.id].personId === null)
  assert.ok(ids.every(id => undone.faces[id].personId === andi && !undone.faces[id].confirmed))
  active.delete(ids[0])
  assert.throws(() => restore(after, { active, entry: inverseEdit }), /changed/)
})

test('Trash excludes manual covers and suggestions immediately and never leaks hidden groups in review', () => {
  const id = randomUUID()
  const first = { ...photo(1), personId: id, confirmed: true }
  const second = { ...photo(2), personId: id }
  const suggested = { ...photo(3), suggestion: id }
  const book: Book = { people: { [id]: { id, name: null, hidden: false, coverId: first.id } },
    faces: { [first.id]: first, [second.id]: second, [suggested.id]: suggested } }
  const active = new Set(Object.keys(book.faces))
  const dates = new Map(Object.values(book.faces).map(f => [f.fileId, new Date()]))
  const view = () => views({ book, dates, active, need: [], stale: [], indexed: new Set() })
  assert.equal(view().people[0].manualCover, true)
  active.delete(first.id)
  assert.equal(view().people[0].coverId, second.id)
  assert.equal(view().people[0].manualCover, false)
  assert.equal(view().review, 1)
  book.people[id].hidden = true
  assert.equal(view().review, 0)
  book.people[id].hidden = false
  active.delete(second.id)
  assert.equal(view().people[0].coverId, null)
  assert.equal(view().review, 0)
})
