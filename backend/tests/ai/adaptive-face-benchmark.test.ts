import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { isAdaptiveFaceSelectionRequest } from './adaptive-face-benchmark.js'

test('offline benchmark requests stay within a relative local asset root', () => {
  assert.ok(isAdaptiveFaceSelectionRequest({ assetPath: 'dev/clip.gif', format: 'gif', variant: 'v2' }))
  assert.ok(!isAdaptiveFaceSelectionRequest({ assetPath: '/private/input.gif', format: 'gif', variant: 'v2' }))
  assert.ok(!isAdaptiveFaceSelectionRequest({ assetPath: '../input.gif', format: 'gif', variant: 'v2' }))
  assert.ok(!isAdaptiveFaceSelectionRequest({ assetPath: 'dev/clip.gif', format: 'avi', variant: 'v2' }))
})
