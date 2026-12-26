import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { match } from '../../src/modules/ai/people/match.js'
import type { Book, Calibration, Face, Person } from '../../src/modules/ai/people/types.js'

// Synthetic unit vectors in 2D. `dir(deg)` is unit length; cosines between
// directions equal cos(angle difference), so every score below is exact
// geometry, not a production threshold claim. Calibration is injected.
const CAL: Calibration = { accept: 0.8, review: 0.5, margin: 0.1 }

const dir = (deg: number): number[] => {
  const rad = (deg * Math.PI) / 180
  return [Math.cos(rad), Math.sin(rad)]
}
const person = (id: string, over: Partial<Person> = {}): Person =>
  ({ id, name: null, hidden: false, coverId: null, ...over })
const face = (id: string, over: Partial<Face> = {}): Face => ({
  id, fileId: `file-${id}`, jobId: `job-${id}`, slot: 0, space: 'space-1',
  personId: null, confirmed: false, rejected: [], suggestion: null, skipped: false, ...over,
})
const bookOf = (people: Person[], faces: Face[]): Book => ({
  people: Object.fromEntries(people.map(p => [p.id, p])),
  faces: Object.fromEntries(faces.map(f => [f.id, f])),
})
const vecMap = (entries: [string, number[]][]) => new Map(entries)

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value as object)) deepFreeze(child)
    Object.freeze(value)
  }
  return value
}

test('no-ops return the identical Book: unknown target, skipped, confirmed, missing or bad vector, bad calibration', () => {
  const book = bookOf(
    [person('p1', { name: 'Andi' })],
    [
      face('t'),
      face('s', { skipped: true }),
      face('c', { personId: 'p1', confirmed: true }),
      face('r', { personId: 'p1', confirmed: true }),
      face('a', { personId: 'p1', confirmed: true }),
    ],
  )
  const vectors = vecMap([['t', dir(0)], ['a', dir(0)], ['c', dir(0)], ['r', dir(0)]])
  const cand = new Set(['a'])
  assert.equal(match(book, { target: 'missing', vectors, candidates: cand, calibration: CAL }), book)
  assert.equal(match(book, { target: 's', vectors: vecMap([['s', dir(0)], ['a', dir(0)]]), candidates: cand, calibration: CAL }), book)
  assert.equal(match(book, { target: 'c', vectors: vecMap([['c', dir(0)], ['a', dir(0)]]), candidates: cand, calibration: CAL }), book)
  // Even a perfectly similar other Person must not override the confirmed placement.
  assert.equal(match(book, { target: 'c', vectors: vecMap([['c', dir(0)], ['a', dir(80)]]), candidates: cand, calibration: CAL }), book)
  assert.equal(match(book, { target: 't', vectors: new Map(), candidates: cand, calibration: CAL }), book)
  assert.equal(match(book, { target: 't', vectors: vecMap([['t', []]]), candidates: cand, calibration: CAL }), book)
  assert.equal(match(book, { target: 't', vectors: vecMap([['t', [0, 0]]]), candidates: cand, calibration: CAL }), book)
  assert.equal(match(book, { target: 't', vectors: vecMap([['t', [Number.NaN, 0]]]), candidates: cand, calibration: CAL }), book)
  assert.equal(match(book, { target: 't', vectors: vecMap([['t', dir(0)], ['a', [1]]]), candidates: cand, calibration: CAL }), book)
  for (const bad of [
    { accept: Number.NaN, review: 0.5, margin: 0.1 },
    { accept: 0.8, review: 0.9, margin: 0.1 },
    { accept: 0.8, review: 0.5, margin: -0.1 },
    { accept: Infinity, review: 0.5, margin: 0.1 },
  ] as Calibration[]) assert.equal(match(book, { target: 't', vectors, candidates: cand, calibration: bad }), book)
})

test('strong trusted positive auto-assigns; idempotent and input-immutable', () => {
  const book = deepFreeze(bookOf(
    [person('p1', { name: 'Andi' })],
    [face('t'), face('a', { personId: 'p1', confirmed: true })],
  ))
  const vectors = deepFreeze(vecMap([['t', dir(0)], ['a', dir(0)]]))
  const out = match(book, { target: 't', vectors, candidates: new Set(['a']), calibration: CAL })
  assert.notEqual(out, book)
  assert.equal(out.faces.t.personId, 'p1')
  assert.equal(out.faces.t.confirmed, false)
  assert.equal(out.faces.t.suggestion, null)
  assert.equal(book.faces.t.personId, null)
  assert.equal(out.faces.a, book.faces.a)
  assert.equal(out.people, book.people)
  // Re-running on the result keeps the same placement (churn-free).
  const again = match(out, { target: 't', vectors, candidates: new Set(['a']), calibration: CAL })
  assert.equal(again, out)
})

test('review band suggests; weak evidence leaves unassigned; explicit rejection blocks assign and suggest', () => {
  const mk = (t: Partial<Face>) => bookOf(
    [person('p1')],
    [face('t', t), face('a', { personId: 'p1', confirmed: true })],
  )
  const at = (deg: number) => vecMap([['t', dir(0)], ['a', dir(deg)]])
  const cand = new Set(['a'])
  // cos(60°) = 0.5 -> suggestion only, clears any placement.
  const suggested = match(mk({}), { target: 't', vectors: at(60), candidates: cand, calibration: CAL })
  assert.equal(suggested.faces.t.personId, null)
  assert.equal(suggested.faces.t.suggestion, 'p1')
  // cos(84°) ≈ 0.105 < review, but scored: stale suggestion expires.
  const weak = match(mk({ suggestion: 'p1' }), { target: 't', vectors: at(84), candidates: cand, calibration: CAL })
  assert.equal(weak.faces.t.personId, null)
  assert.equal(weak.faces.t.suggestion, null)
  // cos(0°) = 1, but the owner rejected p1 for this face: hard block.
  const blocked = match(mk({ rejected: ['p1'], suggestion: 'p1' }), { target: 't', vectors: at(0), candidates: cand, calibration: CAL })
  assert.equal(blocked.faces.t.personId, null)
  assert.equal(blocked.faces.t.suggestion, null)
})

test('margin: two plausible Persons send the face to review, not a forced assignment', () => {
  const book = bookOf(
    [person('p1'), person('p2')],
    [
      face('t'),
      face('a', { personId: 'p1', confirmed: true }),
      face('b', { personId: 'p2', confirmed: true }),
    ],
  )
  // Scores: p1 = 1.0, p2 = cos(30°) ≈ 0.866; lead 0.134 is not an issue... use a tighter pair:
  const vectors = vecMap([['t', dir(0)], ['a', dir(20)], ['b', dir(25)]])
  const out = match(book, { target: 't', vectors, candidates: new Set(['a', 'b']), calibration: CAL })
  // p1 ≈ 0.940, p2 ≈ 0.906: above accept but inside margin -> suggested only.
  assert.equal(out.faces.t.personId, null)
  assert.equal(out.faces.t.suggestion, 'p1')
})

test('bootstrap: strong unassigned pair creates one new unnamed Person with both faces; weak pair does not', () => {
  const book = bookOf([], [face('t'), face('u'), face('v')])
  const strong = match(book, { target: 't', vectors: vecMap([['t', dir(0)], ['u', dir(10)], ['v', dir(90)]]), candidates: new Set(['u', 'v']), calibration: CAL })
  const created = Object.values(strong.people)
  assert.equal(created.length, 1)
  assert.equal(created[0].name, null)
  assert.match(created[0].id, /^[0-9a-f-]{36}$/)
  assert.equal(strong.faces.t.personId, created[0].id)
  assert.equal(strong.faces.u.personId, created[0].id)
  assert.equal(strong.faces.t.confirmed, false)
  assert.equal(strong.faces.u.confirmed, false)
  assert.equal(strong.faces.v.personId, null)
  assert.equal(book.people[created[0].id], undefined)

  const weak = match(book, { target: 't', vectors: vecMap([['t', dir(0)], ['u', dir(60)]]), candidates: new Set(['u']), calibration: CAL })
  assert.equal(weak, book)
})

test('bootstrap refuses to merge into or past an existing Person: partner or Person evidence wins by margin', () => {
  // t is near p1 (cos 10°) and far from unassigned u (cos 80°): Person wins, no new Person.
  const nearPerson = bookOf([person('p1')], [
    face('t'), face('a', { personId: 'p1', confirmed: true }), face('u'),
  ])
  const out1 = match(nearPerson, { target: 't', vectors: vecMap([['t', dir(0)], ['a', dir(10)], ['u', dir(80)]]), candidates: new Set(['a', 'u']), calibration: CAL })
  assert.equal(out1.faces.t.personId, 'p1')
  assert.equal(Object.keys(out1.people).length, 1)
  // t is near unassigned u (cos 10°) but only moderately near p1 (cos 40° ≈ 0.766 < accept):
  // the pair beats the scored Person by margin, so bootstrap is allowed.
  const out2 = match(nearPerson, { target: 't', vectors: vecMap([['t', dir(0)], ['a', dir(40)], ['u', dir(10)]]), candidates: new Set(['a', 'u']), calibration: CAL })
  assert.equal(out2.faces.t.personId !== 'p1', true)
  assert.equal(Object.keys(out2.people).length, 2)
  assert.equal(out2.faces.a.personId, 'p1')
})

test('no chaining: automatic members cannot extend a Person; only direct trusted (or sole automatic) evidence counts', () => {
  // t ~ a (automatic p1 member) ~ b (confirmed p1), but t is far from b directly.
  const book = bookOf([person('p1')], [
    face('t'),
    face('a', { personId: 'p1', confirmed: false }),
    face('b', { personId: 'p1', confirmed: true }),
  ])
  // t-a: cos(10°); t-b: cos(80°) ≈ 0.17. Direct trusted evidence is weak, so no
  // assignment through the automatic member a; result is at most a suggestion via b... none.
  const out = match(book, { target: 't', vectors: vecMap([['t', dir(0)], ['a', dir(10)], ['b', dir(80)]]), candidates: new Set(['a', 'b']), calibration: CAL })
  assert.equal(out.faces.t.personId, null)
  assert.equal(out.faces.t.suggestion, null)
  // A Person with only automatic members (bootstrap group) can still grow by direct evidence.
  const autoOnly = bookOf([person('p1')], [face('t'), face('a', { personId: 'p1', confirmed: false })])
  const grown = match(autoOnly, { target: 't', vectors: vecMap([['t', dir(0)], ['a', dir(10)]]), candidates: new Set(['a']), calibration: CAL })
  assert.equal(grown.faces.t.personId, 'p1')
})

test('bounded refs: one wrong automatic member cannot drag a face in, and one confirmed anchor beats many far automatics', () => {
  const book = bookOf([person('p1'), person('p2')], [
    face('t'),
    face('near', { personId: 'p1', confirmed: true }),
    face('far1', { personId: 'p2', confirmed: false }),
    face('far2', { personId: 'p2', confirmed: false }),
    face('far3', { personId: 'p2', confirmed: false }),
  ])
  const vectors = vecMap([['t', dir(0)], ['near', dir(15)], ['far1', dir(70)], ['far2', dir(75)], ['far3', dir(80)]])
  const out = match(book, { target: 't', vectors, candidates: new Set(['near', 'far1', 'far2', 'far3']), calibration: CAL })
  assert.equal(out.faces.t.personId, 'p1')
})

test('same-file conflict: another face in the photo already on the Person caps the result at a suggestion', () => {
  const book = bookOf([person('p1')], [
    face('t', { fileId: 'photo-1' }),
    face('sibling', { fileId: 'photo-1', personId: 'p1', confirmed: true }),
    face('elsewhere', { personId: 'p1', confirmed: true, fileId: 'photo-2' }),
  ])
  const vectors = vecMap([['t', dir(0)], ['sibling', dir(0)], ['elsewhere', dir(5)]])
  const out = match(book, { target: 't', vectors, candidates: new Set(['sibling', 'elsewhere']), calibration: CAL })
  assert.equal(out.faces.t.personId, null)
  assert.equal(out.faces.t.suggestion, 'p1')
  assert.equal(out.faces.sibling.personId, 'p1')
})

test('negative references: dominating rejection blocks the Person; close negative caps at review; clear positive assigns', () => {
  const mk = () => bookOf([person('p1'), person('p2')], [
    face('t'),
    face('pos', { personId: 'p1', confirmed: true }),
    face('neg', { rejected: ['p1'] }),
    face('other', { personId: 'p2', confirmed: true }),
  ])
  // pos similarity (cos 30°) < neg similarity (cos 0°): p1 dominated; 'neg' is
  // itself unassigned, but its pair similarity is vetoed by the stronger
  // negative evidence for the only Person it could join... see below: the
  // pair is blocked because t's best Person evidence is dominated.
  const dominated = match(mk(), {
    target: 't',
    vectors: vecMap([['t', dir(0)], ['pos', dir(30)], ['neg', dir(0)], ['other', dir(80)]]),
    candidates: new Set(['pos', 'neg', 'other']),
    calibration: CAL,
  })
  assert.equal(dominated.faces.t.suggestion, null) // p2: cos(80°) < review
  assert.equal(dominated.faces.t.personId, dominated.faces.neg.personId) // may pair with neg

  // pos cos(10°) ≈ 0.985 vs neg cos(25°) ≈ 0.906: lead < margin -> suggested, not assigned.
  const close = match(mk(), {
    target: 't',
    vectors: vecMap([['t', dir(0)], ['pos', dir(10)], ['neg', dir(25)], ['other', dir(90)]]),
    candidates: new Set(['pos', 'neg', 'other']),
    calibration: CAL,
  })
  assert.equal(close.faces.t.personId, null)
  assert.equal(close.faces.t.suggestion, 'p1')

  // pos cos(10°) vs neg cos(60°): clearly clear -> assigned.
  const clear = match(mk(), {
    target: 't',
    vectors: vecMap([['t', dir(0)], ['pos', dir(10)], ['neg', dir(60)], ['other', dir(90)]]),
    candidates: new Set(['pos', 'neg', 'other']),
    calibration: CAL,
  })
  assert.equal(clear.faces.t.personId, 'p1')
})

test('re-evaluation sticks: incumbent automatic placement survives review-band evidence and absent evidence, moves only on a clear win', () => {
  const book = bookOf([person('p1'), person('p2')], [
    face('t', { personId: 'p1', confirmed: false }),
    face('a', { personId: 'p1', confirmed: true }),
    face('b', { personId: 'p2', confirmed: true }),
  ])
  // Incumbent now only scores cos(60°)=0.5 (review band): kept, not churned to a suggestion.
  const sticky = match(book, { target: 't', vectors: vecMap([['t', dir(0)], ['a', dir(60)]]), candidates: new Set(['a']), calibration: CAL })
  assert.equal(sticky, book)
  // Below review with scored evidence: placement is cleared.
  const dropped = match(book, { target: 't', vectors: vecMap([['t', dir(0)], ['a', dir(84)], ['b', dir(88)]]), candidates: new Set(['a', 'b']), calibration: CAL })
  assert.equal(dropped.faces.t.personId, null)
  // Challenger p2 cleanly wins (1.0 vs incumbent cos(60°)=0.5): moves.
  const moved = match(book, { target: 't', vectors: vecMap([['t', dir(0)], ['a', dir(60)], ['b', dir(0)]]), candidates: new Set(['a', 'b']), calibration: CAL })
  assert.equal(moved.faces.t.personId, 'p2')
  assert.equal(moved.faces.t.confirmed, false)
  // Incumbent with no scored evidence and no strong partner: unchanged.
  const absent = match(book, { target: 't', vectors: vecMap([['t', dir(0)]]), candidates: new Set(), calibration: CAL })
  assert.equal(absent, book)
  // Incumbent member was removed from the Book: placement retained while uncontested.
  const orphan = bookOf([person('p1')], [face('t', { personId: 'p1' })])
  assert.equal(match(orphan, { target: 't', vectors: vecMap([['t', dir(0)]]), candidates: new Set(), calibration: CAL }), orphan)
})

test('an explicit rejection overrides an existing automatic placement on re-evaluation', () => {
  const book = bookOf([person('p1')], [
    face('t', { personId: 'p1', rejected: ['p1'] }),
    face('a', { personId: 'p1', confirmed: true }),
  ])
  const out = match(book, { target: 't', vectors: vecMap([['t', dir(0)], ['a', dir(0)]]), candidates: new Set(['a']), calibration: CAL })
  assert.equal(out.faces.t.personId, null)
  assert.equal(out.faces.t.suggestion, null)
})

test('skipped and cross-space faces are never references or bootstrap partners', () => {
  const book = bookOf([person('p1')], [
    face('t'),
    face('skip', { personId: 'p1', confirmed: true, skipped: true }),
    face('alien', { personId: 'p1', confirmed: true, space: 'other-space' }),
    face('plain'),
  ])
  const vectors = vecMap([['t', dir(0)], ['skip', dir(0)], ['alien', dir(0)], ['plain', dir(70)]])
  const out = match(book, { target: 't', vectors, candidates: new Set(['skip', 'alien', 'plain']), calibration: CAL })
  assert.equal(out, book)
})

test('two different Persons are never merged by re-evaluation, and hidden Persons still score', () => {
  const book = bookOf([person('p1', { hidden: true }), person('p2')], [
    face('t', { personId: 'p1' }),
    face('a', { personId: 'p1', confirmed: true }),
    face('b', { personId: 'p2', confirmed: true }),
  ])
  const out = match(book, { target: 't', vectors: vecMap([['t', dir(0)], ['a', dir(5)], ['b', dir(10)]]), candidates: new Set(['a', 'b']), calibration: CAL })
  assert.deepEqual(Object.keys(out.people).sort(), ['p1', 'p2'])
  assert.equal(out.faces.t.personId, 'p1')
  assert.equal(out.faces.a.personId, 'p1')
  assert.equal(out.faces.b.personId, 'p2')

  const fresh = bookOf([person('p1', { hidden: true })], [
    face('t'), face('a', { personId: 'p1', confirmed: true }),
  ])
  const placed = match(fresh, { target: 't', vectors: vecMap([['t', dir(0)], ['a', dir(5)]]), candidates: new Set(['a']), calibration: CAL })
  assert.equal(placed.faces.t.personId, 'p1')
})

test('bootstrap IDs are fresh UUIDs and do not collide with existing Persons', () => {
  const taken = randomUUID()
  const book = bookOf([person(taken)], [face('t'), face('u')])
  const out = match(book, { target: 't', vectors: vecMap([['t', dir(0)], ['u', dir(5)]]), candidates: new Set(['u']), calibration: CAL })
  const ids = Object.keys(out.people)
  assert.equal(ids.length, 2)
  assert.ok(ids.includes(taken))
  const createdId = ids.find(id => id !== taken)
  assert.ok(createdId)
  assert.match(createdId, /^[0-9a-f-]{36}$/)
  assert.equal(out.faces.t.personId, createdId)
  assert.equal(out.faces.u.personId, createdId)
})

test('a confirmed partner is evidence, not a bootstrap target; a rejected pair partner is not bootstrapped', () => {
  const book = bookOf([], [
    face('t'),
    face('free'),
    face('held', { personId: 'ghost', confirmed: true }),
    face('blocked', { rejected: ['p-later'] }),
  ])
  // 'held' points at a Person absent from the Book: never a bootstrap partner.
  const out = match(book, { target: 't', vectors: vecMap([['t', dir(0)], ['held', dir(0)], ['free', dir(70)]]), candidates: new Set(['held', 'free']), calibration: CAL })
  assert.equal(out, book)
})

test('automatic bootstrap group rejects a transitive chain, including truncated candidates', () => {
  const book = bookOf([person('p')], [face('a', { personId: 'p' }), face('b', { personId: 'p' }), face('c')])
  const vectors = vecMap([['a', dir(0)], ['b', dir(30)], ['c', dir(60)]])
  for (const candidates of [new Set(['a', 'b']), new Set(['b'])]) {
    const next = match(book, { target: 'c', vectors, candidates, calibration: CAL })
    assert.equal(next.faces.c.personId, null)
  }
})
