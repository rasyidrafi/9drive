import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { planTimeline } from '../src/modules/media-frames/timeline.js'

test('timeline samples displayed duration, collapses holds and keeps a second candidate', () => {
  const times = [{ start: 0, duration: 990 }, { start: 990, duration: 10 }]
  assert.deepEqual(planTimeline(times, 1000, 2), [0, 1])
  assert.deepEqual(planTimeline(times, 1000, 1), [0])
  assert.deepEqual(planTimeline([], 0, 0), [])
  const variable = [{ start: 0, duration: 2 }, { start: 2, duration: 70 }, { start: 72, duration: 8 }, { start: 80, duration: 20 }]
  assert.deepEqual(planTimeline(variable, 100, 4), [0, 1, 3])
})

test('timeline still spans the decodable prefix if most targets are out of budget', () => {
  const times = Array.from({ length: 240 }, (_, start) => ({ start, duration: 1 }))
  const indices = planTimeline(times, 1000, 10)
  assert.equal(indices[0], 0)
  assert.equal(indices.at(-1), 9)
  assert.ok(indices.length <= 8 && indices.length >= 3)
  assert.deepEqual(indices, [...new Set(indices)].sort((a, b) => a - b))
})
