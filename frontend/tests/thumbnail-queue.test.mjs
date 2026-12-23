import assert from 'node:assert/strict'
import test from 'node:test'
import { createThumbnailQueue } from '../src/lib/thumbnail-queue.ts'

test('covers respect the network limit and skip tiles unmounted while queued', async () => {
  const enqueue = createThumbnailQueue(2)
  const gate = Promise.withResolvers()
  const started = []
  const controllers = Array.from({length: 4}, () => new AbortController())
  controllers.forEach(({ signal }, index) => enqueue(async () => {
    started.push(index)
    await gate.promise
  }, signal))
  assert.deepEqual(started, [0, 1])
  controllers[2].abort()
  gate.resolve()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(started, [0, 1, 3])
})
