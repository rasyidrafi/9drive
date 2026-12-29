import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { DEFAULT_ROUTING, externalMayClaim, mergeRoutingRecord, parseRouting, resolveRouting, routeForTask } from '../../src/modules/ai/routing.js'
import { tasks } from '../../src/modules/ai/tasks.js'

test('all AI routing defaults to external-only', () => {
  assert.deepEqual(resolveRouting({}), DEFAULT_ROUTING)
  assert.deepEqual(Object.keys(DEFAULT_ROUTING).sort(), [...tasks].sort())
  assert.ok(Object.values(DEFAULT_ROUTING).every(rule => rule.mode === 'external-only'))
  assert.deepEqual(routeForTask(DEFAULT_ROUTING, 'unknown'), { mode: 'external-only' })
})

test('stored legacy, malformed and non-AI rules cannot restore local execution', () => {
  for (const mode of ['automatic', 'prefer-builtin', 'prefer-external', 'builtin-only', 'invalid'])
    assert.deepEqual(parseRouting(JSON.stringify({ 'image.ocr': { mode } })), {})
  assert.deepEqual(parseRouting(JSON.stringify({
    'image.ocr': { mode: 'specific', workerId: 'external-ocr' },
    'image.caption': { mode: 'external-only' },
    'image.rendition': { mode: 'specific', workerId: 'other' },
  })), { 'image.ocr': { mode: 'specific', workerId: 'external-ocr' }, 'image.caption': { mode: 'external-only' } })
  assert.deepEqual(parseRouting('not json'), {})
  for (const rule of [{ mode: 'specific' }, { mode: 'specific', workerId: 'x'.repeat(49) }, { mode: 'external-only', workerId: 'other' }])
    assert.deepEqual(parseRouting(JSON.stringify({ 'image.ocr': rule })), {})
})

test('external routing accepts any external worker or precisely the selected worker', () => {
  assert.ok(externalMayClaim({ mode: 'external-only' }, 'one'))
  assert.ok(externalMayClaim({ mode: 'specific', workerId: 'one' }, 'one'))
  assert.ok(!externalMayClaim({ mode: 'specific', workerId: 'one' }, 'other'))
})

test('partial routing updates preserve unrelated processing policy entries', () => {
  const stored = { 'image.ocr': { mode: 'builtin-only' }, 'image.rendition': { mode: 'specific', workerId: 'processor' } }
  const { routing, record } = mergeRoutingRecord({ stored, patch: { 'image.caption': { mode: 'specific', workerId: 'worker' } } })
  assert.deepEqual(routing['image.ocr'], { mode: 'external-only' })
  assert.deepEqual(routing['image.caption'], { mode: 'specific', workerId: 'worker' })
  assert.deepEqual(record['image.rendition'], stored['image.rendition'])
})
