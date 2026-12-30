import { test } from 'bun:test'
import assert from 'node:assert/strict'
import express from 'express'
import { directWorkerAuth } from '../src/modules/workers/direct-auth.js'

test('direct control accepts bounded metadata and authenticates every operation', async () => {
  let authorized = true
  const app = express()
  app.use(directWorkerAuth(async token => {
    if (!authorized || token !== 'secret') throw new Error('denied')
  }))
  app.use((_error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => res.status(400).end())
  const server = app.listen(0, '127.0.0.1')
  await new Promise<void>(resolve => server.once('listening', resolve))
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const base = `http://127.0.0.1:${address.port}`
  const headers = { authorization: 'Bearer secret', 'x-transfer-lease': 'lease', 'content-type': 'application/json' }
  const post = (path: string, body?: unknown, custom = headers) => fetch(base + path, { method: 'POST', headers: custom, body: body === undefined ? undefined : JSON.stringify(body) })
  try {
    for (const path of ['/claim', '/part', '/complete', '/renew', '/fail', '/capacity']) assert.equal((await post(path, {})).status, 404)
    assert.equal((await post('/complete', { data: 'x'.repeat(20_000) })).status, 400)
    authorized = false
    assert.equal((await post('/claim', {})).status, 400)
  } finally { await new Promise<void>(resolve => server.close(() => resolve())) }
})
