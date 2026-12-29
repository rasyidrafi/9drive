import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { attemptTiming } from '../src/modules/compression/attempt.js'
import { renewalProgress } from '../src/modules/workers/progress.js'
import { videoProgress, type EncodeProgress } from '../src/modules/compressor/video-progress.js'
import { StageReporter } from '../src/modules/compressor/stage-report.js'

test('remux measurements switch stage once and preserve measured byte counts', () => {
  const report = new StageReporter()
  report.begin({ name: 'download', bytes: 0 })
  report.transferred(100)
  assert.equal(report.sample().name, 'download')
  report.remuxed(0)
  report.remuxed(250)
  assert.deepEqual(report.sample(), { name: 'remuxing', bytes: 250 })
  report.begin({ name: 'upload', bytes: 0 })
  report.transferred(50)
  assert.deepEqual(report.sample(), { name: 'upload', bytes: 50 })
})

test('video progress uses measured ffmpeg timestamps and speed, never reusing a previous estimate', () => {
  const reports: (EncodeProgress | undefined)[] = []
  const consume = videoProgress(120, report => reports.push(report))
  consume(Buffer.from('out_time_us=3000'))
  consume(Buffer.from('0000\nspeed= 1.5x\nprogress=continue\nout_time_us=60000000\nspeed=N/A\n'))
  consume(Buffer.from('progress=continue\nprogress=end\n'))
  assert.deepEqual(reports, [{ progressPercent: 25, etaSeconds: 60 }, { progressPercent: 50 }, undefined])
  videoProgress(0, report => reports.push(report))(Buffer.from('out_time_us=1\nspeed=1x\nprogress=continue\n'))
  assert.equal(reports.at(-1), undefined)
})

test('renewals preserve zero progress, anchor ETA to the report and clear missing measurements', () => {
  const now = new Date(10_000)
  assert.deepEqual(renewalProgress({ progressPercent: 0, etaSeconds: 42 }, now), {
    progressPercent: 0, etaAt: new Date(52_000),
  })
  assert.deepEqual(renewalProgress(undefined), { progressPercent: null, etaAt: null })
  for (const progressPercent of [-1, 101, 2.5, '1']) assert.throws(() => renewalProgress({ progressPercent }))
  for (const etaSeconds of [-1, 0, 1e12, '2']) assert.throws(() => renewalProgress({ etaSeconds }))
})

test('requeue resets processing timestamps, terminal transitions retain them', () => {
  const requeued = attemptTiming(true)
  assert.ok(requeued.queuedAt instanceof Date)
  assert.equal(requeued.startedAt, null)
  assert.equal(requeued.processingFinishedAt, null)
  assert.equal(requeued.completedAt, null)
  const terminal = attemptTiming(false)
  assert.ok(terminal.completedAt instanceof Date)
  assert.ok(!('startedAt' in terminal))
})

import { activeStage, parseRenewal, recordStage } from '../src/modules/compression/stage-progress.js'

test('transfer ETA is scoped to the current lease, stage and fresh measurements', () => {
  const job = { id: 'job', status: 'leased', leaseHash: 'current', leaseExpiresAt: new Date(Date.now() + 120_000), originalBytes: 1000n, outputBytes: 400n }
  const hash = 'current'
  const { value } = parseRenewal({ stage: { name: 'upload', bytes: 100, bytesPerSecond: 10 } })
  recordStage(job.id, { hash, value })
  assert.deepEqual(activeStage(job), { stage: 'upload', transferredBytes: '100', bytesPerSecond: 10, progressPercent: 25, etaSeconds: 30 })
  assert.deepEqual(activeStage({ ...job, leaseHash: 'new' }), {})
  assert.deepEqual(activeStage({ ...job, status: 'validating' }), {})
  assert.deepEqual(activeStage(job, Date.now() + 40_000), {})
  recordStage(job.id, { hash, value: { name: 'download', bytes: 100 } })
  assert.deepEqual(activeStage(job), { stage: 'download', transferredBytes: '100', bytesPerSecond: undefined, progressPercent: 10, etaSeconds: null })
  const remux = parseRenewal({ stage: { name: 'remuxing', bytes: 500, bytesPerSecond: 100 } }).value
  recordStage(job.id, { hash, value: remux })
  assert.deepEqual(activeStage(job), { stage: 'remuxing', transferredBytes: '500', bytesPerSecond: 100, progressPercent: 50, etaSeconds: 5 })
  recordStage(job.id, { hash, value: { name: 'remuxing', bytes: 1001 } })
  assert.deepEqual(activeStage(job), {})
  recordStage(job.id, { hash })
  assert.deepEqual(activeStage(job), {})
  assert.throws(() => parseRenewal({ stage: { name: 'download', bytes: -1 } }))
})
