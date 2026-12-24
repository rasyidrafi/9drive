import assert from 'node:assert/strict'
import test from 'node:test'
import {
  createMachineLearningApi, defaultPolicyDraft, isPolicyDirty, jobActions, mergeFileTasks,
  policyDraft, validatePolicyDraft, workerErrorText,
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
      { task: 'unknown.task', enabled: true, modelId: 'x', modelRevision: 'y' },
    ],
  })
  assert.equal(filled.tasks.length, 6)
  assert.deepEqual(filled.tasks.find((row) => row.task === 'image.ocr'), { task: 'image.ocr', enabled: true, modelId: 'local/reader', modelRevision: 'v2' })
  assert.deepEqual(filled.tasks.find((row) => row.task === 'face.analysis'), { task: 'face.analysis', enabled: false, modelId: '', modelRevision: '' })
  assert.equal(isPolicyDirty(empty, empty), false)
  assert.equal(isPolicyDirty(filled, empty), true)
})

test('policy validation allows blank disabled tasks and requires valid models only when enabled', () => {
  assert.deepEqual(validatePolicyDraft(defaultPolicyDraft()), defaultPolicyDraft())
  const draft = defaultPolicyDraft()
  draft.consent = true
  draft.tasks.find((row) => row.task === 'image.caption').enabled = true
  assert.match(validatePolicyDraft(draft), /Image caption is enabled/)
  const caption = draft.tasks.find((row) => row.task === 'image.caption')
  caption.modelId = 'bad model'
  caption.modelRevision = 'v1'
  assert.match(validatePolicyDraft(draft), /Image caption is enabled/)
  caption.modelId = ' local/captioner '
  caption.modelRevision = ' v3 '
  const saved = validatePolicyDraft(draft)
  assert.equal(typeof saved, 'object')
  assert.deepEqual(saved.tasks.find((row) => row.task === 'image.caption'), { task: 'image.caption', enabled: true, modelId: 'local/captioner', modelRevision: 'v3' })
  assert.equal(saved.faceConsent, false)
  const face = defaultPolicyDraft()
  face.consent = true
  face.faceConsent = true
  const faceRow = face.tasks.find((row) => row.task === 'face.analysis')
  faceRow.enabled = true
  faceRow.modelId = 'local/faces'
  faceRow.modelRevision = 'v1'
  assert.equal(validatePolicyDraft(face).faceConsent, true)
  face.tasks.find((row) => row.task === 'face.analysis').enabled = false
  assert.equal(validatePolicyDraft(face).faceConsent, false)
  const noConsent = validatePolicyDraft({ ...face, consent: false, faceConsent: true })
  assert.equal(noConsent.faceConsent, false)
  const invalidDisabled = defaultPolicyDraft()
  invalidDisabled.tasks.find((row) => row.task === 'image.ocr').modelId = 'bad model'
  assert.match(validatePolicyDraft(invalidDisabled), /Text recognition \(OCR\) has an invalid/)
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
  await api.retry('job/id', true)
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
