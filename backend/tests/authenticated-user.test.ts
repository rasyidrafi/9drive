import assert from 'node:assert/strict'
import { test } from 'node:test'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@127.0.0.1:1/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})

const { prisma } = require('../src/config/prisma.js')
const { authenticatedUser, requireAuth } = require('../src/middleware/auth.middleware.js')
const { requireApiKey } = require('../src/middleware/api-key.middleware.js')
const { signAccessToken } = require('../src/utils/jwt.js')
const { hashToken } = require('../src/utils/crypto.js')
const { HttpError }: typeof import('../src/utils/http-error.js') = require('../src/utils/http-error.js')

function response() {
  const result: { status?: number; body?: unknown } = {}
  const res = {
    status(code: number) { result.status = code; return this },
    json(body: unknown) { result.body = body; return this },
  }
  return { res, result }
}

test('bearer principal is returned after session validation', async () => {
  const original = Reflect.get(prisma.userSession, 'findUnique')
  const token = signAccessToken({ sub: 'bearer-owner', sid: 'session-1' })
  let lookups = 0
  Reflect.set(prisma.userSession, 'findUnique', async ({ where }: any) => {
    lookups++
    assert.deepEqual(where, { id: 'session-1' })
    return { revokedAt: null, expiresAt: new Date(Date.now() + 60_000) }
  })
  try {
    const req: any = { header: (name: string) => name === 'Authorization' ? `Bearer ${token}` : undefined }
    const { res, result } = response()
    let nextCalled = false
    await requireAuth(req, res, () => { nextCalled = true })
    assert.equal(nextCalled, true)
    assert.equal(lookups, 1)
    assert.equal(result.status, undefined)
    assert.deepEqual(authenticatedUser(req), { id: 'bearer-owner', sessionId: 'session-1' })
  } finally {
    Reflect.set(prisma.userSession, 'findUnique', original)
  }
})

test('API key principal is returned with scoped session identity', async () => {
  const originalFind = Reflect.get(prisma.apiKey, 'findUnique')
  const originalUpdate = Reflect.get(prisma.apiKey, 'update')
  const rawKey = 'test-api-key-secret'
  let lookups = 0
  let updates = 0
  Reflect.set(prisma.apiKey, 'findUnique', async ({ where }: any) => {
    lookups++
    assert.deepEqual(where, { keyHash: hashToken(rawKey) })
    return { id: 'key-1', userId: 'api-owner', status: 'active', revokedAt: null, expiresAt: null, scopes: ['files:upload'] }
  })
  Reflect.set(prisma.apiKey, 'update', async ({ where, data }: any) => {
    updates++
    assert.deepEqual(where, { id: 'key-1' })
    assert.ok(data.lastUsedAt instanceof Date)
    return {}
  })
  try {
    const req: any = { header: (name: string) => name === 'Authorization' ? `Bearer ${rawKey}` : undefined }
    const { res, result } = response()
    let nextCalled = false
    await requireApiKey('files:upload')(req, res, () => { nextCalled = true })
    assert.equal(nextCalled, true)
    assert.equal(lookups, 1)
    assert.equal(updates, 1)
    assert.equal(result.status, undefined)
    assert.deepEqual(authenticatedUser(req), { id: 'api-owner', sessionId: 'api-key:key-1' })
  } finally {
    Reflect.set(prisma.apiKey, 'findUnique', originalFind)
    Reflect.set(prisma.apiKey, 'update', originalUpdate)
  }
})

test('missing principal throws stable HttpError 401 without database access', () => {
  const originals = {
    sessionFind: Reflect.get(prisma.userSession, 'findUnique'),
    keyFind: Reflect.get(prisma.apiKey, 'findUnique'),
    keyUpdate: Reflect.get(prisma.apiKey, 'update'),
  }
  let databaseCalls = 0
  const trap = async () => {
    databaseCalls++
    throw new Error('database should not be accessed')
  }
  Reflect.set(prisma.userSession, 'findUnique', trap)
  Reflect.set(prisma.apiKey, 'findUnique', trap)
  Reflect.set(prisma.apiKey, 'update', trap)
  try {
    for (const req of [
      {},
      { header: () => 'Bearer ignored-without-validated-principal' },
      { user: undefined },
    ]) {
      assert.throws(() => authenticatedUser(req as any), (error: unknown) => {
        assert.ok(error instanceof HttpError)
        assert.equal(error.status, 401)
        assert.equal(error.code, 'AUTH_REQUIRED')
        assert.equal(error.message, 'Authentication required.')
        assert.deepEqual(Object.keys(error).sort(), ['code', 'status'])
        return true
      })
    }
    assert.equal(databaseCalls, 0)
  } finally {
    Reflect.set(prisma.userSession, 'findUnique', originals.sessionFind)
    Reflect.set(prisma.apiKey, 'findUnique', originals.keyFind)
    Reflect.set(prisma.apiKey, 'update', originals.keyUpdate)
  }
})
