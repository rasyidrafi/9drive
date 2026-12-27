import assert from 'node:assert/strict'
import { test } from 'bun:test'
import { classificationNodeCount, createBackfillRunner, createMachineLearningApi, validateWorkerDraft, workerActions } from '../../src/modules/ai/machine-learning.ts'

const grant = { task: 'image.embedding', modelId: 'Owner/Model_A', modelRevision: 'v1.2-rc' }
const target = workerId => ({ workerId, grant, profileId: 'profile-a' })
const secondGrant = { ...grant, modelId: 'Model_B' }
const profiles = [grant, secondGrant].map((entry, index) => ({ ...entry, id: `profile-${index + 1}`, approved: true, disposition: 'available' }))
const validDraft = { name: ' Home worker ', grants: profiles.map(({ id, task }) => ({ task, profileId: id })), maxConcurrency: '4' }
const config = { name: 'Home worker', grants: [grant, secondGrant], maxConcurrency: 4 }
const noDelay = async () => {}

test('worker setup validates limits and preserves the exact model pairing', () => {
  assert.deepEqual(validateWorkerDraft(validDraft, profiles), config)
  for (const draft of [
    { name: '   ' }, { name: 'x'.repeat(81) }, { grants: [] }, { grants: [validDraft.grants[0], validDraft.grants[0]] },
    ...[{ task: '' }, { task: 'face.analysis' }, { profileId: 'unknown' }]
      .map(fields => ({ grants: [{ ...validDraft.grants[0], ...fields }] })),
    { maxConcurrency: '' }, { maxConcurrency: '4.5' }, { maxConcurrency: '0' }, { maxConcurrency: '9' },
  ]) assert.equal(typeof validateWorkerDraft({ ...validDraft, ...draft }, profiles), 'string')
  assert.match(validateWorkerDraft(validDraft, [{ ...profiles[0], disposition: 'archived' }, profiles[1]]), /approved, available profile/)
})

test('any-model grants enroll with empty model fields; exact grants keep their pairing', () => {
  const base = { name: 'Home worker', maxConcurrency: '2' }
  assert.deepEqual(validateWorkerDraft({ ...base, grants: [{ task: 'image.ocr', profileId: '' }] }, profiles),
    { name: 'Home worker', grants: [{ task: 'image.ocr', modelId: '', modelRevision: '' }], maxConcurrency: 2 })
  assert.deepEqual(validateWorkerDraft({ ...base, grants: [{ task: 'image.classification', profileId: '' }] }, profiles),
    { name: 'Home worker', grants: [{ task: 'image.classification', modelId: '', modelRevision: '' }], maxConcurrency: 2 })
  assert.match(validateWorkerDraft({ ...base, grants: [{ task: 'image.embedding', profileId: '' }] }, profiles), /approved, available profile/)
})

test('worker actions do not allow bypassing enrollment or undoing revocation', () => {
  assert.deepEqual(workerActions('pending'), ['revoked'])
  assert.deepEqual(workerActions('active'), ['paused', 'revoked'])
  assert.deepEqual(workerActions('paused'), ['active', 'revoked'])
  assert.deepEqual(workerActions('revoked'), [])
})

test('administration uses owner-scoped endpoints, keeps tokens out of URLs and uses no-store for enrollment', async () => {
  const calls = []
  const api = createMachineLearningApi(async (path, options) => {
    calls.push([path, options])
    return path.endsWith('/workers') && options.method === 'POST' ? { worker: {}, enrollmentToken: 'synthetic-token' } : {}
  })
  const { signal } = new AbortController()
  assert.equal(calls.length, 0)
  await api.workers(signal)
  assert.equal((await api.register(config, signal)).enrollmentToken, 'synthetic-token')
  await api.changeWorker('worker/id', 'paused')
  await api.jobs(signal)
  await api.retry('job/id')
  await api.backfill(target('worker-id'), { signal })
  await api.backfill(target('worker-id'), { cursor: 'next-id', signal })
  await api.enqueueImage({ grant: { task: 'image.ocr' } }, 'file-a')
  await api.enqueueImage({ workerId: 'worker-id', grant }, 'file-b')
  assert.deepEqual(calls.map(([url, options]) => [url, options.method ?? 'GET', options.body && JSON.parse(options.body)]), [
    ['/system/ai/workers', 'GET', undefined],
    ['/system/ai/workers', 'POST', config],
    ['/system/ai/workers/worker%2Fid', 'PATCH', { status: 'paused' }],
    ['/system/ai/jobs', 'GET', undefined],
    ['/system/ai/jobs/job%2Fid/retry', 'POST', {}],
    ['/system/ai/backfill', 'POST', { grant, workerId: 'worker-id' }],
    ['/system/ai/backfill', 'POST', { grant, workerId: 'worker-id', cursor: 'next-id' }],
    ['/system/ai/jobs', 'POST', { grant: { task: 'image.ocr' }, fileIds: ['file-a'] }],
    ['/system/ai/jobs', 'POST', { workerId: 'worker-id', grant, fileIds: ['file-b'] }],
  ])
  assert.equal(calls[1][1].cache, 'no-store')
  assert.equal(calls[1][1].signal, signal)
  assert.equal(JSON.stringify(calls).includes('synthetic-token'), false)
})

test('backfill does nothing without consent and follows cursors even across empty batches', async () => {
  const calls = []
  const batches = [
    { queued: 100, nextCursor: 'batch-1' },
    { queued: 0, nextCursor: 'batch-2' },
    { queued: 9, nextCursor: null },
  ]
  const runner = createBackfillRunner(async ({ workerId }, { cursor }) => {
    calls.push([workerId, cursor])
    return batches.shift()
  }, noDelay)
  runner.subscribe(() => {})
  await runner.run(target('worker-a'), false)
  await runner.run(target(''), true)
  assert.deepEqual(calls, [])
  assert.equal(runner.getSnapshot().phase, 'idle')
  await runner.run(target('worker-a'), true)
  await runner.run(target('worker-a'), true)
  assert.deepEqual(calls, [['worker-a', undefined], ['worker-a', 'batch-1'], ['worker-a', 'batch-2']])
  assert.deepEqual(runner.getSnapshot(), { phase: 'complete', target: target('worker-a'), queued: 109, skipped: 0, failed: 0, batches: 3 })
})

test('task-only backfill runs with no worker selected and sends no workerId or model fields', async () => {
  const calls = []
  const runner = createBackfillRunner(async (target, { cursor }) => {
    calls.push([{ ...target }, cursor])
    return { queued: 3, nextCursor: null }
  }, noDelay)
  await runner.run({ grant: { task: 'image.caption' } }, true)
  assert.deepEqual(calls, [[{ grant: { task: 'image.caption' } }, undefined]])
  assert.deepEqual(runner.getSnapshot(), { phase: 'complete', target: { grant: { task: 'image.caption' } }, queued: 3, skipped: 0, failed: 0, batches: 1 })
})

test('pause drains the current batch only; resume is confirmed and bound to the original worker', async () => {
  const pending = Promise.withResolvers()
  const calls = []
  const runner = createBackfillRunner(({ workerId }, { cursor, signal }) => {
    calls.push({ workerId, cursor, signal })
    return calls.length === 1 ? pending.promise : Promise.resolve({ queued: 4, nextCursor: null })
  }, noDelay)
  const run = runner.run(target('worker-a'), true)
  await runner.run(target('worker-a'), true)
  runner.pause()
  assert.equal(runner.getSnapshot().phase, 'pausing')
  assert.equal(calls[0].signal.aborted, false)
  pending.resolve({ queued: 42, nextCursor: 'confirmed-id' })
  await run
  assert.equal(calls.length, 1)
  assert.deepEqual(runner.getSnapshot(), { phase: 'paused', target: target('worker-a'), queued: 42, skipped: 0, failed: 0, batches: 1 })
  await runner.run(target('worker-a'), false)
  await runner.run(target('worker-b'), true)
  await runner.run({ ...target('worker-a'), grant: secondGrant }, true)
  await runner.run({ ...target('worker-a'), profileId: 'profile-b' }, true)
  assert.equal(calls.length, 1)
  await runner.run(target('worker-a'), true)
  assert.equal(calls[1].cursor, 'confirmed-id')
  assert.equal(runner.getSnapshot().queued, 46)
  runner.reset()
  await runner.run(target('worker-b'), true)
  assert.equal(calls[2].cursor, undefined)
  assert.equal(calls[2].workerId, 'worker-b')
})

test('failed or invalid batches retain the last confirmed cursor without exposing response details', async () => {
  const cursors = []
  const runner = createBackfillRunner(async (_, { cursor }) => {
    cursors.push(cursor)
    if (cursors.length === 1) return { queued: 5, nextCursor: 'confirmed-id' }
    if (cursors.length === 2) throw new Error('raw backend detail')
    if (cursors.length === 3) return { queued: 3, nextCursor: 'confirmed-id' }
    if (cursors.length === 4) return { queued: 101, nextCursor: 'unexpected-id' }
    return { queued: 7, nextCursor: null }
  }, noDelay)
  const failed = { phase: 'failed', target: target('worker'), queued: 5, skipped: 0, failed: 0, batches: 1 }
  for (let i = 0; i < 3; i++) {
    await runner.run(target('worker'), true)
    assert.deepEqual(runner.getSnapshot(), failed)
  }
  await runner.run(target('worker'), true)
  assert.deepEqual(cursors, [undefined, 'confirmed-id', 'confirmed-id', 'confirmed-id', 'confirmed-id'])
  assert.equal(runner.getSnapshot().queued, 12)
})

test('leaving Settings aborts the request and ignores a stale response', async () => {
  const pending = Promise.withResolvers()
  let signal
  let calls = 0
  const runner = createBackfillRunner((_, { signal: currentSignal }) => {
    calls++
    signal = currentSignal
    return pending.promise
  }, noDelay)
  const run = runner.run(target('worker'), true)
  runner.cancel()
  assert.equal(signal.aborted, true)
  pending.resolve({ queued: 10, nextCursor: 'unused' })
  await run
  assert.equal(calls, 1)
  assert.deepEqual(runner.getSnapshot(), { phase: 'idle', target: null, queued: 0, skipped: 0, failed: 0, batches: 0 })
})

test('hierarchical classification counts roots and children for the labels summary', () => {
  assert.equal(classificationNodeCount({ labels: [] }), 0)
  assert.equal(classificationNodeCount({ labels: [
    { label: 'animal', score: 0.9, children: [{ label: 'cat', score: 0.8 }, { label: 'other animal', score: 0.1 }] },
    { label: 'person', score: 0.5 },
    { label: 'other', score: 0.1 },
  ] }), 5)
})
