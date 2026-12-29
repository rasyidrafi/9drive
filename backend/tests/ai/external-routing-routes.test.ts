import { afterAll, beforeAll, expect, mock, test } from 'bun:test'
import type { Server } from 'node:http'
import express from 'express'
Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})
mock.module('../../src/middleware/auth.middleware.js', () => ({
  requireAuth: (_req: unknown, _res: unknown, next: () => void) => next(),
  requireAdmin: (_req: unknown, _res: unknown, next: () => void) => next(),
  authenticatedUser: () => ({ id: 'owner' }),
}))
let writes = 0
mock.module('../../src/modules/workers/policy.js', () => ({
  mergeOwnerPolicy: async (_user: string, merge: (stored: object) => { routing: unknown }) => { writes++; return merge({}).routing },
}))
const { prisma } = await import('../../src/config/prisma.js')
const { aiRoutingRouter } = await import('../../src/modules/ai/routing.routes.js')
const { errorMiddleware } = await import('../../src/middleware/error.middleware.js')
let server: Server, origin: string
let candidate: Record<string, unknown>
beforeAll(async () => {
  Reflect.set(prisma.registeredWorker, 'findMany', async () => [candidate])
  const app = express(); app.use(express.json()); app.use('/routing', aiRoutingRouter); app.use(errorMiddleware)
  await new Promise<void>((resolve, reject) => { server = app.listen(0, '127.0.0.1', error => error ? reject(error) : resolve()) })
  const address = server.address(); if (!address || typeof address === 'string') throw new Error('missing fixture address')
  origin = `http://127.0.0.1:${address.port}`
})
afterAll(async () => { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())) })
async function patch(rule: object) {
  return await fetch(`${origin}/routing`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ routing: { 'image.ocr': rule } }) })
}
function worker(overrides: Record<string, unknown> = {}) {
  return { id: 'worker', userId: 'owner', status: 'active', managedKey: null, compressionGrants: null, processingGrants: null,
    grants: [{ task: 'image.ocr', modelId: 'model', modelRevision: 'rev' }], ...overrides }
}

test('only active owner external workers with the exact task may be selected', async () => {
  for (const value of [worker({ managedKey: 'cloud' }), worker({ managedKey: 'local:image.ocr' }), worker({ status: 'paused' }),
    worker({ userId: 'other' }), worker({ compressionGrants: ['image.compress'] }), worker({ grants: [{ task: 'image.caption', modelId: 'model', modelRevision: 'rev' }] })]) {
    candidate = value
    const response = await patch({ mode: 'specific', workerId: 'worker' })
    expect(response.status).toBe(400)
  }
  expect(writes).toBe(0)
  candidate = worker()
  const response = await patch({ mode: 'specific', workerId: 'worker' })
  expect(response.status).toBe(200)
  expect((await response.json() as any).routing['image.ocr']).toEqual({ mode: 'specific', workerId: 'worker' })
  expect(writes).toBe(1)
})

test('obsolete local, cloud and preference routing modes are rejected at the boundary', async () => {
  for (const mode of ['automatic', 'builtin-only', 'prefer-builtin', 'prefer-external'])
    expect((await patch({ mode })).status).toBe(400)
  expect((await patch({ mode: 'external-only' })).status).toBe(200)
})
