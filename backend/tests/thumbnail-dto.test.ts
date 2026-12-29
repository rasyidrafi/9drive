import { test } from 'bun:test'
import assert from 'node:assert/strict'
import type { Request, Response as ExpressResponse } from 'express'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})

const { prisma } = require('../src/config/prisma.js')
const { signAccessToken } = require('../src/utils/jwt.js')
const { errorMiddleware } = require('../src/middleware/error.middleware.js')
const { HttpError } = require('../src/utils/http-error.js')
const { fileRouter } = require('../src/modules/files/file.routes.js')
const { galleryRouter } = require('../src/modules/gallery/gallery.routes.js')
const { libraryRouter } = require('../src/modules/library/library.routes.js')
const { sourceVersion, thumbnailVersion } = require('../src/modules/media/version.js')
const token = signAccessToken({ sub: 'owner', sid: 'session' })

function call(router: any, method: string, url: string, body?: unknown, authenticated = true) {
  return new Promise<{ status: number; body: any }>((resolve, reject) => {
    const req: any = { method, url, body, query: {}, params: {}, headers: {},
      header: () => authenticated ? `Bearer ${token}` : undefined }
    const res: any = { statusCode: 200, headersSent: false,
      status(code: number) { this.statusCode = code; return this },
      set() { return this }, vary() { return this },
      json(result: unknown) { resolve({ status: this.statusCode, body: result }); return this },
    }
    const next = (error?: unknown) => {
      if (!error) return reject(new Error(`Unexpected next(): ${method} ${url}`))
      return errorMiddleware(error, req, res, () => reject(error))
    }
    router(req as Request, res as ExpressResponse, next)
  })
}

test('file, gallery and album DTOs agree, remain owner-scoped and track replacement without metadata churn', async () => {
  const file: any = {
    id: 'photo', userId: 'owner', name: 'before.jpg', provider: 's3', connectedAccountId: 'account',
    providerFileId: 'secret-object-key', checksum: 'original-checksum', sizeBytes: 42n, mimeType: 'image/jpeg',
    status: 'active', starred: false, capturedAt: null, deletedAt: null,
    galleryAt: new Date('2026-01-01'), createdAt: new Date('2026-01-01'), updatedAt: new Date('2026-01-01'),
  }
  const foreign = { ...file, id: 'foreign', userId: 'someone-else', providerFileId: 'foreign-secret' }
  let coverQueries = 0
  Reflect.set(prisma.userSession, 'findUnique', async () => ({ expiresAt: new Date(Date.now() + 60_000) }))
  Reflect.set(prisma.auditLog, 'create', async () => ({}))
  Reflect.set(prisma.file, 'findMany', async ({ where }: any) => {
    assert.equal(where.userId, 'owner')
    return [file, foreign].filter(row => row.userId === where.userId && (row.status === where.status || where.status.in?.includes(row.status)))
  })
  Reflect.set(prisma.file, 'findFirstOrThrow', async ({ where }: any) => {
    const row = [file, foreign].find(row => row.id === where.id && row.userId === where.userId)
    if (!row) throw new HttpError(404, 'NOT_FOUND', 'Resource not found.')
    return { ...row }
  })
  Reflect.set(prisma.file, 'update', async ({ data }: any) => {
    Object.assign(file, data, { updatedAt: new Date('2026-02-01') })
    return { ...file }
  })
  Reflect.set(prisma.fileShare, 'findMany', async ({ where }: any) => {
    assert.equal(where.userId, 'owner')
    return [{ id: 'share', createdAt: new Date('2026-01-01'), expiresAt: null, token: 'share-token', file }]
  })
  Reflect.set(prisma.album, 'findMany', async ({ where }: any) => {
    assert.equal(where.userId, 'owner')
    return [
      { id: 'trip', name: 'Trip' },
      { id: 'empty', name: 'Empty' },
    ]
  })
  Reflect.set(prisma, '$queryRaw', async (query: any) => {
    const sql = String(query.sql).replace(/\s+/g, ' ')
    assert.match(sql, /thumbnailOverrideVersion/)
    assert.match(sql, /thumbnailOverrideSource/)
    if (sql.startsWith(' SELECT files.id AS id') || sql.startsWith('SELECT files.id AS id')) {
      assert.equal(query.values[0], 'owner')
      assert.match(sql, /thumbnailPositionX/)
      assert.match(sql, /thumbnailPositionY/)
      assert.match(sql, /files\.compressedVersion/)
      return file.status === 'active' ? [file] : []
    }
    coverQueries++
    assert.match(sql, /a\.user_id = \?/)
    assert.match(sql, /f\.user_id = \? AND f\.status = 'active'/)
    assert.deepEqual(query.values.slice(0, 2), ['owner', 'owner'])
    return file.status === 'active' ? [{ ...file, albumId: 'trip', mediaCount: 1n }] : []
  })

  const original = thumbnailVersion(file)
  assert.equal((await call(fileRouter, 'GET', '/', undefined, false)).status, 401)
  assert.equal((await call(fileRouter, 'GET', '/foreign')).status, 404)
  assert.equal((await call(fileRouter, 'GET', '/')).body.files[0].thumbnailVersion, original)
  assert.equal((await call(fileRouter, 'GET', '/photo')).body.file.thumbnailVersion, original)
  assert.equal((await call(fileRouter, 'GET', '/shared-links')).body.shares[0].file.thumbnailVersion, original)

  let gallery = (await call(galleryRouter, 'GET', '/')).body
  let albums = (await call(libraryRouter, 'GET', '/albums')).body
  assert.equal(gallery.files[0].thumbnailVersion, original)
  assert.equal(gallery.files[0].compressed, false)
  assert.deepEqual(albums.albums, [
    { id: 'trip', name: 'Trip', count: 1, coverFileId: 'photo', coverThumbnailPositionX: null, coverThumbnailPositionY: null, coverThumbnailVersion: original },
    { id: 'empty', name: 'Empty', count: 0, coverFileId: null, coverThumbnailPositionX: null, coverThumbnailPositionY: null, coverThumbnailVersion: null },
  ])
  assert.equal(coverQueries, 1, 'one batched cover query, not one query per album')
  for (const response of [gallery, albums]) {
    assert.doesNotMatch(JSON.stringify(response), /secret-object-key|original-checksum|foreign-secret/)
  }

  const renamed = await call(fileRouter, 'PATCH', '/photo', { name: 'renamed.jpg' })
  assert.equal(renamed.body.file.thumbnailVersion, original)
  file.starred = true
  file.capturedAt = new Date('2025-01-01')
  assert.equal((await call(galleryRouter, 'GET', '/')).body.files[0].thumbnailVersion, original)

  file.thumbnailOverrideSource = sourceVersion(file)
  file.compressedVersion = sourceVersion(file)
  file.thumbnailOverrideVersion = 'a'.repeat(64)
  file.thumbnailPositionX = 0.25
  file.thumbnailPositionY = 0.75
  const manual = thumbnailVersion(file)
  assert.notEqual(manual, original)
  for (const result of [(await call(fileRouter, 'GET', '/')).body.files[0],
    (await call(fileRouter, 'GET', '/photo')).body.file,
    (await call(fileRouter, 'GET', '/shared-links')).body.shares[0].file,
    (await call(galleryRouter, 'GET', '/')).body.files[0]]) {
    assert.equal(result.thumbnailVersion, manual)
    assert.equal(result.compressed, true)
    assert.equal(result.thumbnailPositionX, 0.25)
    assert.equal(result.thumbnailPositionY, 0.75)
    assert.ok(!('thumbnailOverrideVersion' in result))
    assert.ok(!('thumbnailOverrideSource' in result))
  }
  const cover = (await call(libraryRouter, 'GET', '/albums')).body.albums[0]
  assert.equal(cover.coverThumbnailVersion, manual)
  assert.equal(cover.coverThumbnailPositionX, .25)
  assert.equal(cover.coverThumbnailPositionY, .75)
  file.thumbnailPositionX = 0.8
  assert.equal((await call(galleryRouter, 'GET', '/')).body.files[0].thumbnailVersion, manual)

  file.checksum = 'replacement-same-size'
  const replacement = thumbnailVersion(file)
  assert.notEqual(replacement, original)
  assert.equal((await call(fileRouter, 'GET', '/')).body.files[0].thumbnailVersion, replacement)
  gallery = (await call(galleryRouter, 'GET', '/')).body
  albums = (await call(libraryRouter, 'GET', '/albums')).body
  assert.equal(gallery.files[0].thumbnailVersion, replacement)
  assert.equal(gallery.files[0].compressed, false)
  assert.equal((await call(fileRouter, 'GET', '/photo')).body.file.compressed, false)
  assert.equal(albums.albums[0].coverThumbnailVersion, replacement)

  file.status = 'deleted'
  assert.equal((await call(fileRouter, 'GET', '/trash')).body.files[0].thumbnailVersion, replacement)
  assert.deepEqual((await call(galleryRouter, 'GET', '/')).body.files, [])
  assert.deepEqual((await call(libraryRouter, 'GET', '/albums')).body.albums[0],
    { id: 'trip', name: 'Trip', count: 0, coverFileId: null, coverThumbnailPositionX: null, coverThumbnailPositionY: null, coverThumbnailVersion: null })
})
