import { afterAll, mock, test } from 'bun:test'
import assert from 'node:assert/strict'
import express from 'express'

const userId = 'owner'
const sessionId = 'session'
const id = 'a'.repeat(64)
const db = { marker: 'transaction' }
let replicaReads = false
let calls = 0
let resolverInput: unknown
mock.module('../../src/config/prisma.js', () => ({ prisma: { $transaction: async (run: (tx: unknown) => unknown) => await run(db) } }))
mock.module('../../src/middleware/auth.middleware.js', () => ({ authenticatedUser: () => ({ id: userId, sessionId }) }))
mock.module('../../src/modules/ai/people-thumbnail-batch.js', () => ({
  resolvePeopleAccess: async () => [{ token: 'current' }],
  resolvePeoplePublications: async () => ({ access: [{ token: 'current' }], covers: [undefined], authorized: [true] }),
  resolvePeopleCovers: async (options: unknown) => {
    resolverInput = options
    return [{ revision: 'b'.repeat(64), artifact: { receipt: { bytes: 10, digest: 'c'.repeat(64) } } }]
  },
}))
mock.module('../../src/modules/thumbnail-replicas/service.js', () => ({
  readsEnabled: () => replicaReads, localAvailable: () => true, hintReplica: () => undefined,
  readBatch: async () => [undefined], sendBinary: () => undefined,
}))
mock.module('../../src/modules/ai/people-thumbnail-cache.js', () => ({
  peopleThumbnailCache: { getForFace: async () => { calls++; return 'https://s3.example.test/signed' } },
}))
const { deliverFaceThumbnail, residentPeopleGrants } = await import('../../src/modules/ai/people-thumbnail-routes.js')
const app = express().get('/faces/:id/thumbnail', async (req, res, next) => {
  try { await deliverFaceThumbnail({ req, res, signal: new AbortController().signal }) } catch (error) { next(error) }
}).use((error: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  res.status(error.status ?? 500).json({ code: error.code })
})
const server = app.listen(0, '127.0.0.1')
await new Promise<void>(resolve => server.once('listening', resolve))
const address = server.address()
assert.ok(address && typeof address !== 'string')
const base = `http://127.0.0.1:${address.port}`
afterAll(async () => {
  server.closeAllConnections()
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
})

test('ordinary GET uses the verified miss path and rejects obsolete readiness probes', async () => {
  const old = await fetch(`${base}/faces/${id}/thumbnail?ready=1`, { redirect: 'manual' })
  assert.equal(old.status, 400)
  assert.equal(calls, 0)
  const response = await fetch(`${base}/faces/${id}/thumbnail`, { redirect: 'manual' })
  assert.equal(response.status, 302)
  assert.equal(response.headers.get('location'), 'https://s3.example.test/signed')
  assert.equal(calls, 1)
})

test('resident grants call the named resolver contract', async () => {
  replicaReads = true
  const grants = await residentPeopleGrants({ userId, sessionId }, [{ id }])
  assert.equal(grants.length, 1)
  assert.deepEqual(resolverInput, { db, scope: { userId, sessionId }, targets: [{ userId, kind: 'people', id, ignored: false }] })
})
