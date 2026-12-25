import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { isDeepStrictEqual } from 'node:util'
import { grantsSchema, isModelAgnostic, permits, permitsExecution, queueProfile, resultSchema, tasks } from '../../src/modules/ai/tasks.js'

test('v1 contract and task grants are explicit, closed and exact', () => {
  const contract = JSON.parse(readFileSync(new URL('../../../contracts/worker/v1/openapi.json', import.meta.url), 'utf8'))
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
    { ...concrete('image.ocr', 'Reader-A', 'R1'), executionModelId: null, executionModelRevision: null }), true, 'legacy unbound fallback')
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
  const valid = {
    'image.embedding': { vector },
    'face.analysis': { faces: Array(16).fill({ box, score: 1, vector: vector.slice(0, 512) }) },
    'image.object_detection': { objects: [{ label: 'tree', box, score: 0.8 }] },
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
    { faces: [{ box, score: 1, vector: [1], identity: 'no' }] }, { faces: [{ box: [0, 1, 1, 0], score: 1, vector: [1] }] },
    { faces: [{ box, score: 1 }] }, { faces: [{ box, score: 1, vector: [] }] }, { faces: [{ box, score: 1, vector }] },
    { faces: Array(17).fill({ box, score: 1, vector: [1] }) }, { text: 'x'.repeat(8193) }, { caption: ' ' },
  ]) assert.equal(resultSchema.safeParse(invalid).success, false)
})

test('OCR accepts legacy text and bounded strict line detections', () => {
  const line = { text: '😀', box: [0, 0, 1, 1], score: 0.8 }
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
