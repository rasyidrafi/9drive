import { test } from 'bun:test'
import assert from 'node:assert/strict'
import express from 'express'
import { Readable } from 'node:stream'
import { recoveryRouter } from '../src/modules/recovery/remote.routes.js'

test('dedicated routes require matching grants for claims and existing leases', async () => {
  let tasks = ['image.recovery']
  let completed = false
  let revokeOnBody = false
  const bridge: any = {
    claim: (_worker: string, input: any) => ({ lease: 'lease', task: input.tasks[0].task }),
    taskFor: (worker: string, lease: string) => {
      if (worker !== 'worker' || lease !== 'lease') throw new Error('stale')
      return 'image.recovery'
    },
    input: async () => Readable.from(['source']),
    renew: () => {},
    complete: async ({ body, reauthorize }: { body: Readable; reauthorize: () => Promise<void> }) => {
      for await (const _chunk of body) { /* consume */ }
      if (revokeOnBody) tasks = ['video.recovery']
      await reauthorize()
      completed = true
    },
  }
  const app = express()
  app.use(recoveryRouter(bridge, async token => {
    if (token !== 'secret') throw new Error('denied')
    return { workerId: 'worker', tasks }
  }))
  app.use((error: any, _req: any, res: any, _next: any) => res.status(error.statusCode ?? error.status ?? 500).end())
  const server = app.listen(0, '127.0.0.1')
  await new Promise<void>(resolve => server.once('listening', resolve))
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const url = `http://127.0.0.1:${address.port}`
  const headers = { authorization: 'Bearer secret', 'x-recovery-lease': 'lease' }
  try {
    const claim = await fetch(`${url}/claim`, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ tasks: [{ task: 'image.recovery', recoveryVersion: 1, profiles: ['png'], maxInputBytes: 100, maxOutputBytes: 100 }] }) })
    assert.equal(claim.status, 200)
    const input = await fetch(`${url}/input`, { headers })
    assert.equal(await input.text(), 'source')
    revokeOnBody = true
    assert.equal((await fetch(`${url}/complete`, { method: 'POST', headers: { ...headers, 'content-type': 'application/octet-stream',
      'x-recovery-result': Buffer.from('{}').toString('base64url') }, body: 'output' })).status, 401)
    assert.equal(completed, false)
    tasks = ['video.recovery']
    assert.equal((await fetch(`${url}/renew`, { method: 'POST', headers })).status, 401)
    assert.equal((await fetch(`${url}/complete`, { method: 'POST', headers: { ...headers, 'content-type': 'application/octet-stream',
      'x-recovery-result': Buffer.from('{}').toString('base64url') }, body: 'output' })).status, 401)
    assert.equal(completed, false)
  } finally { await new Promise<void>(resolve => server.close(() => resolve())) }
})
