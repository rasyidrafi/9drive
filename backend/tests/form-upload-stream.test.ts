import { test } from 'bun:test'
import assert from 'node:assert/strict'
import express from 'express'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})

test('legacy form endpoints are absent while direct upload routes remain registered', async () => {
  const { uploadRouter } = await import('../src/modules/uploads/upload.routes.js')
  const { publicApiRouter } = await import('../src/modules/public-api/public-api.routes.js')
  const app = express()
  app.use('/api/uploads', uploadRouter)
  app.use('/api', publicApiRouter)
  const server = app.listen(0, '127.0.0.1')
  try {
    await new Promise<void>(resolve => server.once('listening', resolve))
    const address = server.address()
    assert.ok(address && typeof address !== 'string')
    const base = `http://127.0.0.1:${address.port}`
    for (const path of ['/api/uploads', '/api/v1/uploads']) {
      const response = await fetch(base + path, { method: 'POST' })
      assert.equal(response.status, 404)
    }
    const retiredChunk = await fetch(`${base}/api/uploads/resumable/chunk/fixture`, {
      method: 'PUT', headers: { 'Content-Type': 'application/octet-stream', 'Content-Range': 'bytes 0-2/3' }, body: 'abc',
    })
    assert.equal(retiredChunk.status, 404)
    for (const path of ['/resumable/init', '/resumable/part/fixture', '/resumable/ack/fixture']) {
      const response = await fetch(`${base}/api/uploads${path}`, { method: 'POST' })
      assert.notEqual(response.status, 404)
    }
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  }
})
