import { onTestFinished, test } from 'bun:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'

test('core serves storage and Gallery without loading AI worker code, even with a stale broker host', async () => {
  Object.assign(process.env, {
    DATABASE_URL: 'mysql://fixture:fixture@127.0.0.1:1/unused', FRONTEND_URL: 'http://localhost',
    JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
    AI_ENABLED: 'false', AI_REDIS_HOST: 'unused.invalid',
  })
  const { app, startExtensions } = require('../src/app.js')
  startExtensions()
  const server = app.listen(0, '127.0.0.1')
  onTestFinished(() => { server.close() })
  await once(server, 'listening')
  const base = `http://127.0.0.1:${server.address().port}`
  assert.equal((await fetch(`${base}/health`)).status, 200)
  for (const path of ['/gallery', '/files', '/storage/summary', '/system/media/overview']) {
    assert.equal((await fetch(base + path)).status, 401, path)
  }
  assert.equal((await fetch(`${base}/system/ai/workers`)).status, 404)
  assert.equal((await fetch(`${base}/worker/v1/register`, { method: 'POST' })).status, 404)
  assert.deepEqual(Object.keys(require.cache).filter(path => /\/(modules\/ai|node_modules\/(bullmq|ioredis))\//.test(path)), [])
})
