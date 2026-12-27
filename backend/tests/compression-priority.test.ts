import assert from 'node:assert/strict'
import { test } from 'node:test'
import { compressionPriorityTime } from '../src/modules/compression/priority.js'

test('manual work wins initially while older automatic work eventually ages ahead', () => {
  const start = Date.parse('2027-01-01T00:00:00Z')
  const automatic = { createdAt: new Date(start), priority: 0 }
  const manual = { createdAt: new Date(start + 60_000), priority: 4 }
  assert.ok(compressionPriorityTime(manual) < compressionPriorityTime(automatic))
  const laterManual = { ...manual, createdAt: new Date(start + 5 * 60_000) }
  assert.ok(compressionPriorityTime(automatic) < compressionPriorityTime(laterManual))
})
