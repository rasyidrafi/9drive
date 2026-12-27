import assert from 'node:assert/strict'
import { test } from 'node:test'
import { spawnSync } from 'node:child_process'
import { allowsExecutor, workerMode } from '../src/modules/workers/executor-mode.js'
Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test',
  FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4),
  TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})

const { permitted } = require('../src/modules/media/scheduler-routing.js') as typeof import('../src/modules/media/scheduler-routing.js')
const { permitsWorker: permitsCompression } = require('../src/modules/compression/routing.js') as typeof import('../src/modules/compression/routing.js')
const { permitsWorker: permitsAi } = require('../src/modules/ai/routing.js') as typeof import('../src/modules/ai/routing.js')
const { claim: claimCompression } = require('../src/modules/compression/scheduler.js') as typeof import('../src/modules/compression/scheduler.js')
const { runSchedules } = require('../src/modules/ai/cloud-scheduler.js') as typeof import('../src/modules/ai/cloud-scheduler.js')

test('invalid worker mode fails when executor configuration loads', () => {
  const result = spawnSync(process.execPath, ['--import', 'tsx', '-e', "require('./src/modules/workers/executor-mode.ts')"], {
    env: { ...process.env, WORKER_MODE: 'invalid', MEDIA_BUILTIN_IMAGE_SLOTS: '3', MEDIA_BUILTIN_VIDEO_SLOTS: '1' },
    encoding: 'utf8',
  })
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /Invalid WORKER_MODE/)
})

test('deployment mode intersects existing routes without granting access', () => {
  const previous = process.env.WORKER_MODE
  try {
    delete process.env.WORKER_MODE
    assert.equal(workerMode(), 'hybrid')
    for (const [mode, builtin, external] of [
      ['hybrid', true, true], ['builtin-only', true, false], ['external-only', false, true],
    ] as const) {
      process.env.WORKER_MODE = mode
      assert.equal(allowsExecutor(true), builtin)
      assert.equal(allowsExecutor(false), external)
      assert.equal(permitted('prefer-external', { builtin: true, id: 'builtin' }), builtin)
      assert.equal(permitted('prefer-built-in', { builtin: false, id: 'worker' }), external)
      assert.equal(permitted('built-in-only', { builtin: false, id: 'worker' }), false)
      assert.equal(permitted('worker:other', { builtin: false, id: 'worker' }), false)
      assert.equal(permitsCompression({ mode: 'builtin-only' }, { builtin: false, id: 'worker' }), false)
      assert.equal(permitsAi({ mode: 'builtin-only' }, { builtin: false, id: 'worker' }), false)
    }
    process.env.WORKER_MODE = 'invalid'
    assert.throws(() => workerMode(), /Invalid WORKER_MODE/)
  } finally {
    if (previous === undefined) delete process.env.WORKER_MODE
    else process.env.WORKER_MODE = previous
  }
})

test('excluded compression workers cannot claim and external-only skips managed cloud schedules', async () => {
  const previous = process.env.WORKER_MODE
  try {
    process.env.WORKER_MODE = 'external-only'
    await assert.rejects(claimCompression({ id: 'builtin', userId: null, tasks: ['image.compress'] }))
    await runSchedules(new Date('2025-01-01T00:00:00Z'))
    process.env.WORKER_MODE = 'builtin-only'
    await assert.rejects(claimCompression({ id: 'worker', userId: 'owner', tasks: ['image.compress'] }))
  } finally {
    if (previous === undefined) delete process.env.WORKER_MODE
    else process.env.WORKER_MODE = previous
  }
})
