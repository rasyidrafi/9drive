import { onTestFinished, spyOn, test } from 'bun:test'
import { strict as assert } from 'node:assert'
import * as filesystem from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { createScratchAdmission, guardScratchWrite, parseScratchBudget, scratchInputLimit, scratchOutputLimit } from '../src/modules/workers/scratch-capacity.js'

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

test('video planning gets the actual per-slot bytes rather than the input cap', async () => {
  const statfs = spyOn(filesystem, 'statfs').mockResolvedValue({ bavail: 100n * GiB, bsize: 1n,
    blocks: 100n * GiB, bfree: 100n * GiB, files: 0n, ffree: 0n, type: 0n })
  onTestFinished(() => statfs.mockRestore())
  const admission = createScratchAdmission({ budgetBytes: 100n * GiB, concurrency: 2 })
  const capacity = await admission.claimCapacity(1)
  assert.deepEqual(capacity, { maxInputBytes: String(10n * GiB), slotBytes: 50n * GiB })
  assert.equal(scratchOutputLimit(capacity!.slotBytes, 8n * GiB), 42n * GiB - margin)
  assert.equal(await admission.claimCapacity(2), undefined)
})

test('the video write guard aborts rendering when concurrent writers consume the disk reserve', async () => {
  const stats = { bavail: 2n * GiB, bsize: 1n, blocks: 2n * GiB, bfree: 2n * GiB, files: 0n, ffree: 0n, type: 0n }
  const statfs = spyOn(filesystem, 'statfs').mockResolvedValueOnce(stats).mockResolvedValue({ ...stats, bavail: margin - 1n })
  onTestFinished(() => statfs.mockRestore())
  await assert.rejects(guardScratchWrite({ workRoot: '/unused', parent: new AbortController().signal }, async (signal, available) => {
    assert.equal(available, 2n * GiB - margin)
    await delay(5000, undefined, { signal }).catch(() => undefined)
    signal.throwIfAborted()
    assert.fail('expected the disk guard to abort')
  }), /Insufficient video scratch capacity/)
})
