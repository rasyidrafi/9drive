import { beforeAll, test } from 'bun:test'
import assert from 'node:assert/strict'
import { findProfile, loadProfileCatalog, profileId } from '../../src/modules/ai/profile-catalog.js'
import { match } from '../../src/modules/ai/people/match.js'
import { cosine } from '../../src/modules/ai/people/match-evidence.js'
import { createRetriever } from '../../src/modules/ai/people/sync-matching.js'
import { observe } from '../../src/modules/ai/people/sync-observations.js'
import { withPeoplePolicy } from '../../src/modules/ai/people/policy.js'
import type { Face, Person } from '../../src/modules/ai/people/types.js'
import { derivePoints, profileSpace } from '../../src/modules/ai/vector/points.js'
import type { Store } from '../../src/modules/ai/vector/types.js'
import type { CurrentSource } from '../../src/modules/ai/vector-source.js'
import { faceGrant, faceProfileId, faceVector } from './face-fixture.js'

beforeAll(loadProfileCatalog)
const userId = 'owner'
const foreignProfileId = profileId({ ...faceGrant, modelId: 'test/foreign-face' })
const person = (id: string): Person => ({ id, name: null, hidden: false, coverId: null, provisional: false })

function faceSpace() {
  const profile = findProfile(faceGrant)
  assert.ok(profile)
  const space = profileSpace(profile)
  assert.ok(space)
  return space
}

function fixture() {
  const space = faceSpace()
  const sources: CurrentSource[] = []
  const faces: Face[] = []
  const pointCache = new Map<string, ReturnType<typeof derivePoints>>()
  const searches: { vector: number[]; offset: number; excludedPointIds: string[] }[] = []
  const people: Record<string, Person> = {}
  let indexCurrent = true
  let unavailable = false
  let foreignHit = false
  let prefilterIgnored = true

  function pointsFor(source: CurrentSource) {
    const cached = pointCache.get(source.id)
    if (cached) return cached
    const points = derivePoints(space, source)
    pointCache.set(source.id, points)
    return points
  }

  function add(score: number, changes: Partial<Face> = {}) {
    const id = `result-${String(sources.length).padStart(4, '0')}`
    const source = {
      ...faceGrant, id, profileId: faceProfileId, indexCollection: space.collection, scopeEpoch: 2,
      userId, fileId: changes.fileId ?? `file-${id}`, completedAt: new Date(0),
      result: { faces: [{
        frameIndex: 0, box: [0.1, 0.2, 0.8, 0.9], score: 0.9,
        quality: { size: 1, sharpness: 1, exposure: 1, pose: 1, visibility: 1 },
        vector: faceVector(score, Math.sqrt(1 - score * score)),
      }] },
      frameDigests: [{ digest: (sources.length + 1).toString(16).padStart(64, '0'), timestampMs: 0 }],
    }
    const observed = withPeoplePolicy(faceProfileId, () => observe(space, source))[0]
    assert.ok(observed)
    const face = { ...observed.face, ...changes }
    faces.push(face)
    sources.push(source)
    if (face.personId !== null) people[face.personId] = person(face.personId)
    return face
  }

  function addSample(source: Face, changes: Partial<Face>) {
    const sample = { ...source, id: `${source.id}-manual`, sampleIndex: 0, ...changes }
    faces.push(sample)
    return sample
  }

  function refreshObservedRows(sourceId: string, observed: ReturnType<typeof observe>) {
    for (const { face } of observed) {
      const existing = faces.find((row) => row.resultId === sourceId && row.slot === face.slot)
      if (!existing) continue
      Object.assign(existing, {
        id: face.id, fileId: face.fileId, resultId: face.resultId, slot: face.slot,
        space: face.space, quality: face.quality, evidenceKey: face.evidenceKey, frames: face.frames,
      })
    }
  }

  function addIgnoredSiblings(sourceFace: Face, count: number) {
    const source = sources.find(({ id }) => id === sourceFace.resultId)
    assert.ok(source)
    const result = source.result as { faces: Array<Record<string, unknown>> }
    const template = result.faces[0]
    assert.ok(template)
    result.faces.push(...Array.from({ length: count }, () => ({ ...template, vector: faceVector(-1, 0) })))
    pointCache.delete(source.id)
    const observed = withPeoplePolicy(faceProfileId, () => observe(space, source))
    refreshObservedRows(source.id, observed)
    const siblings = observed.slice(1).map(({ face }) => ({ ...face, ignored: true, skipped: true }))
    faces.push(...siblings)
    return siblings
  }

  function addSibling(sourceFace: Face, score: number, changes: Partial<Face> = {}) {
    const source = sources.find(({ id }) => id === sourceFace.resultId)
    assert.ok(source)
    const result = source.result as { faces: Array<Record<string, unknown>> }
    const template = result.faces[0]
    assert.ok(template)
    result.faces.push({ ...template, vector: faceVector(score, Math.sqrt(1 - score * score)) })
    pointCache.delete(source.id)
    const observedRows = withPeoplePolicy(faceProfileId, () => observe(space, source))
    const observed = observedRows.at(-1)
    assert.ok(observed)
    refreshObservedRows(source.id, observedRows)
    const sibling = { ...observed.face, ...changes }
    faces.push(sibling)
    if (sibling.personId !== null) people[sibling.personId] = person(sibling.personId)
    return sibling
  }

  const store: Store = {
    async healthy() { return true },
    async ensure() {},
    async replace() {},
    async inspect() { return { state: 'ready', points: sources.length } },
    async remove() {},
    async contains() { return true },
    async count() { return sources.length },
    async search({ space: searchSpace, vector, offset, limit, ownerId, scoreThreshold, excludedPointIds = [] }) {
      assert.equal(ownerId, userId)
      assert.equal(searchSpace.profileId, faceProfileId)
      searches.push({ vector, offset, excludedPointIds })
      if (unavailable) throw new Error('index unavailable')
      const excluded = new Set(excludedPointIds)
      const hits = sources.flatMap(pointsFor)
        .map(({ vector: candidate, ...point }) => ({ ...point, score: cosine(vector, candidate) ?? -1 }))
        .filter((hit) => !excluded.has(hit.id))
        .filter((hit) => hit.score >= (scoreThreshold ?? -1))
        .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
        .slice(offset, offset + limit)
      if (foreignHit && hits[1]) hits[1] = { ...hits[1], payload: { ...hits[1].payload, profileId: foreignProfileId } }
      return hits
    },
  }
  const retrieve = createRetriever({
    async isIndexCurrent() { return indexCurrent },
    async readDecisionSet(scope, limits) {
      assert.equal(scope.userId, userId)
      const people = [...new Set(faces.filter(face => !face.ignored && face.personId !== null &&
        (face.confirmed || face.core) && !face.skipped).map(face => face.personId))]
      if (people.length > limits.identities) return
      const others = faces.filter(face => !face.ignored &&
        (face.personId === null && !face.skipped || face.rejected.length > 0))
      if (others.length > limits.observations) return
      const anchors = people.flatMap(personId => faces.filter(face => !face.ignored && face.personId === personId &&
        (face.confirmed || face.core) && !face.skipped).slice(0, 3))
      return [...others, ...anchors]
    },
    async readAnchors(scope, personIds) {
      assert.equal(scope.userId, userId)
      return faces.filter((face) => face.personId !== null && personIds.includes(face.personId) &&
        (face.confirmed || face.core)).map((face) => ({ ...face, provisional: false }))
    },
    async readResultFaces(scope, resultIds) {
      assert.equal(scope.userId, userId)
      assert.equal(scope.space.profileId, faceProfileId)
      assert.ok(resultIds.length <= 64)
      return faces.filter(({ resultId }) => resultIds.includes(resultId))
    },
    async readFileFaces(scope, { fileIds, limit }) {
      assert.equal(scope.userId, userId)
      return faces.filter(({ fileId }) => fileIds.includes(fileId)).slice(0, limit)
    },
    async loadSources(ownerId, resultIds) {
      assert.equal(ownerId, userId)
      assert.ok(resultIds.length <= 64)
      return sources.filter(({ id }) => resultIds.includes(id))
    },
    async readIgnoredPointIds(scope, limit) {
      assert.equal(scope.userId, userId)
      assert.equal(scope.space.profileId, faceProfileId)
      assert.ok(limit <= 257)
      if (!prefilterIgnored) return []
      const pointsByResult = new Map<string, Map<number, string>>()
      const sourcesById = new Map(sources.map(source => [source.id, source]))
      const ignored = scope.points
        ? faces.filter(face => face.ignored && face.sampleIndex === undefined &&
          scope.points?.some(point => point.resultId === face.resultId && point.slot === face.slot))
        : faces.filter(face => face.ignored && face.sampleIndex === undefined)
      return ignored.flatMap(face => {
        const source = sourcesById.get(face.resultId)
        if (!source) return []
        const points = pointsByResult.get(source.id) ?? new Map(pointsFor(source).map(point => [point.payload.slot, point.id]))
        pointsByResult.set(source.id, points)
        const id = points.get(face.slot)
        return id ? [id] : []
      }).slice(0, limit)
    },
  })

  async function run(target: Face, scopeEpoch = 2) {
    const config = { spaces: [{ ...space, profileId: foreignProfileId }, space], store, intervalMs: 1000 }
    const evidence = await withPeoplePolicy(faceProfileId, () => retrieve({ userId, space, revision: 1, scopeEpoch, config }, target))
    const scoped = faces.filter((face) => evidence.resultIds.includes(face.resultId))
    const book = { people, faces: Object.fromEntries(scoped.map((face) => [face.id, face])) }
    const decision = match(book, { target: target.id, ...evidence })
    return { evidence, book, decision, placement: decision.faces[target.id]?.personId }
  }
  return { add, addSample, run, searches, stale() { indexCurrent = false }, offline() { unavailable = true },
    addForeignHit() { foreignHit = true }, skipIgnoredPrefilter() { prefilterIgnored = false }, addIgnoredSiblings, addSibling }
}

function largePerson() {
  const setup = fixture()
  const target = setup.add(1)
  for (let index = 0; index < 98; index++) setup.add(1, { personId: 'incumbent' })
  for (let index = 0; index < 3; index++) setup.add(0.98, { personId: 'incumbent', core: true })
  return { ...setup, target }
}

test('a 101-member automatic group places from independent anchors rather than all members', async () => {
  const setup = largePerson()
  const { evidence, placement } = await setup.run(setup.target)
  assert.equal(evidence.complete, true)
  assert.deepEqual(setup.searches.map(({ offset }) => offset), [0, 64])
  assert.equal(evidence.candidates.size, 4)
  assert.equal(placement, 'incumbent')
})

test('an ignored observation cannot invalidate matching for other observations on the same file', async () => {
  const setup = largePerson()
  const ignored = setup.add(1, { fileId: setup.target.fileId, ignored: true, skipped: true, rejected: ['incumbent'] })
  const { evidence, placement } = await setup.run(setup.target)
  assert.equal(evidence.complete, true)
  assert.equal(evidence.candidates.has(ignored.id), false)
  assert.equal(evidence.vectors.has(ignored.id), false)
  assert.equal(placement, 'incumbent')
})

test('an ignored vector hit stays valid but is excluded when outside the bounded prefilter', async () => {
  const setup = largePerson()
  const ignored = setup.add(1, { ignored: true, skipped: true, rejected: ['incumbent'] })
  setup.skipIgnoredPrefilter()
  const { evidence, placement } = await setup.run(setup.target)
  assert.equal(evidence.complete, true)
  assert.equal(evidence.candidates.has(ignored.id), false)
  assert.equal(evidence.vectors.has(ignored.id), false)
  assert.equal(placement, 'incumbent')
})

test('ignored target retrieval exposes no vectors from active sibling observations', async () => {
  const setup = fixture()
  const ignored = setup.add(1, { ignored: true, skipped: true })
  setup.addSibling(ignored, 1, { personId: 'active-sibling', confirmed: true, core: true })
  const { evidence } = await setup.run(ignored)
  assert.equal(evidence.complete, true)
  assert.equal(evidence.retry, false)
  assert.deepEqual(evidence.resultIds, [])
  assert.equal(evidence.candidates.size, 0)
  assert.equal(evidence.vectors.size, 0)
})

test('ignored siblings do not consume the active canonical observation cache', async () => {
  const setup = fixture()
  const target = setup.add(1)
  const ignored = [] as Face[]
  for (let index = 0; index < 257; index++) {
    const anchor = setup.add(1, {
      personId: 'incumbent', confirmed: true, core: true, evidenceKey: `anchor-${index}`,
    })
    ignored.push(...setup.addIgnoredSiblings(anchor, 15))
  }
  const { evidence, placement } = await setup.run(target)
  assert.equal(evidence.complete, true)
  assert.equal(evidence.retry, false)
  assert.ok(ignored.every(face => !evidence.candidates.has(face.id) && !evidence.vectors.has(face.id)))
  assert.ok(evidence.candidates.size > 0)
  assert.equal(placement, 'incumbent')
})

test('bounded ignored point exclusion prevents ignored hits from consuming the search result window', async () => {
  const setup = largePerson()
  for (let index = 0; index < 180; index++) setup.add(1, { ignored: true, skipped: true })
  const { evidence, placement } = await setup.run(setup.target)
  assert.equal(evidence.complete, true)
  assert.equal(placement, 'incumbent')
  assert.equal(setup.searches[0]?.excludedPointIds.length, 180)
  assert.deepEqual(setup.searches.map(({ offset }) => offset), [0, 64])
})

test('search pagination passes validated ignored hits without exhausting the evidence budget', async () => {
  const setup = largePerson()
  const ignored = Array.from({ length: 512 }, () => setup.add(1, { ignored: true, skipped: true }))
  for (let index = 0; index < 129; index++) setup.add(1)
  const { evidence } = await setup.run(setup.target)
  assert.equal(evidence.complete, true)
  assert.ok(setup.searches.some(({ offset }) => offset > 256))
  assert.equal(setup.searches[0]?.excludedPointIds.length, 256)
  assert.ok(ignored.every(face => !evidence.candidates.has(face.id) && !evidence.vectors.has(face.id)))
})

test('materialized samples can block co-visible matches but are neither positive nor negative vector references', async () => {
  const independent = largePerson()
  const anchor = independent.add(0.97, { personId: 'incumbent', core: true })
  const manual = independent.addSample(anchor, { personId: 'incumbent', confirmed: true })
  const first = await independent.run(independent.target)
  assert.equal(first.evidence.vectors.has(manual.id), false)
  assert.equal(first.placement, 'incumbent')

  const shared = largePerson()
  const negative = shared.addSample(shared.target, { skipped: true, rejected: ['incumbent'] })
  assert.equal((await shared.run(shared.target)).placement, 'incumbent')
  Object.assign(negative, { personId: 'incumbent', confirmed: true, skipped: false, rejected: [] })
  assert.equal((await shared.run(shared.target)).placement, null)
})

test('automatic merge checks competing identities from every representative of both albums', async () => {
  const setup = fixture()
  const target = setup.add(1, { personId: 'first', core: true })
  setup.add(.99, { personId: 'first', core: true })
  setup.add(.98, { personId: 'first', core: true })
  setup.add(.97, { personId: 'other', core: true })
  setup.add(.96, { personId: 'other', core: true })
  setup.add(.95, { personId: 'other', core: true })
  const { evidence } = await setup.run(target)
  assert.ok(evidence.complete && evidence.mergePeers.has('other'))
  assert.equal(new Set(setup.searches.map(search => search.vector[0])).size, 6)
})

test('later pages cover a hard negative and a runner-up after a burst', async () => {
  const negative = largePerson()
  const veto = negative.add(0.99, { skipped: true, rejected: ['incumbent'] })
  const vetoed = await negative.run(negative.target)
  assert.equal(vetoed.evidence.complete, true)
  assert.equal(vetoed.evidence.candidates.has(veto.id), true)
  assert.equal(vetoed.placement, null)

  const rival = largePerson()
  for (let index = 0; index < 2; index++) rival.add(0.97, { confirmed: true, personId: 'rival' })
  const contested = await rival.run(rival.target)
  assert.equal(contested.evidence.complete, true)
  assert.equal(contested.placement, null)
})

test('a saturated search checks the canonical decision set and does not miss a veto', async () => {
  const setup = fixture()
  const target = setup.add(1, { suggestion: 'incumbent' })
  setup.add(0.95, { confirmed: true, personId: 'incumbent' })
  setup.add(0.95, { confirmed: true, personId: 'incumbent' })
  for (let index = 0; index < 256; index++) setup.add(1, { personId: 'incumbent', evidenceKey: 'burst' })
  setup.add(0.94, { rejected: ['incumbent'] })
  const { evidence, placement } = await setup.run(target)
  assert.equal(evidence.complete, true)
  assert.equal(placement, null)
  // Both the target and its unassigned neighbor receive a reciprocal check.
  assert.deepEqual(setup.searches.map(({ offset }) => offset), [0, 64, 128, 192, 0, 64, 128, 192])
})

test('peripheral hits cannot stop growth and an incomplete decision set cannot authorize it', async () => {
  const setup = largePerson()
  for (let index = 0; index < 300; index++) setup.add(1, { personId: 'incumbent' })
  assert.equal((await setup.run(setup.target)).placement, 'incumbent')
  for (let index = 0; index < 130; index++) setup.add(0.2)
  const deferred = await setup.run(setup.target)
  assert.equal(deferred.evidence.complete, false)
  assert.equal(deferred.placement, null)
})

test('a batch of independent lookalike observations can form a coherent core without treating peers as rivals', async () => {
  const setup = fixture()
  const target = setup.add(1)
  for (let index = 0; index < 9; index++) setup.add(0.93)
  const result = await setup.run(target)
  assert.ok(result.placement)
  assert.equal(result.evidence.expanded.size, 6)
})

test('reciprocal expansion checks the partner against people close to that endpoint', async () => {
  const setup = fixture()
  const target = setup.add(1)
  setup.add(0.95)
  setup.add(0.80, { personId: 'known', confirmed: true })
  const { evidence, placement } = await setup.run(target)
  assert.equal(evidence.complete, true)
  assert.equal(setup.searches.length, 2)
  assert.notDeepEqual(setup.searches[0]?.vector, setup.searches[1]?.vector)
  assert.equal(placement, null)
})

test('duplicate sources do not seed a core, and a clean three-source cohort can', async () => {
  const setup = fixture()
  const target = setup.add(1)
  setup.add(0.90, { evidenceKey: 'burst' })
  setup.add(0.90, { evidenceKey: 'burst' })
  assert.equal((await setup.run(target)).placement, null)
  setup.add(0.90, { evidenceKey: 'independent' })
  const { evidence, placement } = await setup.run(target)
  assert.equal(evidence.complete, true)
  assert.notEqual(placement, null)
})

test('incomplete index does not authorize a placement; same-file conflict still clears an incumbent', async () => {
  const setup = largePerson()
  setup.stale()
  const missed = await setup.run(setup.target)
  assert.equal(missed.evidence.complete, false)
  assert.equal(missed.placement, null)

  const conflict = fixture()
  const target = conflict.add(1, { personId: 'incumbent' })
  conflict.add(0, { fileId: target.fileId, personId: 'incumbent', confirmed: true })
  conflict.offline()
  const result = await conflict.run(target)
  assert.equal(result.evidence.complete, false)
  assert.equal(result.evidence.resultIds.length, 2)
  assert.equal(result.placement, null)
})

test('explicit incumbent and alternate references are fetched outside the score window', async () => {
  const setup = fixture()
  const target = setup.add(1, { personId: 'incumbent', suggestion: 'alternate' })
  const incumbent = setup.add(0.2, { confirmed: true, personId: 'incumbent' })
  const alternate = setup.add(0.4, { confirmed: true, personId: 'alternate' })
  const { evidence } = await setup.run(target)
  assert.equal(evidence.complete, true)
  assert.deepEqual(evidence.candidates, new Set([target.id, incumbent.id, alternate.id]))
})

test('equal known competitors do not choose a winner in either arrival order', async () => {
  for (const order of [['first', 'second'], ['second', 'first']]) {
    const setup = fixture()
    const target = setup.add(1)
    for (const id of order) {
      setup.add(0.89, { personId: id, confirmed: true })
      setup.add(0.89, { personId: id, confirmed: true })
    }
    const { evidence, placement } = await setup.run(target)
    assert.equal(evidence.complete, true)
    assert.equal(placement, null)
  }
})

test('a perfect hit from another profile does not produce complete matching evidence', async () => {
  const setup = largePerson()
  setup.addForeignHit()
  const { evidence, placement } = await setup.run(setup.target)
  assert.equal(evidence.complete, false)
  assert.equal(placement, null)
})

test('a source seen after the matching snapshot changed epochs cannot be used as a query', async () => {
  const setup = largePerson()
  const { evidence } = await setup.run(setup.target, 1)
  assert.equal(evidence.complete, false)
  assert.equal(evidence.retry, true)
  assert.equal(setup.searches.length, 0)
})
