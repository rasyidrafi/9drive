import { test } from 'bun:test'
import assert from 'node:assert/strict'
import type { Request, Response as ExpressResponse } from 'express'
import type { Prisma } from '@prisma/client'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})

const { prisma } = require('../src/config/prisma.js')
const { signAccessToken } = require('../src/utils/jwt.js')
const { fileRouter } = require('../src/modules/files/file.routes.js')
const { thumbnailVersion } = require('../src/modules/media/version.js')
const token = signAccessToken({ sub: 'owner', sid: 'session' })

// Exercise Express routing and auth in memory, without a listener or database.
Reflect.set(prisma.userSession, 'findUnique', async () => ({ expiresAt: new Date(Date.now() + 60_000) }))
async function getResponse(url: string, query = {}, authenticated = true) {
  let status = 200
  const headers: Record<string, string> = {}
  const body = await new Promise<any>((resolve, reject) => {
    const req = { method: 'GET', url, query, header: () => authenticated ? `Bearer ${token}` : undefined }
    const res = {
      status(code: number) { status = code; return this },
      once() {},
      set(field: string | Record<string, string>, value?: string) {
        if (typeof field === 'string') {
          if (value !== undefined) headers[field.toLowerCase()] = value
        } else {
          for (const [key, entry] of Object.entries(field)) headers[key.toLowerCase()] = entry
        }
        return this
      },
      vary() { return this },
      type(value: string) { assert.equal(value, 'application/json'); return this },
      json: resolve, send: resolve, end: (chunk: Buffer) => resolve(JSON.parse(chunk.toString())),
    }
    fileRouter(req as unknown as Request, res as unknown as ExpressResponse, reject)
  })
  return { body, status, headers }
}
async function get(url: string, query = {}, authenticated = true) {
  return (await getResponse(url, query, authenticated)).body
}

test('media spans folders, scoped to the owner and combined with search', async () => {
  const file = { id: 'photo', userId: 'owner', provider: 's3', connectedAccountId: 'account',
    providerFileId: 'key', checksum: null, sizeBytes: 42n, mimeType: 'image/png' }
  Reflect.set(prisma.file, 'findMany', async ({ where }: Prisma.FileFindManyArgs) => {
    assert.deepEqual(where, {
      userId: 'owner', status: { in: ['active', 'integrity_failed'] }, name: { contains: 'trip' },
      OR: [{ mimeType: { startsWith: 'image/' } }, { mimeType: { startsWith: 'video/' } }],
    })
    return [file]
  })
  assert.deepEqual(await get('/', { kind: 'media', q: ' trip ' }), {
    files: [{ ...file, sizeBytes: '42', compressed: false, thumbnailPositionX: 0.5, thumbnailPositionY: 0.5, thumbnailVersion: thumbnailVersion(file) }],
    thumbnailGrants: [],
  })
})

test('only authorized active files reach worker-backed thumbnail delivery', async () => {
  const url = '/photo/thumbnail'
  assert.equal((await get(url, {}, false)).code, 'AUTH_REQUIRED')
  Reflect.set(prisma, '$queryRaw', async (sql: TemplateStringsArray, profile: number, id: string, owner: string) => {
    assert.match(sql.join('?'), /f\.pending_sha256 AS pendingSha256/)
    assert.match(sql.join('?'), /f\.user_id = \? AND f\.status = 'active' AND f\.deleted_at IS NULL/)
    assert.doesNotMatch(sql.join('?'), /f\.pending_sha256 IS NULL/)
    assert.deepEqual([profile, id, owner], [1, 'photo', 'owner'])
    return [{ id, userId: owner, sizeBytes: 50n, mimeType: 'image/png', jobSource: 'older-revision' }]
  })
  Reflect.set(prisma.file, 'findUnique', async ({ where }: Prisma.FileFindUniqueArgs) => {
    assert.deepEqual(where, { id: 'photo', userId: 'owner', status: 'active', deletedAt: null, pendingSha256: null })
    return { id: 'photo', userId: 'owner', sizeBytes: 50n, mimeType: 'image/png' }
  })
  Reflect.set(prisma.mediaJob, 'findMany', async ({ where }: Prisma.MediaJobFindManyArgs) => {
    assert.equal(where?.fileId, 'photo')
    assert.equal(where?.userId, 'owner')
    assert.equal(where?.status, 'completed')
    return []
  })
  Reflect.set(prisma.mediaJob, 'findUnique', async ({ where }: Prisma.MediaJobFindUniqueArgs) => {
    assert.equal(where.userId, 'owner')
    assert.ok(where.fileId_task_sourceVersion_profileVersion)
    assert.equal(where.fileId_task_sourceVersion_profileVersion.task, 'image.thumbnail')
    return { status: 'leased', priority: 50 }
  })
  assert.deepEqual(await get(url), { status: 'pending' })
})

test('pending uploads report a pending thumbnail without queueing or delivery', async () => {
  let jobReads = 0
  Reflect.set(prisma, '$queryRaw', async (sql: TemplateStringsArray, profile: number, id: string, owner: string) => {
    assert.match(sql.join('?'), /f\.pending_sha256 AS pendingSha256/)
    assert.deepEqual([profile, id, owner], [1, 'photo', 'owner'])
    return [{ id, userId: owner, sizeBytes: 50n, mimeType: 'image/gif', pendingSha256: 'pending-hash' }]
  })
  Reflect.set(prisma.mediaJob, 'findMany', async () => { jobReads++; return [] })
  Reflect.set(prisma.mediaJob, 'findUnique', async () => { jobReads++; return null })
  Reflect.set(prisma.file, 'findUnique', async () => { jobReads++; return null })
  const response = await getResponse('/photo/thumbnail')
  assert.equal(response.status, 202)
  assert.equal(response.headers['cache-control'], 'private, no-store')
  assert.equal(response.headers.location, undefined)
  assert.deepEqual(response.body, { status: 'pending' })
  assert.equal(jobReads, 0)
})
