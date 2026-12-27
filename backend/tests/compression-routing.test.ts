import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  builtinMayClaim,
  builtinShouldYield,
  DEFAULT_ROUTING,
  defersToBuiltin,
  externalMayClaim,
  parseRouting,
  permitsWorker,
  resolveRouting,
} from '../src/modules/compression/routing.js'

const builtin = { id: 'builtin', builtin: true }
const external = { id: 'worker-1', builtin: false }
const otherExternal = { id: 'worker-2', builtin: false }

test('routing defaults preserve the existing external preference for both tasks', () => {
  assert.deepEqual(resolveRouting({}), DEFAULT_ROUTING)
  assert.deepEqual(resolveRouting(parseRouting(null)), {
    'image.compress': { mode: 'prefer-external' },
    'video.compress': { mode: 'prefer-external' },
  })
  assert.deepEqual(resolveRouting({ 'image.compress': { mode: 'builtin-only' } }), {
    'image.compress': { mode: 'builtin-only' },
    'video.compress': { mode: 'prefer-external' },
  })
})

test('stored routing ignores malformed rules and unknown tasks', () => {
  const parsed = parseRouting(JSON.stringify({
    'image.compress': { mode: 'specific', workerId: 'worker-1' },
    'video.compress': { mode: 'external-only' },
    'unknown.task': { mode: 'builtin-only' },
    extra: { mode: 'specific' },
  }))
  assert.deepEqual(parsed, {
    'image.compress': { mode: 'specific', workerId: 'worker-1' },
    'video.compress': { mode: 'external-only' },
  })
  assert.deepEqual(parseRouting('not json'), {})
  assert.deepEqual(parseRouting(JSON.stringify({ 'image.compress': { mode: 'specific' } })), {})
  assert.deepEqual(parseRouting(JSON.stringify({
    'image.compress': { mode: 'specific', workerId: 'x'.repeat(49) },
  })), {})
  assert.deepEqual(parseRouting(JSON.stringify({
    'image.compress': { mode: 'prefer-external', workerId: 'worker-1' },
  })), {})
})

test('routing modes gate built-in and external workers', () => {
  assert.ok(permitsWorker({ mode: 'automatic' }, builtin))
  assert.ok(permitsWorker({ mode: 'automatic' }, external))
  assert.ok(!builtinShouldYield({ mode: 'automatic' }))
  assert.ok(!defersToBuiltin({ mode: 'automatic' }))

  assert.ok(permitsWorker({ mode: 'prefer-external' }, builtin))
  assert.ok(permitsWorker({ mode: 'prefer-external' }, external))
  assert.ok(builtinShouldYield({ mode: 'prefer-external' }))

  assert.ok(permitsWorker({ mode: 'prefer-builtin' }, builtin))
  assert.ok(permitsWorker({ mode: 'prefer-builtin' }, external))
  assert.ok(!builtinShouldYield({ mode: 'prefer-builtin' }))
  assert.ok(defersToBuiltin({ mode: 'prefer-builtin' }))
  assert.ok(!defersToBuiltin({ mode: 'prefer-external' }))

  assert.ok(permitsWorker({ mode: 'builtin-only' }, builtin))
  assert.ok(!permitsWorker({ mode: 'builtin-only' }, external))
  assert.ok(!externalMayClaim({ mode: 'builtin-only' }, external.id))
  assert.ok(!builtinShouldYield({ mode: 'builtin-only' }))

  assert.ok(!permitsWorker({ mode: 'external-only' }, builtin))
  assert.ok(permitsWorker({ mode: 'external-only' }, external))
  assert.ok(builtinMayClaim({ mode: 'external-only' }) === false)
  assert.ok(builtinShouldYield({ mode: 'external-only' }))

  const specificExternal = { mode: 'specific' as const, workerId: external.id }
  assert.ok(permitsWorker(specificExternal, external))
  assert.ok(!permitsWorker(specificExternal, otherExternal))
  assert.ok(!permitsWorker(specificExternal, builtin))
  assert.ok(!builtinMayClaim(specificExternal))
  assert.ok(builtinShouldYield(specificExternal))
  assert.ok(externalMayClaim(specificExternal, external.id))
  assert.ok(!externalMayClaim(specificExternal, otherExternal.id))

  const specificBuiltin = { mode: 'specific' as const, workerId: builtin.id }
  assert.ok(permitsWorker(specificBuiltin, builtin))
  assert.ok(!permitsWorker(specificBuiltin, external))
  assert.ok(builtinMayClaim(specificBuiltin))
  assert.ok(!builtinShouldYield(specificBuiltin))
  assert.ok(!externalMayClaim(specificBuiltin, external.id))
})

test('compression concurrency is bounded to one through four', async () => {
  Object.assign(process.env, {
    DATABASE_URL: process.env.DATABASE_URL ?? 'mysql://test:test@localhost/test',
  })
  const { MAX_COMPRESSION_CONCURRENCY, normalizeConcurrency } = await import(
    '../src/modules/compression/auth.js'
  )
  assert.equal(MAX_COMPRESSION_CONCURRENCY, 4)
  for (const value of [1, 2, 3, 4]) assert.equal(normalizeConcurrency(value), value)
  for (const value of [0, 5, -1, 1.5, '2', null, undefined]) {
    assert.throws(() => normalizeConcurrency(value), { code: 'VALIDATION_ERROR' }, String(value))
  }
})
