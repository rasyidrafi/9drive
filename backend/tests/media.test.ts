import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Request, Response as ExpressResponse } from 'express'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})

const { prisma } = require('../src/config/prisma.js')
const { signAccessToken } = require('../src/utils/jwt.js')
const { fileRouter } = require('../src/modules/files/file.routes.js')
const token = signAccessToken({ sub: 'owner', sid: 'session' })

// Exercise Express routing and auth in memory, without a listener or database.
Reflect.set(prisma.userSession, 'findUnique', async () => ({ expiresAt: new Date(Date.now() + 60_000) }))
function get(url: string, query = {}, authenticated = true) {
  return new Promise<any>((resolve, reject) => {
    const req = { method: 'GET', url, query, header: () => authenticated ? `Bearer ${token}` : undefined }
    const res = {
      status() { return this }, once() {}, set() { return this },
      type(value: string) { assert.equal(value, 'image/webp'); return this },
      json: resolve, send: resolve,
    }
    fileRouter(req as unknown as Request, res as unknown as ExpressResponse, reject)
  })
}

test('media spans folders, scoped to the owner and combined with search', async () => {
  Reflect.set(prisma.file, 'findMany', async ({ where }) => {
    assert.deepEqual(where, {
      userId: 'owner', status: 'active', name: { contains: 'trip' },
      OR: [{ mimeType: { startsWith: 'image/' } }, { mimeType: { startsWith: 'video/' } }],
    })
    return [{ sizeBytes: 42n }]
  })
  assert.deepEqual(await get('/', { kind: 'media', q: ' trip ' }), { files: [{ sizeBytes: '42' }] })
})

test('only authorized active files reach worker-backed thumbnail delivery', async () => {
  const url = '/photo/thumbnail'
  assert.equal((await get(url, {}, false)).code, 'AUTH_REQUIRED')
  Reflect.set(prisma.file, 'findFirstOrThrow', async ({ where }) => {
    assert.deepEqual(where, { id: 'photo', userId: 'owner', status: 'active' })
    return { id: 'photo', userId: 'owner', sizeBytes: 50n, mimeType: 'image/png' }
  })
  Reflect.set(prisma.mediaJob, 'findUnique', async ({ where }) => {
    assert.equal(where.userId, 'owner')
    assert.equal(where.fileId_task_sourceVersion_profileVersion.task, 'image.thumbnail')
    return { status: 'leased', priority: 50 }
  })
  assert.deepEqual(await get(url), { status: 'pending' })
})
