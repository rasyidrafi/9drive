import { beforeAll, onTestFinished, test } from 'bun:test'
import assert from 'node:assert/strict'
import { getProfile, loadProfileCatalog, profileId } from '../../src/modules/ai/profile-catalog.js'
import { faceProfileId, faceVector } from './face-fixture.js'
import type { MatchInput } from '../../src/modules/ai/people/match-evidence.js'
import { match } from '../../src/modules/ai/people/match.js'
import { autoMerge, proposeMerge } from '../../src/modules/ai/people/auto-merge.js'
import { peoplePolicy, withPeoplePolicy } from '../../src/modules/ai/people/policy.js'
import { representatives } from '../../src/modules/ai/people/representatives.js'
import type { Book, Face, Person } from '../../src/modules/ai/people/types.js'

beforeAll(loadProfileCatalog)

function face(id: string, fields: Partial<Face> = {}): Face {
  return { id, fileId: id, resultId: id, slot: 0, space: faceProfileId, confirmed: false, personId: null,
    quality: 0.9, skipped: false, rejected: [], suggestion: null, ...fields }
}

function person(id: string): Person {
  return { id, name: null, hidden: false, coverId: null }
}

function book(faces: Face[], people: Person[] = []): Book {
  return { faces: Object.fromEntries(faces.map((entry) => [entry.id, entry])),
    people: Object.fromEntries(people.map((entry) => [entry.id, entry])) }
}

function direction(degrees: number): number[] {
  const angle = degrees * Math.PI / 180
  return faceVector(Math.cos(angle), Math.sin(angle))
}

function input(target: string, angles: Record<string, number>): MatchInput {
  return { target, complete: true, candidates: new Set(Object.keys(angles).filter((id) => id !== target)),
    vectors: new Map(Object.entries(angles).map(([id, angle]) => [id, direction(angle)])) }
}

test('three independent sources form a stable unnamed core regardless of input order', () => {
  const faces = [face('a'), face('b'), face('c')]
  for (const target of faces) {
    const data = book([...faces].reverse())
    const out = match(data, input(target.id, { c: 20, b: 0, a: -14 }))
    const [group] = Object.values(out.people)
    assert.ok(group)
    assert.equal(group.provisional, false)
    assert.ok(Object.values(out.faces).every((entry) => entry.core && !entry.confirmed && entry.personId === group.id))
  }
})

test('exceptional reciprocal pair is provisional and only an independent core-quality third upgrades it', () => {
  const data = book([face('a'), face('b')])
  const pair = match(data, input('a', { a: 0, b: 8 }))
  const [group] = Object.values(pair.people)
  assert.ok(group?.provisional)
  const add = (entry: Face) => ({ ...pair, faces: { ...pair.faces, c: entry } })
  const angles = { a: 0, b: 8, c: 12 }
  const weak = add(face('c', { quality: 0.4 }))
  assert.equal(match(weak, input('c', angles)), weak)
  const duplicate = add(face('c', { fileId: 'b' }))
  assert.equal(match(duplicate, input('c', angles)), duplicate)
  const upgraded = match(add(face('c')), input('c', angles))
  assert.equal(upgraded.people[group.id]?.provisional, false)
  assert.equal(upgraded.faces.c?.personId, group.id)
  assert.equal(upgraded.faces.c?.core, true)
  assert.equal(upgraded.faces.a, pair.faces.a)
})

test('anonymous pair checks competitors of the other endpoint, including confirmed people', () => {
  const data = book([face('a'), face('b'), face('c', { confirmed: true, personId: 'known' })], [person('known')])
  assert.equal(match(data, input('a', { a: 0, b: 14, c: 29 })), data)
})

test('incomplete, omitted, or malformed vectors cannot authorize a new decision', () => {
  const data = book([face('a'), face('b'), face('c', { confirmed: true, personId: 'known' })], [person('known')])
  const evidence = input('a', { a: 0, b: 14, c: 29 })
  assert.equal(match(data, { ...evidence, complete: false }), data)
  for (const vector of [undefined, [1], faceVector(2), direction(0).map(() => 0), direction(0).map(() => Number.NaN)]) {
    const vectors = new Map(evidence.vectors)
    if (vector) vectors.set('c', vector)
    else vectors.delete('c')
    assert.equal(match(data, { ...evidence, vectors }), data)
  }
})

test('a burst is not independent and exact ties between groups require review', () => {
  const burst = book([face('a', { evidenceKey: 'burst' }), face('b', { evidenceKey: 'burst' }), face('c')])
  assert.equal(match(burst, input('b', { a: -14, b: 0, c: 20 })), burst)
  const captured = book([face('a', { evidenceKey: 'hash-a:1234000' }), face('b', { evidenceKey: 'hash-b:1236000' }), face('c')])
  assert.equal(match(captured, input('b', { a: -14, b: 0, c: 20 })), captured)
  const identical = book([face('a', { evidenceKey: 'same-hash:1234000' }), face('b', { evidenceKey: 'same-hash:' })])
  assert.equal(match(identical, input('b', { a: 0, b: 0 })), identical)

  const data = book([face('t'), face('a', { personId: 'p', confirmed: true }), face('b', { personId: 'q', confirmed: true })], [person('p'), person('q')])
  const out = match(data, input('t', { t: 0, a: 12, b: -12 }))
  assert.equal(out.faces.t?.personId, null)
  assert.equal(out.faces.t?.suggestion, 'p')
  assert.equal(out.faces.t?.alternative, 'q')
})

test('an established 101-member group uses independent cores, not every member or a peripheral bridge', () => {
  const data = book([face('t'), face('a', { personId: 'p', core: true }), face('b', { personId: 'p', core: true }),
    ...Array.from({ length: 99 }, (_, index) => face(`member-${index}`, { personId: 'p' }))], [person('p')])
  const out = match(data, input('t', { t: 0, a: 12, b: 24 }))
  assert.equal(out.faces.t?.personId, 'p')
  assert.ok(!out.faces.t?.core)
  assert.equal(out.faces['member-98'], data.faces['member-98'])
  assert.equal(match(data, input('t', { t: 0, a: 80, b: 85, 'member-0': 0 })), data)
  assert.equal(match(data, input('t', { t: 0, a: 12, 'member-0': 0 })), data)
})

test('low quality placement requires three stronger independent anchors', () => {
  const anchors = ['a', 'b', 'c'].map((id) => face(id, { personId: 'p', core: true }))
  const data = book([face('t', { quality: 0.45 }), ...anchors], [person('p')])
  assert.equal(match(data, input('t', { t: 0, a: 12, b: 18, c: 36 })), data)
  assert.equal(match(data, input('t', { t: 0, a: 12, b: 18, c: 21 })).faces.t?.personId, 'p')
})

test('missing canonical negatives defer and nearby rejected faces veto even after skip', () => {
  const data = book([face('t'), face('a', { personId: 'p', core: true }), face('b', { personId: 'p', core: true }),
    face('x', { rejected: ['p'], skipped: true })], [person('p')])
  assert.equal(match(data, input('t', { t: 0, a: 12, b: 15 })), data)
  assert.equal(match(data, input('t', { t: 0, a: 12, b: 15, x: 5 })), data)
  assert.equal(match(data, input('t', { t: 0, a: 12, b: 15, x: 80 })).faces.t?.personId, 'p')
  const incidental = input('t', { t: 0, a: 12, b: 15, x: 80 })
  assert.equal(match(data, { ...incidental, candidates: new Set(['a']) }).faces.t?.personId, 'p')
})

test('incomplete retrieval preserves a valid suggestion even without its anchors in scope', () => {
  const data = book([face('t', { suggestion: 'p' })], [person('p')])
  assert.equal(match(data, { ...input('t', { t: 0 }), complete: false }), data)
})

test('co-visible tracks block placement, other frames do not, and invalid decisions clear without vectors', () => {
  const anchors = [face('a', { personId: 'p', core: true }), face('b', { personId: 'p', core: true })]
  const sibling = face('sibling', { personId: 'p', fileId: 'video', frames: [0] })
  const data = book([face('t', { fileId: 'video', frames: [0, 2], personId: 'p', suggestion: 'missing' }), sibling, ...anchors], [person('p')])
  const undone = match(data, { ...input('t', {}), complete: false })
  assert.equal(undone.faces.t?.personId, null)
  assert.equal(undone.faces.t?.suggestion, null)
  assert.equal(match(undone, input('t', { t: 0, a: 0, b: 0 })), undone)

  const disjoint = book([face('t', { fileId: 'video', frames: [1, 2] }), sibling, ...anchors], [person('p')])
  assert.equal(match(disjoint, input('t', { t: 0, a: 0, b: 0 })).faces.t?.personId, 'p')
})

test('manual decisions and exclusions win; inherited dictionary entries are not references', () => {
  const named = person('p')
  const anchors = ['a', 'b'].map((id) => face(id, { confirmed: true, personId: 'p' }))
  const excluded = book([face('t', { rejected: ['p'], suggestion: 'p', alternative: 'constructor' }), ...anchors], [named])
  const out = match(excluded, input('t', { t: 0, a: 0, b: 0 }))
  assert.equal(out.faces.t?.personId, null)
  assert.equal(out.faces.t?.suggestion, null)
  assert.equal(out.faces.t?.alternative, null)
  assert.equal(match(out, input('constructor', { constructor: 0 })), out)

  const manual = book([face('t', { personId: 'p', confirmed: true }), ...anchors], [named])
  assert.equal(match(manual, input('t', { t: 90, a: 0, b: 0 })), manual)
})

test('ignored faces do not provide negative evidence, block visible matches, or receive stale matching edits', () => {
  const anchors = [
    face('a', { personId: 'p', core: true }),
    face('b', { personId: 'p', core: true }),
  ]
  const ignoredMember = face('ignored-member', { ignored: true, personId: 'p', fileId: 'video', frames: [0] })
  const ignoredNegative = face('ignored-negative', { ignored: true, rejected: ['p'] })
  const ignoredForeign = face('ignored-foreign', { ignored: true, space: 'other' })
  const target = face('t', { fileId: 'video', frames: [0] })
  const data = book([target, ...anchors, ignoredMember, ignoredNegative, ignoredForeign], [person('p')])
  const out = match(data, input('t', { t: 0, a: 12, b: 15, 'ignored-negative': 0 }))
  assert.equal(out.faces.t?.personId, 'p')

  const ignoredTarget = face('ignored-target', {
    ignored: true, confirmed: true, core: true, personId: 'p', suggestion: 'missing',
  })
  const stale = book([ignoredTarget, ...anchors], [person('p')])
  assert.equal(match(stale, input('ignored-target', { 'ignored-target': 0, a: 0, b: 0 })), stale)
})

test('representatives prefer confirmed independent sources and reject mixed profiles', () => withPeoplePolicy(faceProfileId, () => {
  const confirmed = face('confirmed', { confirmed: true, personId: 'p', quality: 0.5, evidenceKey: 'burst' })
  const core = face('core', { core: true, personId: 'p', quality: 1, evidenceKey: 'burst' })
  const peripheral = face('peripheral', { personId: 'p', quality: 1 })
  const skippedNegative = face('skip', { rejected: ['p'], skipped: true, quality: 1 })
  const refs = Array.from({ length: 16 }, (_, index) => [face(`pos-${index}`, { core: true, personId: 'p' }), face(`neg-${index}`, { rejected: ['p'] })]).flat()
  const faces = [confirmed, core, peripheral, skippedNegative, ...refs]
  const selected = representatives(faces, 'p')
  assert.equal(selected.positive.length, 12)
  assert.equal(selected.negative.length, 12)
  assert.equal(selected.positive[0], confirmed)
  assert.equal(selected.negative[0], skippedNegative)
  assert.ok(!selected.positive.includes(core) && !selected.positive.includes(peripheral))
  assert.deepEqual(representatives([...faces].reverse(), 'p'), selected)
  const other = face('other', { personId: 'p', core: true, space: 'other' })
  assert.deepEqual(representatives([...faces, other], 'p'), { positive: [], negative: [] })
}))

test('identical vectors cannot bridge profiles and an unknown profile has no fallback', () => {
  const data = book([face('a'), face('b', { space: 'other' })])
  assert.equal(match(data, input('a', { a: 0, b: 0 })), data)
  assert.throws(() => withPeoplePolicy('other', () => assert.fail()), /not approved/)
})

test('approved synthetic profiles use their own exact dimensions; analysis-only profiles cannot group', () => {
  const base = getProfile(faceProfileId)
  assert.ok(base?.task === 'face.analysis')
  const { id: _id, ...contract } = base
  const synthetic = { ...contract, modelId: 'test/synthetic-face', dimension: 256,
    label: 'Synthetic Face', adapter: 'external', releaseLock: null }
  const analysisOnly = { ...synthetic, modelId: 'test/analysis-only', peoplePolicy: null }
  const sameDimension = { ...synthetic, modelId: 'test/another-face', dimension: 512 }
  const previous = process.env.AI_PROFILES
  onTestFinished(() => {
    if (previous === undefined) delete process.env.AI_PROFILES
    else process.env.AI_PROFILES = previous
  })
  process.env.AI_PROFILES = JSON.stringify([synthetic, analysisOnly, sameDimension])
  const data = book(['a', 'b'].map(id => face(id, { space: profileId(synthetic) })))
  const request = input('a', { a: 0, b: 0 })
  assert.equal(match(data, request), data)
  const vectors = new Map([...request.vectors].map(([id, vector]) => [id, vector.slice(0, 256)]))
  assert.equal(Object.keys(match(data, { ...request, vectors }).people).length, 1)
  const unapproved = book(['a', 'b'].map(id => face(id, { space: profileId(analysisOnly) })))
  assert.equal(match(unapproved, { ...request, vectors }), unapproved)
  const mixed = book([face('a'), face('b', { space: profileId(sameDimension) })])
  assert.equal(match(mixed, request), mixed)
})

test('async policy scope stays active only inside its callback', async () => {
  assert.throws(peoplePolicy, /requires a profile/)
  await withPeoplePolicy(faceProfileId, async () => {
    await Promise.resolve()
    assert.ok(peoplePolicy().merge > peoplePolicy().create)
    assert.throws(() => withPeoplePolicy('other', () => assert.fail()), /scope mismatch/)
  })
  assert.throws(peoplePolicy, /requires a profile/)
})

test('even very strong local merge evidence needs review when identity links differ', () => {
  const people = [person('p'), person('q')]
  const faces = ['a', 'b', 'c', 'd'].map((id, index) => face(id, { personId: index < 2 ? 'p' : 'q', core: true }))
  const mergeInput = { target: 'p', active: new Set(faces.map(row => row.id)), complete: true,
    vectors: new Map(faces.map(row => [row.id, direction(0)])) }
  const identity = 'identity'
  assert.equal(proposeMerge(book(faces, people), mergeInput)?.needsReview, false)
  assert.equal(proposeMerge(book(faces, [{ ...person('p'), identityId: identity }, person('q')]), mergeInput)?.needsReview, true)
  assert.equal(proposeMerge(book(faces, [{ ...person('p'), identityId: identity }, { ...person('q'), identityId: 'different' }]), mergeInput)?.needsReview, true)
  assert.equal(proposeMerge(book(faces, [{ ...person('p'), identityId: identity }, { ...person('q'), identityId: identity }]), mergeInput)?.needsReview, false)
})

test('ignored members do not alter automatic merge evidence or same-file conflict checks', () => {
  const people = [person('p'), person('q')]
  const faces = ['a', 'b', 'c', 'd'].map((id, index) => face(id, { personId: index < 2 ? 'p' : 'q', core: true }))
  const mergeInput = { target: 'p', active: new Set(faces.map(row => row.id)), complete: true,
    vectors: new Map(faces.map(row => [row.id, direction(0)])) }
  const baseline = proposeMerge(book(faces, people), mergeInput)
  const ignored = face('ignored', { ignored: true, personId: 'q', core: true, fileId: 'a' })
  const ignoredForeign = face('ignored-foreign', { ignored: true, personId: 'other', space: 'other' })
  const withIgnored = proposeMerge(book([...faces, ignored, ignoredForeign], people), {
    ...mergeInput,
    active: new Set([...mergeInput.active, ignored.id, ignoredForeign.id]),
    vectors: new Map([...mergeInput.vectors, [ignored.id, direction(0)] as const,
      [ignoredForeign.id, direction(0)] as const]),
  })
  assert.deepEqual(withIgnored, baseline)

  const merged = autoMerge(book([...faces, ignored, ignoredForeign], people), {
    ...mergeInput,
    active: new Set([...mergeInput.active, ignored.id, ignoredForeign.id]),
    vectors: new Map([...mergeInput.vectors, [ignored.id, direction(0)] as const,
      [ignoredForeign.id, direction(0)] as const]),
  })
  assert.ok(merged)
  assert.equal(merged.book.faces.ignored?.ignored, true)
  assert.equal(merged.book.faces.ignored?.personId, null)
  assert.equal(merged.book.faces.ignored?.core, false)
})
