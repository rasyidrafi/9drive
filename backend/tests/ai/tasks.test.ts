import { beforeAll, onTestFinished, test } from 'bun:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { parseFrameSamples, parseFrameSamplesForProfile } from '../../src/modules/ai/frame-samples.js'
import { mediaAllowsTask } from '../../src/modules/ai/media-task-policy.js'
import { findProfile, getProfile, loadProfileCatalog, profileDigest, profileId, profiles } from '../../src/modules/ai/profiles.js'
import { isAdaptiveFaceProfile } from '../../src/modules/ai/profile-spec.js'
import { grantsSchema, isModelAgnostic, permits, permitsExecution, queueProfile, resultSchema, tasks, validFrameReferences, validateProfileResult } from '../../src/modules/ai/tasks.js'
import { faceGrant, faceQuality, faceVector } from './face-fixture.js'

beforeAll(loadProfileCatalog)

test('video is closed by default and enabling it admits only faces, never a new image task', () => {
  const original = process.env.VIDEO_FACE_ANALYSIS_ENABLED
  onTestFinished(() => {
    if (original === undefined) delete process.env.VIDEO_FACE_ANALYSIS_ENABLED
    else process.env.VIDEO_FACE_ANALYSIS_ENABLED = original
  })
  delete process.env.VIDEO_FACE_ANALYSIS_ENABLED
  for (const task of tasks) {
    for (const type of ['image/png', 'image/webp', 'image/gif']) assert.equal(mediaAllowsTask(type, task), true)
    assert.equal(mediaAllowsTask('video/mp4', task), false)
  }
  process.env.VIDEO_FACE_ANALYSIS_ENABLED = 'true'
  for (const task of [...tasks, 'video.caption', 'image.future']) {
    for (const type of ['video/mp4', 'VIDEO/WEBM', 'video/quicktime']) {
      assert.equal(mediaAllowsTask(type, task), task === 'face.analysis')
    }
    assert.equal(mediaAllowsTask('video/unknown', task), false)
  }
})

test('v2 contract and task grants are explicit, closed and exact', () => {
  const contract = JSON.parse(readFileSync(resolve(__dirname, '../../../contracts/worker/v2/openapi.json'), 'utf8'))
  assert.deepEqual(contract.components.schemas.Task.enum, tasks)
  assert.equal(contract.components.schemas.CompleteJobRequest.properties.result.oneOf.length, tasks.length)
  const profile = { modelId: 'fixture', modelRevision: 'V1' }
  const grant = { ...profile, task: 'image.ocr' }
  for (const invalid of [null, [], [grant, grant], Array(33).fill(grant), ['image.ocr'], [{ ...grant, task: 'video.caption' }]]) {
    assert.equal(grantsSchema.safeParse(invalid).success, false)
  }
  for (const task of tasks) {
    const job = { ...profile, task }
    const worker = { grants: [job, { ...job, modelId: 'Fixture', modelRevision: 'v1' }] }
    assert.equal(permits(worker, job), true)
    assert.equal(permits(worker, { ...job, modelRevision: 'v1' }), false)
    assert.equal(permits(worker, { ...job, modelId: 'Fixture' }), false)
  }
  assert.ok(permits({ grants: [faceGrant] }, faceGrant))
  const unapproved = { ...faceGrant, ...profile }
  assert.ok(grantsSchema.safeParse([unapproved]).success, 'parsing a grant does not approve it')
  assert.equal(findProfile(unapproved), undefined)
  assert.equal(permits({ grants: [faceGrant] }, unapproved), false)
})

test('model-agnostic tasks queue on "" but permits/matchesGrant stay strict; execution binding authorizes leases', () => {
  const agnostic = ['image.ocr', 'image.caption', 'image.classification', 'image.object_detection']
  for (const task of tasks) assert.equal(isModelAgnostic(task), agnostic.includes(task), task)
  for (const other of ['', 'IMAGE.OCR', 'image.ocr ', 'video.caption']) assert.equal(isModelAgnostic(other), false)
  assert.deepEqual(queueProfile(concrete('image.ocr')), { task: 'image.ocr', modelId: '', modelRevision: '' })
  assert.deepEqual(queueProfile(concrete('image.embedding')), concrete('image.embedding'))
  assert.deepEqual(queueProfile(concrete('face.analysis')), concrete('face.analysis'))
  const runner = { grants: [concrete('image.ocr', 'Reader-B', 'R2')] }
  const bound = { ...queueProfile(concrete('image.ocr')), executionModelId: 'Reader-B', executionModelRevision: 'R2' }
  assert.equal(permits(runner, bound), false, 'strict permits sees only the "" queue key')
  assert.equal(permitsExecution(runner, bound), true)
  assert.equal(permitsExecution({ grants: [concrete('image.ocr', 'Reader-A', 'R1')] }, bound), false)
  assert.equal(permitsExecution(runner, { ...bound, executionModelRevision: null }), false, 'half-bound never authorizes')
  assert.equal(permitsExecution({ grants: [concrete('image.ocr', 'Reader-A', 'R1')] },
    { ...concrete('image.ocr', 'Reader-A', 'R1'), executionModelId: null, executionModelRevision: null }), false, 'unbound lease')
  const enc = concrete('image.embedding', 'Enc', 'R1')
  assert.equal(permitsExecution({ grants: [enc] }, { ...enc, executionModelId: 'Other', executionModelRevision: 'R1' }), false,
    'exact tasks never rebind')
})

function concrete(task: string, modelId = 'Reader-A', modelRevision = 'R1') {
  return { task, modelId, modelRevision }
}

test('bounded completions preserve validated data and reject malformed or identifying face fields', () => {
  const box = [0, 0.2, 0.9, 1]
  const vector = Array.from({ length: 2048 }, (_, i) => Math.sin(i))
  const face = { frameIndex: 0, box, score: 1, vector: faceVector(1), quality: faceQuality }
  const valid = {
    'image.embedding': { vector },
    'face.analysis': { faces: Array(16).fill(face) },
    'image.object_detection': { objects: [{ frameIndex: 3, label: 'tree', box, score: 0.8 }] },
    'image.ocr': { text: '  line one\nline two  ' },
    'image.caption': { caption: 'Synthetic caption' },
  }
  for (const [task, result] of Object.entries(valid)) {
    assert.ok(Buffer.byteLength(JSON.stringify({ schemaVersion: 1, result })) < 256 * 1024)
    const completion = resultSchema.parse(result)
    assert.equal(completion.task, task)
    assert.ok(isDeepStrictEqual(result, JSON.parse(completion.json)))
    assert.deepEqual(resultSchema.parse(JSON.parse(JSON.stringify(result))), completion)
    assert.equal(resultSchema.safeParse({ ...result, extra: true }).success, false)
  }
  assert.deepEqual(JSON.parse(resultSchema.parse({ vector: [-0, -0.5, 1] }).json), { vector: [0, -0.5, 1] })
  assert.equal(resultSchema.safeParse({ faces: [] }).success, true)
  for (const invalid of [
    { vector: [] }, { vector: [...vector, 0] }, { vector: [Infinity] }, { vector: [true] },
    { objects: [{ box, score: 1 }] }, { objects: [{ label: 'tree', box, score: 2 }] },
    { faces: [{ ...face, identity: 'no' }] }, { faces: [{ ...face, box: [0, 1, 1, 0] }] },
    { faces: [{ ...face, vector: undefined }] }, { faces: [{ ...face, vector: [] }] },
    { faces: Array(17).fill(face) }, { text: 'x'.repeat(8193) }, { caption: ' ' },
  ]) assert.equal(resultSchema.safeParse(invalid).success, false)
})

test('canonical face envelopes are generic but completion must match the leased profile', () => {
  const a = findProfile(faceGrant)
  assert.ok(a)
  const face = { frameIndex: 0, box: [0, 0, 1, 1], score: 1, vector: faceVector(1), quality: faceQuality }
  for (const vector of [faceVector(0.9995), faceVector(1.0005)]) {
    assert.doesNotThrow(() => validateProfileResult(a, resultSchema.parse({ faces: [{ ...face, vector }] })))
  }
  for (const vector of [[1], faceVector(), faceVector(1.002)]) {
    const structural = resultSchema.parse({ faces: [{ ...face, vector }] })
    assert.throws(() => validateProfileResult(a, structural), /leased AI profile/)
  }
  for (const invalid of [
    { vector: faceVector(Infinity) }, { vector: faceVector(NaN) }, { vector: Array(2049).fill(0) },
    { quality: undefined }, { quality: { ...faceQuality, size: -0.01 } },
    { quality: { ...faceQuality, pose: 1.01 } }, { quality: { ...faceQuality, extra: 1 } },
  ]) assert.ok(!resultSchema.safeParse({ faces: [{ ...face, ...invalid }] }).success)
  assert.doesNotThrow(() => validateProfileResult(a, resultSchema.parse({ faces: [] })))
  assert.throws(() => validateProfileResult(a, resultSchema.parse({ vector: [1] })), /leased AI profile/)
})

test('operator catalogue adds exact profiles without overriding presets', () => {
  const original = process.env.AI_PROFILES
  onTestFinished(() => {
    if (original === undefined) delete process.env.AI_PROFILES
    else process.env.AI_PROFILES = original
  })
  process.env.AI_PROFILES = '[]'
  const a = findProfile(faceGrant)
  assert.ok(a)
  const { id, ...descriptor } = a
  assert.equal(id, profileId(faceGrant))
  assert.equal(getProfile(id), a)
  assert.equal(profileDigest(a), profileDigest({ ...a, label: 'New label', peoplePolicy: null }))
  assert.notEqual(profileDigest(a), profileDigest({ ...a, dimension: 256 }))
  assert.notEqual(profileId({ ...faceGrant, modelRevision: a.modelRevision.toUpperCase() }), id)
  const x = {
    ...descriptor, modelId: 'fixture/x', modelRevision: 'v1', label: 'Test X', dimension: 256,
    video: false, maxFrames: 1, maxFaces: 2, sampling: 'single-v1',
    adapter: 'external', releaseLock: null, peoplePolicy: null,
    artifacts: [{ key: 'test-weights', sha256: '0'.repeat(64) }],
  }
  process.env.AI_PROFILES = JSON.stringify([x])
  const profile = findProfile(x)
  assert.ok(profile)
  const face = { frameIndex: 0, box: [0, 0, 1, 1], score: 1, vector: faceVector(1).slice(0, 256), quality: faceQuality }
  assert.doesNotThrow(() => validateProfileResult(profile, resultSchema.parse({ faces: [] })))
  assert.doesNotThrow(() => validateProfileResult(profile, resultSchema.parse({ faces: [face] })))
  for (const faces of [[{ ...face, vector: faceVector(1) }], [face, face, face], [{ ...face, frameIndex: 1 }]]) {
    assert.throws(() => validateProfileResult(profile, resultSchema.parse({ faces })), /leased AI profile/)
  }
  for (const invalid of [{ ...x, dimension: 2049 }, { ...x, url: 'https://invalid.example' }, { ...x, peoplePolicy: 'unreviewed' }]) {
    process.env.AI_PROFILES = JSON.stringify([invalid])
    assert.throws(profiles, /Invalid AI profile AI_PROFILES/)
  }
  process.env.AI_PROFILES = JSON.stringify([descriptor])
  assert.throws(profiles, /Duplicate AI profile/)
})

test('each real image embedding preset has an exact dimension and unit norm', () => {
  const builtins = [
    { modelId: 'xenova/clip-vit-base-patch32', modelRevision: 'quantized-6b7c52', dimension: 512 },
    { modelId: 'google/siglip2-base-patch16-224', modelRevision: 'cpu-v1', dimension: 768 },
  ]
  for (const { modelId, modelRevision, dimension } of builtins) {
    const profile = findProfile({ task: 'image.embedding', modelId, modelRevision })
    assert.ok(profile)
    const vector = Array.from({ length: dimension }, (_, index) => index === 0 ? 1 : 0)
    assert.doesNotThrow(() => validateProfileResult(profile, resultSchema.parse({ vector })))
    for (const invalid of [vector.slice(0, -1), [...vector, 0], vector.map(() => 0)]) {
      assert.throws(() => validateProfileResult(profile, resultSchema.parse({ vector: invalid })), /leased AI profile/)
    }
    assert.throws(() => validateProfileResult(profile, resultSchema.parse({ faces: [] })), /leased AI profile/)
  }
})

test('spatial results require an issued frame, not just an in-range number', () => {
  const face = { box: [0, 0, 1, 1], score: 1, vector: faceVector(1), quality: faceQuality }
  for (const frameIndex of [undefined, -1, 0.5, 16]) {
    assert.equal(resultSchema.safeParse({ faces: [{ ...face, frameIndex }] }).success, false)
  }
  const structurallyValid = resultSchema.parse({ faces: [{ ...face, frameIndex: 4 }] })
  assert.equal(validFrameReferences(structurallyValid, {
    frameDigests: Array.from({ length: 5 }, (_, timestampMs) => ({ digest: 'a'.repeat(64), timestampMs })) }), false,
  'the default four-frame authorization does not accept a fifth face sample')
  const result = resultSchema.parse({ faces: [{ ...face, frameIndex: 1 }] })
  const samples = [0, 100].map(timestampMs => ({ digest: 'a'.repeat(64), timestampMs }))
  assert.equal(validFrameReferences(result, { frameDigests: null }), false)
  assert.equal(validFrameReferences(result, { frameDigests: ['first'] }), false, 'legacy strings are never upgraded')
  assert.equal(validFrameReferences(result, { frameDigests: samples.slice(0, 1) }), false)
  assert.equal(validFrameReferences(result, { frameDigests: samples }), true)
})

test('adaptive frame manifests and face observations require the exact pinned profile and actual manifest length', () => {
  const adaptiveTuple = {
    task: 'face.analysis',
    modelId: 'nine-drive/yunet-edgeface-s-gamma',
    modelRevision: 'yunet23mar-edgeface-s-gamma-v2',
  }
  const adaptive = findProfile(adaptiveTuple)
  assert.ok(adaptive)
  assert.equal(isAdaptiveFaceProfile(adaptiveTuple), true)
  assert.equal(isAdaptiveFaceProfile({ ...adaptiveTuple, modelRevision: 'retired' }), false)

  const digest = 'a'.repeat(64)
  const samples = (count: number) => Array.from({ length: count }, (_, timestampMs) => ({ digest, timestampMs }))
  for (const count of [1, 4, 5, 8, 12]) {
    assert.equal(parseFrameSamples(samples(count)).length, count)
    assert.equal(parseFrameSamplesForProfile(samples(count)).length, count <= 4 ? count : 0)
    assert.equal(parseFrameSamplesForProfile(samples(count), adaptive).length, count)
  }
  assert.equal(parseFrameSamples(samples(13)).length, 13)
  assert.deepEqual(parseFrameSamples(samples(17)), [])
  const adaptiveFramePolicy = {
    ...adaptiveTuple, maxFrames: 16, sampling: 'face-adaptive-v2', adapter: 'yunet-edgeface-s-gamma-v1',
    releaseLock: 'edgeface-release-v2',
  }
  assert.deepEqual(parseFrameSamplesForProfile(samples(5), { ...adaptiveFramePolicy, maxFrames: 5 }), [],
    'an unknown frame policy cannot expand the unbound limit')

  const box = [0, 0, 1, 1]
  const face = { frameIndex: 11, box, score: 1, vector: faceVector(1), quality: faceQuality }
  const completion = resultSchema.parse({ faces: [face] })
  assert.doesNotThrow(() => validateProfileResult(adaptive, completion))
  assert.equal(validFrameReferences(completion, { frameDigests: samples(12), profile: adaptive }), true)
  assert.equal(validFrameReferences(completion, { frameDigests: samples(11), profile: adaptive }), false, 'indices cannot exceed a short manifest')
  assert.equal(resultSchema.safeParse({ faces: [{ ...face, frameIndex: 16 }] }).success, false)
  assert.equal(resultSchema.safeParse({ objects: [{ frameIndex: 4, box, score: 1, label: 'tree' }] }).success, false)

  const observations = Array.from({ length: 12 }, (_, frameIndex) => ({ frameIndex, box, score: frameIndex === 11 ? 1 : 0.9 }))
  const tracked = resultSchema.parse({ faces: [{ ...face, observations }] })
  assert.doesNotThrow(() => validateProfileResult(adaptive, tracked))
  assert.equal(validFrameReferences(tracked, { frameDigests: samples(12), profile: adaptive }), true)
  assert.equal(resultSchema.safeParse({ faces: [{ ...face, observations: [...observations, observations[0]] }] }).success, false)
  assert.equal(resultSchema.safeParse({ objects: [{ frameIndex: 0, box, score: 1, label: 'tree',
    observations: Array.from({ length: 5 }, (_, frameIndex) => ({ frameIndex, box, score: 1 })) }] }).success, false)
})

test('OCR accepts text and bounded strict line detections', () => {
  const line = { frameIndex: 0, text: '😀', box: [0, 0, 1, 1], score: 0.8 }
  const valid = (lines: { text: string }[]) => resultSchema.safeParse({ text: lines.map(line => line.text).join('\n'), lines }).success
  assert.ok(!resultSchema.safeParse({ text: 'unrelated', lines: [line] }).success)
  assert.ok(!valid([]))
  assert.ok(resultSchema.safeParse({ text: 'legacy' }).success)
  assert.ok(valid(Array(256).fill(line)))
  assert.ok(valid([{ ...line, text: '😀'.repeat(4096) }]))
  assert.ok(!valid([{ ...line, text: '😀'.repeat(4096) }, line]))
  assert.ok(!valid(Array(257).fill(line)))
  for (const invalid of [{ score: 2 }, { box: [0, 0, 0, 1] }, { vector: [1] }, { text: '\ud800' }]) {
    assert.ok(!valid([{ ...line, ...invalid }]))
  }
})

test('observations preserve the exact representative and require delivered frames; only objects require peak score', () => {
  const best = { frameIndex: 0, box: [0, 0, 1, 1], score: 0.8 }
  const other = { ...best, frameIndex: 1, score: 0.7 }
  const tracked = { ...best, observations: [other, best] }
  const face = { ...tracked, vector: faceVector(1), quality: faceQuality }
  const object = { ...tracked, label: 'tree' }
  for (const payload of [{ faces: [face] }, { objects: [object] }]) {
    const result = resultSchema.parse(payload)
    assert.deepEqual(JSON.parse(result.json), payload)
    const samples = [0, 100].map(timestampMs => ({ digest: 'a'.repeat(64), timestampMs }))
    assert.ok(validFrameReferences(result, { frameDigests: samples }))
    assert.ok(!validFrameReferences(result, { frameDigests: [samples[0], null] }))
    assert.ok(!validFrameReferences(result, { frameDigests: [null, samples[1]] }))
    assert.ok(!validFrameReferences(result, { frameDigests: ['first', 'second'] }), 'legacy strings fail closed')
  }
  for (const observations of [
    [best], [best, other, best, other, best], [best, best],
    [other, { ...best, box: [0, 0, 0.9, 1] }], [other, { ...best, score: 0.7 }],
    [best, { ...other, vector: [1] }], [best, { ...other, quality: faceQuality }],
  ]) {
    assert.ok(!resultSchema.safeParse({ faces: [{ ...face, observations }] }).success)
    assert.ok(!resultSchema.safeParse({ objects: [{ ...object, observations }] }).success)
  }
  const higherScore = [best, { ...other, score: 0.9 }]
  assert.ok(resultSchema.safeParse({ faces: [{ ...face, observations: higherScore }] }).success)
  assert.ok(!resultSchema.safeParse({ objects: [{ ...object, observations: higherScore }] }).success)
})

test('frame samples parse strictly: chronological objects only, malformed lists fail closed', () => {
  const digest = 'a'.repeat(64)
  const good = [{ digest, timestampMs: 0 }, { digest, timestampMs: 125 }]
  assert.deepEqual(parseFrameSamples(good), good)
  assert.deepEqual(parseFrameSamples([]), [])
  for (const invalid of [
    null, undefined, 'digest', 0, {}, ['digest'], [{ digest }], [{ timestampMs: 0 }],
    [{ digest: 'short', timestampMs: 0 }], [{ digest: 'A'.repeat(64), timestampMs: 0 }],
    [{ digest, timestampMs: -1 }], [{ digest, timestampMs: 0.5 }], [{ digest, timestampMs: '0' }],
    [{ digest, timestampMs: 0, extra: 1 }], [{ digest, timestampMs: 100 }, { digest, timestampMs: 50 }],
    Array(17).fill({ digest, timestampMs: 0 }),
  ]) assert.deepEqual(parseFrameSamples(invalid), [], JSON.stringify(invalid))
})
