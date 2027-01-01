import assert from 'node:assert/strict'
import { test } from 'bun:test'
import { delayDescription, jobActions, jobStatusText } from '../../src/modules/ai/machine-learning.ts'

test('delayed tasks describe the reason and a bounded countdown, and remain cancellable', () => {
  const deadline = '2026-01-01T00:05:00.000Z'
  const job = { status: 'queued', delay: { reason: 'review', deadline } }
  const now = Date.parse('2026-01-01T00:03:01Z')
  assert.equal(jobStatusText(job, now), 'Delayed')
  assert.equal(delayDescription(job, now), 'Waiting for compression review · up to 2 minutes remaining')
  assert.deepEqual(jobActions(job.status), ['cancel'])
  assert.equal(jobStatusText(job, Date.parse(deadline)), 'Queued')
  assert.equal(delayDescription(job, Date.parse(deadline)), null)
  assert.equal(delayDescription({ ...job, delay: { ...job.delay, reason: 'compression' } }, now),
    'Waiting for compression · up to 2 minutes remaining')
})


test('queued staged work distinguishes preview preparation from inference', () => {
  const job = { status: 'queued', delay: null, preparingInput: true }
  assert.equal(jobStatusText(job), 'Preparing preview')
  assert.equal(jobStatusText({ ...job, preparingInput: false }), 'Queued')
  assert.equal(jobStatusText({ ...job, status: 'leased' }), 'In progress')
  const now = Date.parse('2027-01-01T00:00:00Z')
  assert.equal(jobStatusText({ ...job, delay: { reason: 'compression', deadline: '2027-01-01T00:01:00Z' } }, now), 'Delayed')
})
