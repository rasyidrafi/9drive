import { beforeAll, test } from 'bun:test'
import assert from 'node:assert/strict'
import { derivePoints, findSpace } from '../../src/modules/ai/vector/points.js'
import { faceSpace, imageSpace, loadVectorCatalog, secondFaceSpace, shortFaceSpace, sourceFor } from './vector-fixture.js'

beforeAll(loadVectorCatalog)

const source = sourceFor(imageSpace)
const unit = (dimension: number) => [1, ...Array<number>(dimension - 1).fill(0)]
const detection = {
  frameIndex: 0, box: [0.1, 0.2, 0.8, 0.9], score: 0.9,
  quality: { size: 1, sharpness: 1, exposure: 1, pose: 1, visibility: 1 },
}

test('space resolution is exact, independent of catalog order and never infers a profile from dimensions', () => {
  for (const space of [faceSpace, secondFaceSpace, shortFaceSpace, imageSpace]) {
    assert.match(space.collection, /^nine_vector_[a-f0-9]{64}$/)
  }
  assert.notEqual(faceSpace.collection, secondFaceSpace.collection)
  assert.notEqual(faceSpace.collection, shortFaceSpace.collection)
  assert.equal(findSpace([secondFaceSpace, faceSpace], sourceFor(faceSpace)), faceSpace)
  assert.equal(findSpace([faceSpace], sourceFor(secondFaceSpace)), undefined)
  assert.equal(findSpace([imageSpace], { ...source, modelRevision: 'v1' }), undefined)
  assert.equal(findSpace([imageSpace], { ...source, profileId: faceSpace.profileId }), undefined)
})

test('point IDs are deterministic per immutable result and fingerprints bind canonical payload and lineage', () => {
  const [point] = derivePoints(imageSpace, source)
  assert.match(point.id, /^[a-f0-9]{8}-[a-f0-9]{4}-8[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/)
  assert.deepEqual(point.vector, [0.6, 0.8])
  assert.match(point.payload.fingerprint, /^[a-f0-9]{64}$/)
  assert.deepEqual(point.payload, {
    ownerId: source.userId, resultId: source.id, profileId: source.profileId,
    fileId: source.fileId, slot: 0, fingerprint: point.payload.fingerprint,
  })
  assert.deepEqual(derivePoints(imageSpace, source), [point])
  const [rescaled] = derivePoints(imageSpace, { ...source, result: { vector: [6, 8] } })
  assert.deepEqual(rescaled.vector, point.vector)
  assert.equal(rescaled.id, point.id)
  assert.notEqual(rescaled.payload.fingerprint, point.payload.fingerprint)
  assert.notEqual(derivePoints(imageSpace, { ...source, id: 'result-replacement' })[0].id, point.id)
})

test('normalization handles extreme finite nonzero vectors', () => {
  for (const magnitude of [Number.MIN_VALUE, Number.MAX_VALUE / 2]) {
    const [point] = derivePoints(imageSpace, { ...source, result: { vector: [magnitude, -magnitude] } })
    assert.ok(Math.abs(point.vector[0] - Math.SQRT1_2) < 1e-15)
    assert.equal(point.vector[0], -point.vector[1])
  }
})

test('different face dimensions, zero-face results and canonical slots use their own exact profile', () => {
  const vector = unit(256)
  const first = { ...detection, vector }
  const second = { ...first, score: 0.5 }
  const row = sourceFor(shortFaceSpace, { result: { faces: [first, second] } })
  const points = derivePoints(shortFaceSpace, row)
  assert.deepEqual(points.map(point => point.payload.slot), [0, 1])
  assert.deepEqual(points[0].vector, vector)
  assert.notEqual(points[0].id, points[1].id)
  assert.equal(points[0].payload.fingerprint, points[1].payload.fingerprint)
  const { quality, score, frameIndex, box } = first
  assert.deepEqual(derivePoints(shortFaceSpace, { ...row, result: { faces: [{ quality, score, vector, frameIndex, box }, second] } }), points)
  assert.deepEqual(derivePoints(shortFaceSpace, sourceFor(shortFaceSpace)), [])
  assert.throws(() => derivePoints(faceSpace, row), /Incompatible vector space/)
  assert.throws(() => derivePoints(faceSpace, sourceFor(faceSpace, { result: row.result })))
})

test('malformed, wrong dimension, nonfinite and zero vectors are rejected as whole results', () => {
  for (const vector of [[], [1], [1, 2, 3], [0, -0], [1, NaN], [1, Infinity], ['1', 2], Array(2)]) {
    assert.throws(() => derivePoints(imageSpace, { ...source, result: { vector } }))
  }
  for (const vector of [[1], unit(256), Array<number>(512).fill(0)]) {
    const faces = [{ ...detection, vector: unit(512) }, { ...detection, vector }]
    assert.throws(() => derivePoints(faceSpace, sourceFor(faceSpace, { result: { faces } })))
  }
})
