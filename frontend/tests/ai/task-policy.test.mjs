import assert from 'node:assert/strict'
import { test } from 'bun:test'
import {
  createMachineLearningApi, isPolicyDirty, jobActions, policyDraft, validatePolicyDraft, workerErrorText,
  describeJob, jobModelText, publishedModelText, reprocessDescription,
} from '../../src/modules/ai/machine-learning.ts'

test('policy preserves version and profile IDs while keeping open task rows task-only', () => {
  const empty = policyDraft(null)
  assert.equal(empty.tasks.length, 6)
  assert.ok(empty.tasks.every(row => !row.enabled))
  assert.equal(isPolicyDirty(empty, empty), false)
  const filled = policyDraft({ policyVersion: 17, consent: true, tasks: [
    { task: 'image.ocr', enabled: true },
    { task: 'image.embedding', enabled: false, profileId: 'historical' },
  ] })
  assert.equal(isPolicyDirty(filled, empty), true)
  const input = validatePolicyDraft(filled)
  assert.equal(input.policyVersion, 17)
  assert.deepEqual(input.tasks.find(row => row.task === 'image.ocr'), { task: 'image.ocr', enabled: true })
  assert.deepEqual(input.tasks.find(row => row.task === 'image.embedding'), { task: 'image.embedding', enabled: false, profileId: 'historical' })
  assert.deepEqual(input.tasks.find(row => row.task === 'face.analysis'), { task: 'face.analysis', enabled: false, profileId: null })
})

test('enabling a pinned task requires a profile but does not grant consent', () => {
  const draft = policyDraft({ policyVersion: 2, consent: true, videoFaceEnabled: true, tasks: [
    { task: 'face.analysis', enabled: true, profileId: null },
  ] })
  assert.match(validatePolicyDraft(draft), /Choose a profile for Face analysis/)
  draft.tasks.find(row => row.task === 'face.analysis').profileId = 'face-b'
  assert.equal(validatePolicyDraft(draft).faceConsent, false)
  assert.equal(validatePolicyDraft({ ...draft, faceConsent: true }).videoFaceConsent, false)
  assert.equal(validatePolicyDraft({ ...draft, faceConsent: true, videoFaceConsent: true }).videoFaceConsent, true)
  assert.equal(validatePolicyDraft({ ...draft, faceConsent: true, videoFaceConsent: true, videoFaceEnabled: false }).videoFaceConsent, false)
  assert.equal(validatePolicyDraft({ ...draft, consent: false, faceConsent: true }).faceConsent, false)
})

test('a queued attempt and an earlier published result can report different models', () => {
  const queued = { task: 'image.ocr', modelId: '', modelRevision: '', resultId: 'prior', published: { modelId: 'reader/a', modelRevision: '1' } }
  assert.equal(describeJob(queued), 'Text recognition (OCR) · any model')
  assert.match(jobModelText(queued), /assigned by the worker/)
  assert.equal(publishedModelText(queued), 'Model reader/a · Revision 1')
  assert.match(reprocessDescription(queued), /stays visible until a replacement succeeds/)
  assert.match(reprocessDescription({ ...queued, task: 'face.analysis' }), /invalidate People decisions/)
})

test('job lifecycle actions match the attempt state machine', () => {
  assert.deepEqual(jobActions('queued'), ['cancel'])
  assert.deepEqual(jobActions('leased'), [])
  assert.deepEqual(jobActions('failed'), ['retry', 'reprocess'])
  assert.deepEqual(jobActions('completed'), ['reprocess', 'deleteResult'])
  assert.deepEqual(jobActions('cancelled'), ['reprocess'])
  assert.deepEqual(jobActions('deleted'), ['reprocess'])
  assert.match(workerErrorText('AUTOMATION_DISABLED'), /turned off/)
})

test('writes exact policy, lifecycle and replacement commands without leaking erase tokens in URLs', async () => {
  const calls = []
  const api = createMachineLearningApi(async (path, options) => { calls.push([path, options]); return {} })
  const { signal } = new AbortController()
  const policy = validatePolicyDraft(policyDraft({ policyVersion: 9, consent: true, tasks: [] }))
  await api.policy(signal)
  await api.savePolicy(policy)
  await api.profiles(signal)
  await api.updateProfile('profile/id', { disposition: 'archived', scopeEpoch: 4, retainIndex: true })
  await api.previewProfileErase('profile/id', signal)
  await api.eraseProfile('profile/id', 'synthetic-token')
  await api.cancelJob('job/id')
  await api.retry('job/id', { faceConsent: true })
  await api.reprocess('job/id', { consent: true, confirmReplace: false, expectedResultId: null })
  await api.reprocess('job/id', { consent: true, faceConsent: true, confirmReplace: true, expectedResultId: 'published-a' })
  await api.deleteResult('job/id')
  assert.deepEqual(calls.map(([url, options]) => [url, options.method ?? 'GET', options.body && JSON.parse(options.body)]), [
    ['/system/ai/policy', 'GET', undefined],
    ['/system/ai/policy', 'PUT', policy],
    ['/system/ai/profiles', 'GET', undefined],
    ['/system/ai/profiles/profile%2Fid', 'PUT', { disposition: 'archived', scopeEpoch: 4, retainIndex: true }],
    ['/system/ai/profiles/profile%2Fid/erase-preview', 'POST', {}],
    ['/system/ai/profiles/profile%2Fid/erase', 'POST', { token: 'synthetic-token' }],
    ['/system/ai/jobs/job%2Fid/cancel', 'POST', {}],
    ['/system/ai/jobs/job%2Fid/retry', 'POST', { faceConsent: true }],
    ['/system/ai/jobs/job%2Fid/reprocess', 'POST', { consent: true, confirmReplace: false }],
    ['/system/ai/jobs/job%2Fid/reprocess', 'POST', { consent: true, faceConsent: true, confirmReplace: true, expectedResultId: 'published-a' }],
    ['/system/ai/jobs/job%2Fid/result', 'DELETE', undefined],
  ])
  for (const index of [0, 1, 2, 3, 4, 5]) assert.equal(calls[index][1].cache, 'no-store')
})
