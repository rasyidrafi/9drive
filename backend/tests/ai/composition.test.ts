import assert from 'node:assert/strict'
import { once } from 'node:events'
import test from 'node:test'

test('explicit v1 opt-in serves private routes without loading the Redis client', async t => {
  Object.assign(process.env, {
    DATABASE_URL: 'mysql://fixture:fixture@127.0.0.1:1/unused', FRONTEND_URL: 'http://localhost',
    JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
    AI_ENABLED: 'true', AI_REDIS_HOST: '',
  })
  const { app, startExtensions } = require('../../src/app.js')
  const { prisma } = require('../../src/config/prisma.js') as typeof import('../../src/config/prisma.js')
  let scans = 0
  Reflect.set(prisma.aiAutomationPolicy, 'findMany', async () => { scans++; return [] })
  startExtensions()
  const server = app.listen(0, '127.0.0.1')
  t.after(() => { server.close() })
  await once(server, 'listening')
  const base = `http://127.0.0.1:${server.address().port}`
  const admin = await fetch(`${base}/system/ai/workers`)
  assert.equal(admin.status, 401)
  assert.match(admin.headers.get('cache-control') ?? '', /no-store/)
  assert.equal((await fetch(`${base}/system/ai/policy`)).status, 401)
  const worker = await fetch(`${base}/worker/v2/ai/register`, { method: 'POST' })
  assert.equal(worker.status, 400)
  assert.match(worker.headers.get('cache-control') ?? '', /no-store/)
  assert.ok(scans >= 1, 'upload recovery starts even without a Redis client')
  assert.deepEqual(Object.keys(require.cache).filter(path => /\/node_modules\/(bullmq|ioredis)\//.test(path)), [])
})
