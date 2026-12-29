import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { workerMode } from '../src/config/worker-execution.js'
Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test',
  FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4),
  TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})

const { permitted } = require('../src/modules/media/scheduler-routing.js') as typeof import('../src/modules/media/scheduler-routing.js')
const { externalMayClaim: permitsCompression } = require('../src/modules/compression/routing.js') as typeof import('../src/modules/compression/routing.js')
const { claim: claimCompression } = require('../src/modules/compression/scheduler.js') as typeof import('../src/modules/compression/scheduler.js')

test('invalid worker mode fails when executor configuration loads', () => {
  for (const mode of ['invalid', 'hybrid', 'builtin-only']) {
    const result = spawnSync(process.execPath, ['-e', "require('./src/config/worker-execution.ts')"], {
      env: { ...process.env, WORKER_MODE: mode, MEDIA_WORKER_IMAGE_SLOTS: '3', MEDIA_WORKER_VIDEO_SLOTS: '1' },
      encoding: 'utf8',
    })
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /Invalid WORKER_MODE/)
  }
})

test('deployment mode intersects existing routes without granting access', () => {
  const previous = process.env.WORKER_MODE
  try {
    delete process.env.WORKER_MODE
    assert.equal(workerMode(), 'external-only')
    process.env.WORKER_MODE = 'external-only'
    assert.equal(permitted('prefer-external', 'worker'), false)
    assert.equal(permitted('external-only', 'worker'), true)
    assert.equal(permitted('external-only', 'builtin'), false)
    assert.equal(permitted('worker:other', 'worker'), false)
    assert.equal(permitsCompression({ mode: 'external-only' }, 'worker'), true)
    assert.equal(permitsCompression({ mode: 'external-only' }, 'builtin'), false)
    process.env.WORKER_MODE = 'invalid'
    assert.throws(() => workerMode(), /Invalid WORKER_MODE/)
  } finally {
    if (previous === undefined) delete process.env.WORKER_MODE
    else process.env.WORKER_MODE = previous
  }
})

test('excluded compression workers cannot claim', async () => {
  const previous = process.env.WORKER_MODE
  try {
    process.env.WORKER_MODE = 'external-only'
    await assert.rejects(claimCompression({ id: 'builtin', userId: null, tasks: ['image.compress'] }))
  } finally {
    if (previous === undefined) delete process.env.WORKER_MODE
    else process.env.WORKER_MODE = previous
  }
})
