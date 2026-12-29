import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { maxImageBytes, maxVideoBytes, savesEnough } from '../src/modules/compression/policy.js'
import { isInsufficientDiskSpace } from '../src/modules/compressor/client-protocol.js'
import { scratchInputLimit } from '../src/modules/workers/scratch-capacity.js'

test('video policy allows ten GiB while retaining the image limit and savings rule', () => {
  assert.equal(maxVideoBytes, 10n * 1024n ** 3n)
  assert.equal(maxImageBytes, 64n * 1024n ** 2n)
  assert.equal(savesEnough(maxVideoBytes, maxVideoBytes * 95n / 100n), true)
  assert.equal(savesEnough(maxVideoBytes, maxVideoBytes), false)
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
