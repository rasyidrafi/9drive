import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { errorCallback, requestCallback } from '../src/middleware/express-callback.js'

test('Express adapters retain the arities used to classify middleware', () => {
  assert.equal(requestCallback(() => undefined).length, 3)
  assert.equal(errorCallback(() => undefined).length, 4)
})
