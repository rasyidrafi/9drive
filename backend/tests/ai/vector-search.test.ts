import { beforeAll, test } from 'bun:test'
import assert from 'node:assert/strict'
import { prisma } from '../../src/config/prisma.js'
import { derivePoints, vectorPointId } from '../../src/modules/ai/vector/points.js'
import { searchEvidence, searchSimilar } from '../../src/modules/ai/vector-search.js'
import { MAX_EXCLUDED_POINT_IDS } from '../../src/modules/ai/vector/types.js'
import {
  MAX_IGNORED_POINT_IDS,
  MAX_IGNORED_SCAN_COUNT,
  type CurrentSource,
} from '../../src/modules/ai/vector-source.js'
import type { Hit, Space, Store } from '../../src/modules/ai/vector/types.js'
import { faceSpace, fakeStore, imageSpace, loadVectorCatalog, secondFaceSpace, sourceFor, substitute } from './vector-fixture.js'

beforeAll(loadVectorCatalog)

const request = { userId: 'owner-1', input: { resultId: 'result-ref', slot: 0, limit: 10 } }
const config = (store: Store) => ({ store, spaces: [secondFaceSpace, imageSpace, faceSpace], intervalMs: 1000 })

function hit(space: Space, row: CurrentSource, score = 1): Hit {
  const [point] = derivePoints(space, row)
  return { id: point.id, payload: point.payload, score }
}

function installResults(
  initial: CurrentSource[],
  ignoredSlots: { resultId: string; slot: number }[] = [],
  prefilterIgnoredSlots = ignoredSlots,
) {
  const rows = new Map(initial.map(row => [row.id, row]))
  let ignoredQueryCount = 0
  substitute(prisma, {
    $queryRaw: async (sql: TemplateStringsArray, ...values: unknown[]) => {
      const query = sql.join('?')
      if (query.includes('FROM ai_people_faces a')) {
        assert.ok(query.includes('a.sample_index = -1 AND a.ignored = TRUE'))
        assert.equal(values.at(-1), MAX_IGNORED_POINT_IDS)
        ignoredQueryCount += 1
        return ignoredQueryCount === 2 ? prefilterIgnoredSlots : ignoredSlots
      }
      assert.ok(query.includes('r.user_id = ? AND r.id IN'))
      assert.equal(values.at(-2), 'owner-1')
      const ids = values.at(-1) as { values: string[] }
      return [...rows.values()].filter(row => row.userId === 'owner-1' && ids.values.includes(row.id))
    },
  })
  return rows
}

const faceResult = { faces: [{
  frameIndex: 0, box: [0, 0, 1, 1], score: 1, vector: [1, ...Array<number>(511).fill(0)],
  quality: { size: 1, sharpness: 1, exposure: 1, pose: 1, visibility: 1 },
}] }
const twoFaceResult = { faces: [
  ...faceResult.faces,
  { ...faceResult.faces[0], vector: [0, 1, ...Array<number>(510).fill(0)] },
] }

test('query-by-example resolves only its exact profile even for identical face vectors', async () => {
  const ref = sourceFor(faceSpace, { result: faceResult })
  const same = sourceFor(faceSpace, { id: 'same', fileId: 'same-file', result: faceResult })
  const other = sourceFor(secondFaceSpace, { id: 'other', result: faceResult })
  const foreign = sourceFor(faceSpace, { id: 'foreign', userId: 'owner-2', result: faceResult })
  installResults([ref, same, other, foreign])
  const store = fakeStore({
    async search(options) {
      assert.equal(options.space.profileId, faceSpace.profileId)
      assert.equal(options.ownerId, ref.userId)
      return [hit(faceSpace, ref), hit(secondFaceSpace, other), hit(faceSpace, foreign), hit(faceSpace, same)]
    },
  })
  assert.deepEqual(await searchSimilar(config(store), request), {
    profileId: faceSpace.profileId,
    matches: [{ fileId: 'same-file', resultId: 'same', slot: 0, score: 1 }],
  })
})

test('raw face similarity excludes only the ignored result slot before ranking and rechecks hits', async () => {
  const ref = sourceFor(faceSpace, { result: faceResult })
  const candidate = sourceFor(faceSpace, { id: 'candidate', fileId: 'candidate-file', result: twoFaceResult })
  installResults([ref, candidate], [{ resultId: candidate.id, slot: 0 }])
  const [ignoredPoint, activePoint] = derivePoints(faceSpace, candidate)
  assert.ok(ignoredPoint && activePoint)
  let sawPrefilter = false
  const store = fakeStore({ async search(options) {
    sawPrefilter = true
    assert.deepEqual(options.excludedPointIds, [ignoredPoint.id])
    return [
      { id: ignoredPoint.id, payload: ignoredPoint.payload, score: 0.99 },
      { id: activePoint.id, payload: activePoint.payload, score: 0.9 },
    ]
  } })
  assert.deepEqual((await searchSimilar(config(store), request)).matches, [
    { fileId: candidate.fileId, resultId: candidate.id, slot: 1, score: 0.9 },
  ])
  assert.ok(sawPrefilter)
})

test('raw face similarity database-rechecks ignored hits beyond the bounded Qdrant prefilter', async () => {
  const ref = sourceFor(faceSpace, { result: faceResult })
  const candidate = sourceFor(faceSpace, { id: 'candidate', fileId: 'candidate-file', result: faceResult })
  installResults([ref, candidate], [{ resultId: candidate.id, slot: 0 }], [])
  const store = fakeStore({ async search(options) {
    assert.equal(options.excludedPointIds, undefined)
    return [hit(faceSpace, candidate)]
  } })
  assert.deepEqual((await searchSimilar(config(store), request)).matches, [])
})

test('an ignored canonical face cannot be used as a raw similarity reference', async () => {
  installResults([sourceFor(faceSpace, { result: faceResult })], [{ resultId: 'result-ref', slot: 0 }])
  const store = fakeStore({
    async contains() { assert.fail('ignored reference reached Qdrant') },
    async search() { assert.fail('ignored reference reached Qdrant') },
  })
  await assert.rejects(searchSimilar(config(store), request), { status: 404 })
})

test('image similarity does not query or pass People exclusions', async () => {
  const ref = sourceFor(imageSpace)
  const candidate = sourceFor(imageSpace, { id: 'image-candidate', fileId: 'image-candidate-file' })
  installResults([ref, candidate], [{ resultId: 'image-candidate', slot: 0 }])
  const store = fakeStore({ async search(options) {
    assert.equal(options.excludedPointIds, undefined)
    return [hit(imageSpace, candidate, 0.8)]
  } })
  assert.deepEqual((await searchSimilar(config(store), request)).matches, [
    { fileId: candidate.fileId, resultId: candidate.id, slot: 0, score: 0.8 },
  ])
})

test('paging walks stale hits and rechecks result ownership, fingerprint and published checkpoint', async () => {
  const ref = sourceFor(imageSpace)
  const good = sourceFor(imageSpace, { id: 'current', fileId: 'good' })
  const pending = sourceFor(imageSpace, { id: 'pending', indexCollection: null })
  installResults([ref, good, pending])
  const stale = Array.from({ length: 100 }, (_, index) => hit(imageSpace, sourceFor(imageSpace, { id: `removed-${index}` })))
  const valid = hit(imageSpace, good, 0.5)
  const spoofed = { ...valid, score: 0.99, payload: { ...valid.payload, fingerprint: 'wrong' } }
  const offsets: number[] = []
  const store = fakeStore({ async search({ offset }) {
    offsets.push(offset)
    return offset === 0 ? stale : [spoofed, hit(imageSpace, pending), valid]
  } })
  assert.deepEqual((await searchSimilar(config(store), request)).matches, [
    { fileId: good.fileId, resultId: good.id, slot: 0, score: 0.5 },
  ])
  assert.deepEqual(offsets, [0, 100])
})

test('an unavailable checkpoint is not a successful empty search', async () => {
  installResults([sourceFor(imageSpace)])
  const store = fakeStore({ async contains() { return false }, async search() { assert.fail('missing reference point') } })
  await assert.rejects(searchSimilar(config(store), request), { status: 503, message: 'Similarity search is unavailable.' })
})

test('revocation during a store query invalidates the reference even on an empty page', async () => {
  const rows = installResults([sourceFor(imageSpace)])
  const store = fakeStore({ async search() { rows.clear(); return [] } })
  await assert.rejects(searchSimilar(config(store), request), { status: 404, message: 'Similarity reference not found.' })
})

test('missing media, foreign owner and invalid slots are indistinguishable before remote I/O', async () => {
  installResults([sourceFor(imageSpace), sourceFor(imageSpace, { id: 'foreign', userId: 'owner-2' })])
  const store = fakeStore({ async contains() { assert.fail('ineligible reference reached remote I/O') } })
  for (const input of [
    { ...request.input, resultId: 'foreign' }, { ...request.input, resultId: 'missing' }, { ...request.input, slot: 1 },
  ]) {
    await assert.rejects(searchSimilar(config(store), { ...request, input }), { status: 404 })
  }
})

test('bounded evidence pages distinguish exhausted, saturated and malformed scope', async () => {
  const row = sourceFor(imageSpace)
  const base = hit(imageSpace, row)
  const many = Array.from({ length: 256 }, (_, index) => ({ ...base, id: `point-${index}` }))
  const options = { space: imageSpace, ownerId: row.userId, vector: [0.6, 0.8], floor: 0.8, excludedPointIds: [] }
  const run = (hits: Hit[]) => searchEvidence(fakeStore({ async search({ offset, limit, excludedPointIds }) {
    assert.deepEqual(excludedPointIds, [])
    return hits.slice(offset, offset + limit)
  } }), options)
  assert.equal((await run(many)).saturated, true)
  assert.equal((await run(many.slice(0, 101))).complete, true)
  assert.equal((await run([{ ...base, payload: { ...base.payload, profileId: faceSpace.profileId } }])).complete, false)
})

test('face evidence passes the bounded ignored point set to Qdrant before ranking', async () => {
  const options = {
    space: faceSpace,
    ownerId: 'owner-1',
    vector: Array<number>(512).fill(0),
    floor: 0.8,
    excludedPointIds: [vectorPointId('ignored-face', 2)],
  }
  options.vector[0] = 1
  let sawPrefilter = false
  const result = await searchEvidence(fakeStore({ async search(searchOptions) {
    sawPrefilter = true
    assert.deepEqual(searchOptions.excludedPointIds, [vectorPointId('ignored-face', 2)])
    return []
  } }), options)
  assert.deepEqual(result, { hits: [], complete: true })
  assert.ok(sawPrefilter)
})

test('evidence search validates overflow pages and budgets past ignored hits', async () => {
  const ignored = Array.from({ length: 512 }, (_, index) => {
    const source = sourceFor(faceSpace, { id: `ignored-${index}`, fileId: `file-${index}`, result: faceResult })
    return hit(faceSpace, source, 1 - index / 10_000)
  })
  const eligible = hit(faceSpace, sourceFor(faceSpace, {
    id: 'eligible-after-ignored', fileId: 'eligible-file', result: faceResult,
  }), 0.5)
  const ignoredIds = new Set(ignored.map(candidate => candidate.id))
  const prefetched = ignored.slice(0, MAX_IGNORED_POINT_IDS).map(candidate => candidate.id)
  const searched: number[] = []
  const result = await searchEvidence(fakeStore({ async search(options) {
    assert.equal(options.excludedPointIds?.length, 256)
    searched.push(options.offset)
    const ranked = [...ignored, eligible].filter(candidate => !options.excludedPointIds?.includes(candidate.id))
    return ranked.slice(options.offset, options.offset + options.limit)
  } }), {
    space: faceSpace,
    ownerId: 'owner-1',
    vector: [1, ...Array<number>(511).fill(0)],
    floor: 0.4,
    excludedPointIds: prefetched,
    readIgnoredPointIds: async ({ points }, limit) => {
      assert.ok(points)
      assert.ok(points.length <= 64)
      assert.equal(limit, points.length)
      return points.filter(({ resultId }) => resultId.startsWith('ignored-'))
        .map(({ resultId, slot }) => vectorPointId(resultId, slot))
        .filter(id => ignoredIds.has(id))
    },
  })
  assert.deepEqual(result, { hits: [eligible], complete: true })
  assert.deepEqual(searched, [0, 64, 128, 192, 256])
})

test('ignored overflow preserves the 256 active-hit saturation cutoff and ranking', async () => {
  const active = Array.from({ length: 256 }, (_, index) =>
    hit(faceSpace, sourceFor(faceSpace, {
      id: `active-${index}`, fileId: `active-file-${index}`, result: faceResult,
    }), 0.9 - index / 1_000))
  const ignored = Array.from({ length: MAX_IGNORED_POINT_IDS }, (_, index) =>
    vectorPointId(`ignored-overflow-${index}`, 0))
  const scan = (
    excludedPointIds: string[],
    readIgnoredPointIds?:
      (scope: { userId: string; space: Space; points?: readonly { resultId: string; slot: number }[] }, limit: number) => Promise<string[]>,
    includeIgnoredPoint = false,
  ) => {
    const searched: number[] = []
    const overflowIgnored: Hit = {
      id: ignored[MAX_EXCLUDED_POINT_IDS]!, payload: {
        ownerId: 'owner-1', profileId: faceSpace.profileId, resultId: `ignored-overflow-${MAX_EXCLUDED_POINT_IDS}`,
        fileId: 'ignored-file', slot: 0, fingerprint: 'ignored-fingerprint',
      }, score: 1,
    }
    const ranked = [...(includeIgnoredPoint ? [overflowIgnored] : []), ...active]
    return {
      searched,
      run: searchEvidence(fakeStore({ async search(options) {
        searched.push(options.offset)
        const filtered = ranked.filter(candidate => !options.excludedPointIds?.includes(candidate.id))
        return filtered.slice(options.offset, options.offset + options.limit)
      } }), {
        space: faceSpace,
        ownerId: 'owner-1',
        vector: [1, ...Array<number>(511).fill(0)],
        floor: 0.5,
        excludedPointIds,
        ...(readIgnoredPointIds ? { readIgnoredPointIds } : {}),
      }),
    }
  }
  const baseline = scan([])
  const withIgnored = scan(ignored, async ({ points }) =>
    (points ?? []).filter(({ resultId }) => resultId.startsWith('ignored-overflow-'))
      .map(({ resultId, slot }) => vectorPointId(resultId, slot)), true)
  const plain = await baseline.run
  const ignoredResult = await withIgnored.run
  assert.equal(plain.complete, false)
  assert.equal(plain.saturated, true)
  assert.equal(ignoredResult.complete, false)
  assert.equal(ignoredResult.saturated, true)
  const expectedIds = plain.hits.map(candidate => candidate.id)
  const actualIds = ignoredResult.hits.map(candidate => candidate.id)
  assert.deepEqual({
    missing: expectedIds.filter(id => !actualIds.includes(id)),
    extra: actualIds.filter(id => !expectedIds.includes(id)),
  }, { missing: [], extra: [] })
  assert.deepEqual(actualIds, expectedIds)
  assert.equal(plain.hits.length, 256)
  assert.equal(ignoredResult.hits.length, 256)
  assert.deepEqual(baseline.searched, [0, 64, 128, 192])
  assert.deepEqual(withIgnored.searched, [0, 64, 128, 192, 256])
})

test('evidence search stops at the ignored scan cap and reports saturation', async () => {
  const candidates = Array.from({ length: MAX_IGNORED_SCAN_COUNT + 352 }, (_, index) => {
    const resultId = `overflow-${index}`
    const point = vectorPointId(resultId, 0)
    return {
      id: point,
      payload: {
        ownerId: 'owner-1', profileId: faceSpace.profileId, resultId, fileId: `file-${index}`,
        slot: 0, fingerprint: 'fingerprint',
      },
      score: 1,
    } satisfies Hit
  })
  const searched: number[] = []
  const result = await searchEvidence(fakeStore({ async search(options) {
    searched.push(options.offset)
    return candidates.slice(options.offset, options.offset + options.limit)
  } }), {
    space: faceSpace,
    ownerId: 'owner-1',
    vector: [1, ...Array<number>(511).fill(0)],
    floor: 0.8,
    excludedPointIds: Array.from({ length: MAX_IGNORED_POINT_IDS }, (_, index) => vectorPointId(`known-${index}`, 0)),
    readIgnoredPointIds: async ({ points }) =>
      (points ?? []).map(({ resultId, slot }) => vectorPointId(resultId, slot)),
  })
  assert.deepEqual(result, { hits: [], complete: false, saturated: true })
  assert.equal(searched.length, 318)
})

test('an explicit empty evidence exclusion list skips the ignored-face database lookup', async () => {
  substitute(prisma, { $queryRaw: async () => assert.fail('explicit exclusions should skip database reads') })
  const result = await searchEvidence(fakeStore({ async search(options) {
    assert.deepEqual(options.excludedPointIds, [])
    return []
  } }), {
    space: faceSpace,
    ownerId: 'owner-1',
    vector: [1, ...Array<number>(511).fill(0)],
    floor: 0.8,
    excludedPointIds: [],
  })
  assert.deepEqual(result, { hits: [], complete: true })
})
