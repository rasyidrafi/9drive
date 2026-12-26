import assert from 'node:assert/strict'
import test from 'node:test'
import {
  createMachineLearningApi, defaultPolicyDraft, isPolicyDirty, jobActions, mergeFileTasks,
  policyDraft, validatePolicyDraft, workerErrorText,
  isModelAgnosticTask, describeGrant, describeJob, jobModelText, reprocessDescription,
  reprocessedFeedback, taskIsAvailable,
} from '../../src/modules/ai/machine-learning.ts'

const noSignal = new AbortController().signal
const job = (status, task = 'image.ocr') => ({
  id: `id-${status}`, fileId: 'file-a', task, status, attempt: 1,
  modelId: 'local/reader', modelRevision: 'v2', errorCode: null, updatedAt: '2026-01-01T00:00:00Z', result: null,
})

test('policy draft defaults to all six tasks blank and disabled, and fills gaps from the server', () => {
  const empty = defaultPolicyDraft()
  assert.equal(empty.consent, false)
  assert.equal(empty.faceConsent, false)
  assert.equal(empty.tasks.length, 6)
  assert.ok(empty.tasks.every((row) => !row.enabled && row.modelId === '' && row.modelRevision === ''))
  const filled = policyDraft({
    consent: true, faceConsent: true,
    tasks: [
      { task: 'image.ocr', enabled: true, modelId: 'local/reader', modelRevision: 'v2' },
      { task: 'image.ocr', enabled: false, modelId: 'dup', modelRevision: 'v1' },
      { task: 'image.embedding', enabled: true, modelId: 'local/encoder', modelRevision: 'v1' },
      { task: 'unknown.task', enabled: true, modelId: 'x', modelRevision: 'y' },
    ],
  })
  assert.equal(filled.tasks.length, 6)
  assert.deepEqual(filled.tasks.find((row) => row.task === 'image.ocr'), { task: 'image.ocr', enabled: true, modelId: '', modelRevision: '' })
  assert.deepEqual(filled.tasks.find((row) => row.task === 'face.analysis'), { task: 'face.analysis', enabled: false, modelId: '', modelRevision: '' })
  assert.equal(isPolicyDirty(empty, empty), false)
  assert.equal(isPolicyDirty(filled, empty), true)
})

test('policy validation: any-model tasks need no model and submit empty strings; exact tasks still require a valid pairing', () => {
  const { videoFaceEnabled, ...input } = defaultPolicyDraft()
  assert.equal(videoFaceEnabled, false)
  assert.deepEqual(validatePolicyDraft(defaultPolicyDraft()), input)
  const draft = defaultPolicyDraft()
  draft.consent = true
  draft.tasks.find((row) => row.task === 'image.caption').enabled = true
  const saved = validatePolicyDraft(draft)
  assert.equal(typeof saved, 'object')
  assert.deepEqual(saved.tasks.find((row) => row.task === 'image.caption'), { task: 'image.caption', enabled: true, modelId: '', modelRevision: '' })
  assert.equal(saved.faceConsent, false)
  // Stale or invalid leftover model text on an any-model task is discarded, not validated.
  const stale = defaultPolicyDraft()
  stale.consent = true
  const staleCaption = stale.tasks.find((row) => row.task === 'image.caption')
  staleCaption.enabled = true
  staleCaption.modelId = 'bad model'
  staleCaption.modelRevision = ' v3 '
  assert.deepEqual(validatePolicyDraft(stale).tasks.find((row) => row.task === 'image.caption'), { task: 'image.caption', enabled: true, modelId: '', modelRevision: '' })
  // Exact tasks are unchanged: enabling still requires a valid trimmed pairing.
  draft.tasks.find((row) => row.task === 'image.embedding').enabled = true
  assert.match(validatePolicyDraft(draft), /Image embedding is enabled/)
  const embedding = draft.tasks.find((row) => row.task === 'image.embedding')
  embedding.modelId = ' local/encoder '
  embedding.modelRevision = ' v1 '
  assert.deepEqual(validatePolicyDraft(draft).tasks.find((row) => row.task === 'image.embedding'), { task: 'image.embedding', enabled: true, modelId: 'local/encoder', modelRevision: 'v1' })
  const face = defaultPolicyDraft()
  face.consent = true
  face.faceConsent = true
  const faceRow = face.tasks.find((row) => row.task === 'face.analysis')
  faceRow.enabled = true
  faceRow.modelId = 'local/faces'
  faceRow.modelRevision = 'v1'
  assert.equal(validatePolicyDraft(face).faceConsent, true)
  face.videoFaceConsent = true
  assert.equal(validatePolicyDraft(face).videoFaceConsent, false)
  face.videoFaceEnabled = true
  assert.equal(validatePolicyDraft(face).videoFaceConsent, true)
  assert.equal(validatePolicyDraft({ ...face, faceConsent: false }).videoFaceConsent, false)
  assert.equal(validatePolicyDraft({ ...face, consent: false }).videoFaceConsent, false)
  face.tasks.find((row) => row.task === 'face.analysis').enabled = false
  assert.equal(validatePolicyDraft(face).videoFaceConsent, false)
  assert.equal(validatePolicyDraft(face).faceConsent, false)
  const noConsent = validatePolicyDraft({ ...face, consent: false, faceConsent: true })
  assert.equal(noConsent.faceConsent, false)
  const invalidDisabled = defaultPolicyDraft()
  invalidDisabled.tasks.find((row) => row.task === 'face.analysis').modelId = 'bad model'
  assert.match(validatePolicyDraft(invalidDisabled), /Face analysis has an invalid/)
})

test('task availability matches any active worker by task only; exact tasks keep their model pairing', () => {
  const worker = (grants, status = 'active') => ({ id: 'w1', name: 'W', status, maxConcurrency: 1, grants, lastSeenAt: null, createdAt: '', enrollmentExpiresAt: null })
  const agnosticGrant = { task: 'image.ocr', modelId: '', modelRevision: '' }
  const exactGrant = { task: 'image.embedding', modelId: 'enc/v1', modelRevision: 'v1' }
  assert.equal(taskIsAvailable({ task: 'image.ocr', workers: null }), false)
  assert.equal(taskIsAvailable({ task: 'image.ocr', workers: [] }), false)
  assert.equal(taskIsAvailable({ task: 'image.ocr', workers: [worker([agnosticGrant])] }), true)
  assert.equal(taskIsAvailable({ task: 'image.ocr', workers: [worker([{ ...agnosticGrant, modelId: 'any/reader' }])] }), true)
  assert.equal(taskIsAvailable({ task: 'image.caption', workers: [worker([agnosticGrant])] }), false)
  assert.equal(taskIsAvailable({ task: 'image.ocr', workers: [worker([agnosticGrant], 'paused')] }), false)
  const embedding = { task: 'image.embedding', workers: [worker([exactGrant])] }
  assert.equal(taskIsAvailable({ ...embedding, modelId: 'enc/v1', modelRevision: 'v1' }), true)
  assert.equal(taskIsAvailable({ ...embedding, modelId: 'enc/v1', modelRevision: 'v2' }), false)
  assert.equal(taskIsAvailable(embedding), false)
  assert.equal(isModelAgnosticTask('image.classification'), true)
  assert.equal(isModelAgnosticTask('image.object_detection'), true)
  assert.equal(isModelAgnosticTask('image.ocr'), true)
  assert.equal(isModelAgnosticTask('image.caption'), true)
  assert.equal(isModelAgnosticTask('image.embedding'), false)
  assert.equal(isModelAgnosticTask('face.analysis'), false)
})

test('queued any-model jobs render without empty model strings; completed exact jobs keep theirs', () => {
  const queuedAgnostic = { task: 'image.ocr', modelId: '', modelRevision: '' }
  const doneExact = { task: 'face.analysis', modelId: 'local/faces', modelRevision: 'v1' }
  assert.equal(describeJob(queuedAgnostic), 'Text recognition (OCR) · any model')
  assert.equal(describeJob(doneExact), 'Face analysis · local/faces @ v1')
  assert.match(jobModelText(queuedAgnostic), /assigned by the worker/)
  assert.equal(jobModelText(doneExact), 'Model local/faces · Revision v1')
  assert.equal(reprocessDescription(queuedAgnostic), 'This finished job will be queued again with the same task.')
  assert.equal(reprocessDescription(doneExact), 'This finished job will be queued again with the same task, model and revision.')
  assert.equal(reprocessedFeedback(queuedAgnostic), 'Job queued for reprocessing.')
  assert.equal(reprocessedFeedback(doneExact), 'Job queued for reprocessing with its original model and revision.')
  assert.equal(describeGrant({ task: 'image.caption', modelId: '', modelRevision: '' }), 'Image caption · any model')
  assert.equal(describeGrant({ task: 'image.caption', modelId: 'local/captioner', modelRevision: 'v3' }), 'Image caption · local/captioner @ v3')
  assert.equal(describeGrant({ task: 'image.embedding', modelId: 'local/encoder', modelRevision: 'v1' }), 'Image embedding · local/encoder @ v1')
  // A completed any-model job already carries its concrete model, but
  // reprocessing may run on a different one — wording follows the task.
  const completedAgnostic = { task: 'image.ocr', modelId: 'local/reader', modelRevision: 'v2' }
  assert.equal(describeJob(completedAgnostic), 'Text recognition (OCR) · local/reader @ v2')
  assert.equal(reprocessDescription(completedAgnostic), 'This finished job will be queued again with the same task.')
  assert.equal(reprocessedFeedback(completedAgnostic), 'Job queued for reprocessing.')
})

test('file task merging always shows all six tasks in stable order with not_started gaps', () => {
  const merged = mergeFileTasks([
    { task: 'image.ocr', status: 'completed', jobs: [job('completed')] },
    { task: 'image.ocr', status: 'queued', jobs: [job('queued')] },
  ])
  assert.equal(merged.length, 6)
  assert.deepEqual(merged.map((row) => row.task), [
    'image.classification', 'image.embedding', 'image.object_detection', 'image.ocr', 'image.caption', 'face.analysis',
  ])
  assert.equal(merged.find((row) => row.task === 'image.ocr').status, 'completed')
  assert.equal(merged.find((row) => row.task === 'image.ocr').jobs.length, 1)
  assert.ok(merged.filter((row) => row.task !== 'image.ocr').every((row) => row.status === 'not_started' && row.jobs.length === 0))
  assert.equal(mergeFileTasks(null).length, 6)
  assert.ok(mergeFileTasks(undefined).every((row) => row.status === 'not_started'))
})

test('job lifecycle actions match the server state machine for every status', () => {
  assert.deepEqual(jobActions('queued'), ['cancel'])
  assert.deepEqual(jobActions('leased'), [])
  assert.deepEqual(jobActions('failed'), ['retry', 'reprocess'])
  assert.deepEqual(jobActions('completed'), ['reprocess', 'deleteResult'])
  assert.deepEqual(jobActions('cancelled'), ['reprocess'])
  assert.deepEqual(jobActions('deleted'), ['reprocess'])
  assert.match(workerErrorText('AUTOMATION_DISABLED'), /turned off/)
  assert.match(workerErrorText(null), /did not complete/)
})

test('policy and lifecycle endpoints use exact paths, methods and consent bodies', async () => {
  const calls = []
  const api = createMachineLearningApi(async (path, options) => {
    calls.push([path, options])
    return {}
  })
  const policy = validatePolicyDraft({ ...defaultPolicyDraft(), consent: true })
  await api.policy(noSignal)
  await api.savePolicy(policy)
  await api.fileTasks('file/id', noSignal)
  await api.cancelJob('job/id')
  await api.retry('job/id')
  await api.retry('job/id', { faceConsent: true })
  await api.reprocess('job/id', { consent: true })
  await api.reprocess('job/id', { consent: true, faceConsent: true })
  await api.deleteResult('job/id')
  assert.deepEqual(calls.map(([url, options]) => [url, options.method ?? 'GET', options.body && JSON.parse(options.body)]), [
    ['/system/ai/policy', 'GET', undefined],
    ['/system/ai/policy', 'PUT', policy],
    ['/system/ai/files/file%2Fid/tasks', 'GET', undefined],
    ['/system/ai/jobs/job%2Fid/cancel', 'POST', {}],
    ['/system/ai/jobs/job%2Fid/retry', 'POST', {}],
    ['/system/ai/jobs/job%2Fid/retry', 'POST', { faceConsent: true }],
    ['/system/ai/jobs/job%2Fid/reprocess', 'POST', { consent: true }],
    ['/system/ai/jobs/job%2Fid/reprocess', 'POST', { consent: true, faceConsent: true }],
    ['/system/ai/jobs/job%2Fid/result', 'DELETE', undefined],
  ])
  assert.equal(calls[0][1].cache, 'no-store')
  assert.equal(calls[1][1].method, 'PUT')
  assert.equal(calls[2][1].cache, 'no-store')
})
