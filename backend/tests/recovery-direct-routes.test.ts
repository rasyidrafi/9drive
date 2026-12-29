import { test } from 'bun:test'
import assert from 'node:assert/strict'
import express from 'express'
import { directRecoveryRouter, type DirectControlApi } from '../src/modules/recovery/direct.routes.js'

test('direct control accepts bounded metadata and authenticates every operation', async () => {
  const calls: string[] = []
  let authorized = true
  const control: DirectControlApi = {
    claim: async bytes => { calls.push(`claim:${bytes}`); return null },
    renew: async token => { calls.push(`renew:${token}`) },
    part: async (token, options) => { calls.push(`part:${token}:${options.number}`); return { ok: true } },
    fail: async (token, capacity) => { calls.push(`fail:${token}:${capacity}`) },
    complete: async token => { calls.push(`complete:${token}`) },
  }
  const app = express()
  app.use(directRecoveryRouter(control, async token => {
    if (!authorized || token !== 'secret') throw new Error('denied')
  }))
  app.use((_error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => res.status(400).end())
  const server = app.listen(0, '127.0.0.1')
  await new Promise<void>(resolve => server.once('listening', resolve))
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const base = `http://127.0.0.1:${address.port}`
  const headers = { authorization: 'Bearer secret', 'x-recovery-lease': 'lease', 'content-type': 'application/json' }
  const post = (path: string, body?: unknown, custom = headers) => fetch(base + path, { method: 'POST', headers: custom, body: body === undefined ? undefined : JSON.stringify(body) })
  try {
    assert.equal((await post('/claim', { recoveryVersion: 2, profiles: ['png'], maxInputBytes: 10 })).status, 400)
    assert.equal((await post('/claim', { recoveryVersion: 2, profiles: ['png', 'bmff', 'jpeg', 'webp', 'gif'], maxInputBytes: 10 })).status, 204)
    assert.equal((await post('/part', { number: 1, bytes: 5, total: 5, digest: 'a'.repeat(64), outputDigest: 'b'.repeat(64), mime: 'image/png' })).status, 200)
    assert.equal((await post('/complete', { outcome: 'repaired' })).status, 204)
    assert.equal((await post('/renew')).status, 204)
    assert.equal((await post('/fail')).status, 204)
    assert.equal((await post('/capacity')).status, 204)
    assert.deepEqual(calls, ['claim:10', 'part:lease:1', 'complete:lease', 'renew:lease', 'fail:lease:false', 'fail:lease:true'])
    authorized = false
    for (const path of ['/claim', '/part', '/complete', '/renew', '/fail', '/capacity']) assert.equal((await post(path, {})).status, 400)
    assert.equal(calls.length, 6)
    authorized = true
    assert.equal((await post('/renew', undefined, { authorization: 'Bearer secret', 'content-type': 'application/json' } as typeof headers)).status, 400)
    assert.equal((await post('/complete', { data: 'x'.repeat(20_000) })).status, 400)
    assert.equal(calls.length, 6)
  } finally { await new Promise<void>(resolve => server.close(() => resolve())) }
})
