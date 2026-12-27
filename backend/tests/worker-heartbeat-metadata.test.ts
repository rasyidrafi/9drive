import assert from 'node:assert/strict'
import { test } from 'node:test'
import { capabilitiesSchema, resourceSchema } from '../src/modules/media/heartbeat-schema.js'

test('worker resource reports are bounded and reject unknown fields', () => {
  assert.equal(resourceSchema.safeParse({ cpuPercent: 50, memoryBytes: 1024, activeJobs: 1, hostId: 'host' }).success, true)
  assert.equal(resourceSchema.safeParse({ cpuPercent: 101 }).success, false)
  assert.equal(resourceSchema.safeParse({ activeJobs: -1 }).success, false)
  assert.equal(resourceSchema.safeParse({ unexpected: true }).success, false)
})

test('capability reports have a bounded encoded size', () => {
  assert.equal(capabilitiesSchema.safeParse({ tasks: [{ task: 'image.compress' }] }).success, true)
  assert.equal(capabilitiesSchema.safeParse({ data: 'x'.repeat(16_384) }).success, false)
})
