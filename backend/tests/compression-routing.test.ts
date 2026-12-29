import { test } from 'bun:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_ROUTING,
  externalMayClaim,
  parseRouting,
  resolveRouting,
} from '../src/modules/compression/routing.js'

const builtin = { id: 'builtin' }
const external = { id: 'worker-1' }
const otherExternal = { id: 'worker-2' }

test('routing defaults to external only for both tasks', () => {
  assert.deepEqual(resolveRouting({}), DEFAULT_ROUTING)
  assert.deepEqual(resolveRouting(parseRouting(null)), {
    'image.compress': { mode: 'external-only' },
    'video.compress': { mode: 'external-only' },
  })
  assert.deepEqual(resolveRouting({ 'image.compress': { mode: 'specific', workerId: 'worker-1' } }), {
    'image.compress': { mode: 'specific', workerId: 'worker-1' },
    'video.compress': { mode: 'external-only' },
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
  for (const mode of ['automatic', 'prefer-external', 'prefer-builtin', 'builtin-only']) {
    assert.deepEqual(resolveRouting(parseRouting(JSON.stringify({ 'image.compress': { mode } }))), DEFAULT_ROUTING)
  }
  assert.deepEqual(parseRouting(JSON.stringify({ 'image.compress': { mode: 'specific', workerId: 'builtin' } })), {})
})

test('routing modes gate built-in and external workers', () => {
  assert.ok(!externalMayClaim({ mode: 'external-only' }, builtin.id))
  assert.ok(externalMayClaim({ mode: 'external-only' }, external.id))
  assert.ok(!externalMayClaim({ mode: 'external-only' }, 'builtin'))

  const specificExternal = { mode: 'specific' as const, workerId: external.id }
  assert.ok(externalMayClaim(specificExternal, external.id))
  assert.ok(!externalMayClaim(specificExternal, otherExternal.id))
  assert.ok(!externalMayClaim(specificExternal, builtin.id))
  assert.ok(externalMayClaim(specificExternal, external.id))
  assert.ok(!externalMayClaim(specificExternal, otherExternal.id))

  const specificBuiltin = { mode: 'specific' as const, workerId: builtin.id }
  assert.ok(!externalMayClaim(specificBuiltin, builtin.id))
  assert.ok(!externalMayClaim(specificBuiltin, external.id))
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

test('reserved built-in identity cannot heartbeat or claim', async () => {
  Object.assign(process.env, {
    DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
    JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
  })
  const { heartbeat } = await import('../src/modules/compression/auth.js')
  const { claim } = await import('../src/modules/compression/scheduler.js')
  const worker = { id: 'builtin', userId: null, tasks: ['image.compress'] }
  await assert.rejects(claim(worker), { code: 'COMPRESSION_AUTH' })
  await assert.rejects(heartbeat(worker, { tasks: ['image.compress'] }), { code: 'COMPRESSION_AUTH' })
})
