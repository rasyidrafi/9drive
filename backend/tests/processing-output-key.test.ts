import { expect, test } from 'bun:test'
import { processingObjectKey } from '../src/modules/workers/processing-object.js'

test('output keys bind safe job, name, and digest', () => {
  const id = '00000000-0000-4000-8000-000000000001'
  const digest = 'a'.repeat(64)
  expect(processingObjectKey({ jobId: id, name: 'frame.jpg', digest })).toBe(`.9drive-private/processing/${id}/frame.jpg/${digest}`)
  expect(() => processingObjectKey({ jobId: id, name: '../frame.jpg', digest })).toThrow()
  expect(() => processingObjectKey({ jobId: 'bad', name: 'frame.jpg', digest })).toThrow()
  expect(() => processingObjectKey({ jobId: id, name: 'frame.jpg', digest: 'bad' })).toThrow()
})
