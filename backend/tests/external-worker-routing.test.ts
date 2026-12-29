import { test } from 'bun:test'
import assert from 'node:assert/strict'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test',
  FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4),
  TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})

const { parseProcessingRoutingRecord, resolveProcessingRouting } = require('../src/modules/workers/processing-admin-routing.js') as typeof import('../src/modules/workers/processing-admin-routing.js')
const { permitted } = require('../src/modules/media/scheduler-routing.js') as typeof import('../src/modules/media/scheduler-routing.js')

test('processing routing defaults to external and rejects legacy and reserved targets', () => {
  const tasks = ['image.rendition', 'video.rendition', 'video.frame']
  const map = parseProcessingRoutingRecord({ tasks, record: {
    'image.rendition': { mode: 'builtin-only' },
    'video.rendition': { mode: 'specific', workerId: 'builtin' },
    'video.frame': { mode: 'specific', workerId: 'worker-1' },
  } })
  assert.deepEqual(resolveProcessingRouting({ map, tasks }), {
    'image.rendition': { mode: 'external-only' },
    'video.rendition': { mode: 'external-only' },
    'video.frame': { mode: 'specific', workerId: 'worker-1' },
  })
})

test('media routes allow only external or the selected external worker', () => {
  const worker = 'worker-1'
  assert.equal(permitted('external-only', worker), true)
  assert.equal(permitted('worker:worker-1', worker), true)
  assert.equal(permitted('worker:worker-2', worker), false)
  assert.equal(permitted('any', worker), false)
  assert.equal(permitted('external-only', 'builtin'), false)
  assert.equal(permitted('external-only', '00000000-0000-4000-8000-000000000002'), false)
})
