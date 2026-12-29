import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { discardRange, readProcessingRange, registerRange } from '../src/modules/workers/processing-range.js'

test('range requests only issue tickets and recheck authorization before every valid offer', async () => {
  const controller = new AbortController()
  let checks = 0
  let offers = 0
  registerRange('direct', { size: 10, signal: controller.signal,
    check: async () => { checks++ } })
  try {
    await readProcessingRange('direct', { header: 'bytes=0-0', signal: controller.signal,
      offer: async () => { offers++ } })
    assert.equal(checks, 1)
    assert.equal(offers, 1)
    await assert.rejects(readProcessingRange('direct', { header: 'bytes=0-10', signal: controller.signal,
      offer: async () => { offers++ } }))
    assert.equal(offers, 1)
    await assert.rejects(readProcessingRange('direct', { header: 'bytes=1-1', signal: controller.signal,
      offer: async () => { throw new Error('not signable') } }))
    assert.equal(checks, 2)
  } finally {
    discardRange('direct')
  }
})
