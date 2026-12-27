import assert from 'node:assert/strict'
import test, { before, type TestContext } from 'node:test'
import { prisma } from '../../src/config/prisma.js'
import { derivePoints } from '../../src/modules/ai/vector/points.js'
import { searchEvidence, searchSimilar } from '../../src/modules/ai/vector-search.js'
import type { CurrentSource } from '../../src/modules/ai/vector-source.js'
import type { Hit, Space, Store } from '../../src/modules/ai/vector/types.js'
import { faceSpace, fakeStore, imageSpace, loadVectorCatalog, secondFaceSpace, sourceFor, substitute } from './vector-fixture.js'

before(loadVectorCatalog)

const request = { userId: 'owner-1', input: { resultId: 'result-ref', slot: 0, limit: 10 } }
const config = (store: Store) => ({ store, spaces: [secondFaceSpace, imageSpace, faceSpace], intervalMs: 1000 })

function hit(space: Space, row: CurrentSource, score = 1): Hit {
  const [point] = derivePoints(space, row)
  return { id: point.id, payload: point.payload, score }
}

function installResults(t: TestContext, initial: CurrentSource[]) {
  const rows = new Map(initial.map(row => [row.id, row]))
  substitute(t, prisma, {
    $queryRaw: async (sql: TemplateStringsArray, ...values: unknown[]) => {
      assert.ok(sql.join('?').includes('r.user_id = ? AND r.id IN'))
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

test('query-by-example resolves only its exact profile even for identical face vectors', async t => {
  const ref = sourceFor(faceSpace, { result: faceResult })
  const same = sourceFor(faceSpace, { id: 'same', fileId: 'same-file', result: faceResult })
  const other = sourceFor(secondFaceSpace, { id: 'other', result: faceResult })
  const foreign = sourceFor(faceSpace, { id: 'foreign', userId: 'owner-2', result: faceResult })
  installResults(t, [ref, same, other, foreign])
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

test('paging walks stale hits and rechecks result ownership, fingerprint and published checkpoint', async t => {
  const ref = sourceFor(imageSpace)
  const good = sourceFor(imageSpace, { id: 'current', fileId: 'good' })
  const pending = sourceFor(imageSpace, { id: 'pending', indexCollection: null })
  installResults(t, [ref, good, pending])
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

test('an unavailable checkpoint is not a successful empty search', async t => {
  installResults(t, [sourceFor(imageSpace)])
  const store = fakeStore({ async contains() { return false }, async search() { assert.fail('missing reference point') } })
  await assert.rejects(searchSimilar(config(store), request), { status: 503, message: 'Similarity search is unavailable.' })
})

test('revocation during a store query invalidates the reference even on an empty page', async t => {
  const rows = installResults(t, [sourceFor(imageSpace)])
  const store = fakeStore({ async search() { rows.clear(); return [] } })
  await assert.rejects(searchSimilar(config(store), request), { status: 404, message: 'Similarity reference not found.' })
})

test('missing media, foreign owner and invalid slots are indistinguishable before remote I/O', async t => {
  installResults(t, [sourceFor(imageSpace), sourceFor(imageSpace, { id: 'foreign', userId: 'owner-2' })])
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
  const options = { space: imageSpace, ownerId: row.userId, vector: [0.6, 0.8], floor: 0.8 }
  const run = (hits: Hit[]) => searchEvidence(fakeStore({ async search({ offset, limit }) {
    return hits.slice(offset, offset + limit)
  } }), options)
  assert.equal((await run(many)).saturated, true)
  assert.equal((await run(many.slice(0, 101))).complete, true)
  assert.equal((await run([{ ...base, payload: { ...base.payload, profileId: faceSpace.profileId } }])).complete, false)
})
