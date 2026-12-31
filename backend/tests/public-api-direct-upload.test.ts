import { onTestFinished, test } from 'bun:test'
import assert from 'node:assert/strict'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})

test('each direct upload operation requires a current upload-scoped API key', async () => {
  const { prisma } = await import('../src/config/prisma.js')
  const { publicApiRouter } = await import('../src/modules/public-api/public-api.routes.js')
  const find = prisma.apiKey.findUnique
  const update = prisma.apiKey.updateMany
  const key = { id: 'key', userId: 'owner', status: 'active', revokedAt: null as Date | null,
    expiresAt: null as Date | null, scopes: ['files:upload'], lastUsedAt: new Date() }
  let usageWrites = 0
  Reflect.set(prisma.apiKey, 'findUnique', async () => key)
  Reflect.set(prisma.apiKey, 'updateMany', async () => { usageWrites++; return { count: 1 } })
  onTestFinished(() => { Reflect.set(prisma.apiKey, 'findUnique', find); Reflect.set(prisma.apiKey, 'updateMany', update) })
  const paths = ['/v1/uploads/resumable/init', '/v1/uploads/resumable/part/:id', '/v1/uploads/resumable/ack/:id',
    '/v1/uploads/resumable/status/:id', '/v1/uploads/resumable/:id']
  for (const path of paths) {
    const route = publicApiRouter.stack.find((layer) => layer.route?.path === path)?.route
    assert.ok(route)
    const middleware = route.stack[0].handle
    const call = async () => {
      const req = { header: () => 'Bearer test' } as any
      let status = 200
      const result = await new Promise<{ status: number; user?: unknown }>((resolve, reject) => {
        const res = { status: (value: number) => { status = value; return res }, json: () => resolve({ status }) }
        Promise.resolve(middleware(req, res as any, () => resolve({ status, user: req.user }))).catch(reject)
      })
      return result
    }
    key.scopes = ['files:upload']
    assert.deepEqual(await call(), { status: 200, user: { id: 'owner', sessionId: 'api-key:key' } })
    key.scopes = []
    assert.equal((await call()).status, 403)
    key.scopes = ['files:upload']
    key.revokedAt = new Date()
    assert.equal((await call()).status, 401)
    key.revokedAt = null
    key.expiresAt = new Date(0)
    assert.equal((await call()).status, 401)
    key.expiresAt = null
  }
  assert.equal(usageWrites, 0)
})
