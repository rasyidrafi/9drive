import assert from 'node:assert/strict'
import { test } from 'bun:test'
import { activityDetails, groupActivity } from '../src/lib/activity-log.ts'

test('activity renders only recognized, correctly typed metadata', () => {
  assert.deepEqual(activityDetails({ name: 'Studio notes', count: 0, size: '1024', updates: { secret: 'hidden' } }), {
    name: 'Studio notes', count: 0, sizeBytes: 1024,
  })
  assert.deepEqual(activityDetails('{"fileName":"photo.jpg","sizeBytes":"0","token":"hidden"}'), {
    name: 'photo.jpg', sizeBytes: 0,
  })
  for (const unknown of ['unstructured secret', '"unstructured secret"', { token: 'hidden' }, { name: {}, count: -1, sizeBytes: 'Infinity' }, null]) {
    assert.deepEqual(activityDetails(unknown), {})
  }
})

test('activity keeps server order within groups based on local dates', () => {
  const logs = [
    { id: 'a', createdAt: '2026-01-02T23:59:00' },
    { id: 'b', createdAt: '2026-01-02T00:00:00' },
    { id: 'c', createdAt: '2026-01-01T23:59:00' },
    { id: 'd', createdAt: 'invalid' },
  ]
  const groups = groupActivity(logs)
  assert.deepEqual(groups.map(({ entries }) => entries.map(({ id }) => id)), [['a', 'b'], ['c'], ['d']])
  assert.equal(groups[2].label, 'Unknown date')
})
