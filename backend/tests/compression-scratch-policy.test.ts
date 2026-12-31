import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { maxBufferedImageBytes, maxImageInputBytes, maxVideoBytes, acceptsOutputSize } from '../src/modules/compression/policy.js'
import { isInsufficientDiskSpace } from '../src/modules/compressor/client-protocol.js'
import { scratchInputLimit } from '../src/modules/workers/scratch-capacity.js'

test('media inputs allow ten GiB while in-memory image buffers and output savings stay bounded', () => {
  assert.equal(maxVideoBytes, 10n * 1024n ** 3n)
  assert.equal(maxImageInputBytes, maxVideoBytes)
  assert.equal(maxBufferedImageBytes, 64n * 1024n ** 2n)
  assert.equal(acceptsOutputSize({ task: 'image.compress', input: maxVideoBytes, output: maxVideoBytes * 95n / 100n }), true)
  assert.equal(acceptsOutputSize({ task: 'image.compress', input: maxVideoBytes, output: maxVideoBytes }), false)
  assert.equal(acceptsOutputSize({ task: 'video.compress', input: maxVideoBytes, output: maxVideoBytes - 1n }), true)
  assert.equal(acceptsOutputSize({ task: 'video.compress', input: maxVideoBytes, output: maxVideoBytes }), true)
  assert.equal(acceptsOutputSize({ task: 'video.compress', input: maxVideoBytes, output: maxVideoBytes + 1n }), false)
  assert.equal(acceptsOutputSize({ task: 'video.compress', input: maxVideoBytes, output: 0n }), false)
})

test('scratch admission reserves four copies and margin for each concurrent slot', () => {
  const slot = maxVideoBytes * 4n + 256n * 1024n ** 2n
  assert.equal(scratchInputLimit({ freeBytes: slot * 2n, budgetBytes: slot * 2n, concurrency: 2, activeJobs: 0 }), maxVideoBytes)
  assert.ok(scratchInputLimit({ freeBytes: slot * 2n - 1n, budgetBytes: slot * 2n, concurrency: 2, activeJobs: 1 }) < maxVideoBytes)
  assert.equal(scratchInputLimit({ freeBytes: slot * 2n, concurrency: 2, activeJobs: 2 }), 0n)
})

test('disk full and quota errors have a safe classification', () => {
  assert.equal(isInsufficientDiskSpace({ code: 'ENOSPC' }), true)
  assert.equal(isInsufficientDiskSpace({ code: 'EDQUOT' }), true)
  assert.equal(isInsufficientDiskSpace({ code: 'INSUFFICIENT_DISK_SPACE' }), true)
  assert.equal(isInsufficientDiskSpace({ code: 'EACCES' }), false)
})

test('streamed remux admission budgets two files and mux headroom per compression slot', () => {
  const slot = 21n * 1024n ** 3n
  const options = { freeBytes: slot, budgetBytes: slot, concurrency: 1, activeJobs: 0, compression: true }
  assert.equal(scratchInputLimit(options), maxVideoBytes)
  assert.ok(scratchInputLimit({ ...options, freeBytes: slot - 1n }) < maxVideoBytes)
  assert.ok(scratchInputLimit({ ...options, concurrency: 2 }) < maxVideoBytes)
})
