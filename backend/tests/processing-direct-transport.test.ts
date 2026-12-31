import { expect, test } from 'bun:test'
import { fetchInput } from '../src/modules/workers/fetch-input.js'
import { processingObjectKey } from '../src/modules/workers/processing-object.js'

test('processing input never falls back to an API byte stream', async () => {
  let requests = 0
  let received = false
  await expect(fetchInput({ signal: new AbortController().signal, timeoutMs: 1000 }, {
    request: async () => { requests++; return new Response('media') },
    receive: async () => { received = true },
  })).rejects.toThrow('Direct input unavailable')
  // WHY: Transient ticket/provider failures retry with a fresh ticket (3 attempts) before failing.
  expect(requests).toBe(3)
  expect(received).toBe(false)
})

test('processing object keys reject unsafe paths', () => {
  const id = '00000000-0000-4000-8000-000000000001'
  const digest = 'a'.repeat(64)
  expect(processingObjectKey({ jobId: id, name: 'frame.jpg', digest })).toBe(`.9drive-private/processing/${id}/frame.jpg/${digest}`)
  expect(() => processingObjectKey({ jobId: id, name: '../frame.jpg', digest })).toThrow()
  expect(() => processingObjectKey({ jobId: 'bad', name: 'frame.jpg', digest })).toThrow()
})
