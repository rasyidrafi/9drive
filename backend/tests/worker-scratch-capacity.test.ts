import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { parseScratchBudget, scratchInputLimit } from '../src/modules/workers/scratch-capacity.js'

const GiB = 1024n ** 3n
const margin = 256n * 1024n ** 2n

test('scratch budget reserves four copies and margin per concurrent slot', () => {
  const options = { freeBytes: 100n * GiB, budgetBytes: 82n * GiB, concurrency: 2, activeJobs: 0 }
  const limit = scratchInputLimit(options)
  assert.equal(limit, (41n * GiB - margin) / 4n)
  assert.ok(limit >= 10n * GiB)
  assert.equal(scratchInputLimit({ ...options, budgetBytes: 80n * GiB }) < 10n * GiB, true)
})

test('simultaneous claims account for free space and existing reservations', () => {
  const options = { freeBytes: 82n * GiB, budgetBytes: 82n * GiB, concurrency: 2 }
  const initial = scratchInputLimit({ ...options, activeJobs: 0 })
  assert.equal(scratchInputLimit({ ...options, activeJobs: 1 }), initial)
  assert.ok(scratchInputLimit({ ...options, freeBytes: 81n * GiB, activeJobs: 1 }) < initial)
  assert.equal(scratchInputLimit({ freeBytes: margin, concurrency: 1, activeJobs: 0 }), 0n)
})

test('scratch budget rejects invalid configuration', () => {
  assert.equal(parseScratchBudget(undefined), undefined)
  assert.equal(parseScratchBudget('4096'), 4096n)
  for (const value of ['0', '-1', '1.5', ' 42', '9'.repeat(20)]) assert.throws(() => parseScratchBudget(value))
})
