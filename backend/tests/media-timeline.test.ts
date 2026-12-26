import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { planTimeline } from '../src/modules/media-frames/timeline.js'

test('timeline samples displayed duration, collapses holds and keeps a second candidate', () => {
  const times = [{ start: 0, duration: 990 }, { start: 990, duration: 10 }]
  assert.deepEqual(planTimeline({ frames: times, duration: 1000, limit: 2 }), [0, 1])
  assert.deepEqual(planTimeline({ frames: times, duration: 1000, limit: 1 }), [0])
  assert.deepEqual(planTimeline({ frames: [], duration: 0, limit: 0 }), [])
  const variable = [{ start: 0, duration: 2 }, { start: 2, duration: 70 }, { start: 72, duration: 8 }, { start: 80, duration: 20 }]
  assert.deepEqual(planTimeline({ frames: variable, duration: 100, limit: 4 }), [0, 1, 3])
})

test('timeline still spans the decodable prefix if most targets are out of budget', () => {
  const times = Array.from({ length: 240 }, (_, start) => ({ start, duration: 1 }))
  const indices = planTimeline({ frames: times, duration: 1000, limit: 10 })
  assert.equal(indices[0], 0)
  assert.equal(indices.at(-1), 9)
  assert.ok(indices.length <= 8 && indices.length >= 3)
  assert.deepEqual(indices, [...new Set(indices)].sort((a, b) => a - b))
})

test('timeline selects a brief frame whose start rounds just above a sample boundary', () => {
  const frames = [
    { start: 0, duration: 0.1 + 0.2 },
    { start: 0.1 + 0.2, duration: 0.01 },
    { start: 0.31, duration: 0.69 },
  ]
  assert.deepEqual(planTimeline({ frames, duration: 1, limit: frames.length }), [0, 1, 2])
})
