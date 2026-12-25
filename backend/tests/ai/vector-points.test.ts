import assert from 'node:assert/strict'
import test from 'node:test'
import { derivePoints, findSpace, parseSpaces } from '../../src/modules/ai/vector/points.js'
import type { Source } from '../../src/modules/ai/vector/types.js'

const image = { task: 'image.embedding', modelId: 'org/model', modelRevision: 'V1', dimension: 2 }
const face = { ...image, task: 'face.analysis' }
const [imageSpace, faceSpace] = parseSpaces([image, face])
const source: Source = {
  id: 'job-1', userId: 'owner-1', fileId: 'file-1', task: image.task,
  modelId: image.modelId, modelRevision: image.modelRevision, result: { vector: [3, 4] },
}
const detection = { frameIndex: 0, box: [0.1, 0.2, 0.8, 0.9], score: 0.9, vector: [4, 3] }

test('spaces use exact Phase 2 profiles and dimension-bound collection names', () => {
  assert.match(imageSpace.collection, /^nine_vector_[a-f0-9]{64}$/)
  const [reordered] = parseSpaces([{ dimension: 2, modelRevision: 'V1', task: 'image.embedding', modelId: 'org/model' }])
  assert.equal(reordered.collection, imageSpace.collection)
  for (const changed of [face, { ...image, modelId: 'org/Model' }, { ...image, modelRevision: 'v1' }, { ...image, dimension: 3 }]) {
    assert.notEqual(parseSpaces([changed])[0].collection, imageSpace.collection)
  }
  const spaces = [imageSpace, faceSpace]
  assert.equal(findSpace(spaces, source), imageSpace)
  assert.equal(findSpace(spaces, { ...source, task: face.task }), faceSpace)
  assert.equal(findSpace(spaces, { ...source, task: 'image.caption' }), undefined)
  assert.equal(findSpace(spaces, { ...source, modelId: 'org/Model' }), undefined)
  assert.equal(findSpace(spaces, { ...source, modelRevision: 'v1' }), undefined)
  assert.equal(parseSpaces(Array.from({ length: 32 }, (_, i) => ({ ...image, modelRevision: `V${i}` }))).length, 32)
  assert.equal(parseSpaces([{ ...image, dimension: 2048 }, { ...face, dimension: 512 }]).length, 2)
  for (const input of [
    null, [], image, JSON.stringify([image]), Array.from({ length: 33 }, (_, i) => ({ ...image, modelRevision: `V${i}` })),
    [image, image], [image, { ...image, dimension: 3 }], [{ ...image, collection: 'secret' }],
    [{ ...image, task: 'image.ocr' }], [{ ...image, modelId: 'not a model' }], [{ ...image, modelRevision: 'v1\n' }],
    ...[undefined, 0, '2', 1.5, NaN, Infinity, 2049].map(dimension => [{ ...image, dimension }]),
    [{ ...face, dimension: 513 }],
  ]) assert.throws(() => parseSpaces(input), { message: 'Invalid vector spaces configuration' })
})

test('image points are normalized with deterministic IDs and minimal payload', () => {
  const [point] = derivePoints(imageSpace, source)
  assert.match(point.id, /^[a-f0-9]{8}-[a-f0-9]{4}-8[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/)
  assert.deepEqual(point.vector, [0.6, 0.8])
  assert.match(point.payload.fingerprint, /^[a-f0-9]{64}$/)
  assert.deepEqual(point.payload, {
    ownerId: source.userId, jobId: source.id, fileId: source.fileId, slot: 0, fingerprint: point.payload.fingerprint,
  })
  assert.deepEqual(derivePoints(imageSpace, source), [point])

  // Same direction is not necessarily the same stored result.
  const [rescaled] = derivePoints(imageSpace, { ...source, result: { vector: [6, 8] } })
  assert.deepEqual(rescaled.vector, point.vector)
  assert.equal(rescaled.id, point.id)
  assert.notEqual(rescaled.payload.fingerprint, point.payload.fingerprint)

  for (const changed of [{ id: 'job-2' }, { userId: 'owner-2' }, { fileId: 'file-2' }]) {
    const [updated] = derivePoints(imageSpace, { ...source, ...changed })
    assert.notEqual(updated.payload.fingerprint, point.payload.fingerprint)
    assert.equal(updated.id === point.id, !('id' in changed))
  }
  const alternateProfile = { ...image, modelRevision: 'V2' }
  const [updated] = derivePoints(parseSpaces([alternateProfile])[0], { ...source, modelRevision: 'V2' })
  assert.notEqual(updated.payload.fingerprint, point.payload.fingerprint)
})

test('normalization handles extreme finite inputs without losing the norm', () => {
  for (const magnitude of [Number.MIN_VALUE, Number.MAX_VALUE]) {
    const [point] = derivePoints(imageSpace, { ...source, result: { vector: [magnitude, -magnitude] } })
    assert.ok(Math.abs(point.vector[0] - Math.SQRT1_2) < 1e-15)
    assert.equal(point.vector[0], -point.vector[1])
    assert.ok(Math.abs(Math.hypot(...point.vector) - 1) < 1e-15)
  }
})

test('faces use zero-based slots and share a fingerprint of the entire ordered result', () => {
  const second = { ...detection, vector: [0, 2] }
  const faceSource = { ...source, task: face.task, result: { faces: [detection, second] } }
  const points = derivePoints(faceSpace, faceSource)
  assert.deepEqual(points.map(point => point.payload.slot), [0, 1])
  assert.deepEqual(points.map(point => point.vector), [[0.8, 0.6], [0, 1]])
  assert.notEqual(points[0].id, points[1].id)
  assert.equal(points[0].payload.fingerprint, points[1].payload.fingerprint)

  const reordered = [detection, second].map(({ box, score, vector, frameIndex }) => ({ vector, score, box, frameIndex }))
  assert.deepEqual(derivePoints(faceSpace, { ...faceSource, result: { faces: reordered } }), points)
  for (const faces of [[detection, { ...second, score: 0.5 }], [second, detection], [detection]]) {
    const updated = derivePoints(faceSpace, { ...faceSource, result: { faces } })
    assert.deepEqual(updated.map(point => point.id), points.slice(0, faces.length).map(point => point.id))
    for (const point of updated) assert.notEqual(point.payload.fingerprint, points[0].payload.fingerprint)
  }
  assert.deepEqual(derivePoints(faceSpace, { ...faceSource, result: { faces: [] } }), [])
})

test('malformed, incompatible, zero and nonfinite results are rejected without disclosing inputs', () => {
  for (const result of [
    null, 'sensitive result', { faces: [] }, { vector: [1, 1], extra: 'sensitive result' },
    ...[[], [1], [1, 2, 3], [0, -0], [1, NaN], [1, Infinity], [-Infinity, 1], ['1', 2], Array(2)].map(vector => ({ vector })),
  ]) assert.throws(() => derivePoints(imageSpace, { ...source, result }), /^Error: Invalid (vector result|vector dimension|zero vector)$/)

  for (const faces of [
    [{ ...detection, score: 2 }], [{ ...detection, box: [0.4, 0.3, 0.2, 0.1] }],
    [{ ...detection, identity: 'sensitive result' }], Array(17).fill(detection),
  ]) assert.throws(() => derivePoints(faceSpace, { ...source, task: face.task, result: { faces } }), /^Error: Invalid (vector result|vector dimension|zero vector)$/)

  for (const profile of [{ task: face.task }, { modelId: 'another/model' }, { modelRevision: 'v1' }]) {
    assert.throws(() => derivePoints(imageSpace, { ...source, ...profile }), { message: 'Incompatible vector space' })
  }
})

test('invalid individual face vectors do not hide or renumber valid siblings', () => {
  const faces = [{ ...detection, vector: [1] }, detection, { ...detection, vector: [0, 0] }, detection]
  const points = derivePoints(faceSpace, { ...source, task: face.task, result: { faces } })
  assert.deepEqual(points.map(p => p.payload.slot), [1, 3])
})
