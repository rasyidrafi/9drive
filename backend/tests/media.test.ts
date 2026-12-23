import assert from 'node:assert/strict'
import { test } from 'node:test'
import { S3Client } from '@aws-sdk/client-s3'
import type { Request, Response as ExpressResponse } from 'express'
import sharp from 'sharp'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})

const { prisma } = require('../src/config/prisma.js')
const { encryptText } = require('../src/utils/crypto.js')
const { signAccessToken } = require('../src/utils/jwt.js')
const { fileRouter } = require('../src/modules/files/file.routes.js')
const token = signAccessToken({ sub: 'owner', sid: 'session' })
const encrypted = encryptText('fixture')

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

test('authenticated thumbnails use bounded raster decoders and both providers', async t => {
  const url = '/photo/thumbnail'
  assert.equal((await get(url, {}, false)).code, 'AUTH_REQUIRED')
  const file = {
    provider: 's3', providerFileId: 'key', mimeType: 'image/png', sizeBytes: 1n, userId: 'owner',
    connectedAccount: { providerConfigId: 'config', accessTokenEncrypted: encrypted,
      refreshTokenEncrypted: encrypted, tokenExpiresAt: new Date(Date.now() + 3_600_000) },
  }
  Reflect.set(prisma.file, 'findFirstOrThrow', async ({ where }) => {
    assert.deepEqual(where, { id: 'photo', userId: 'owner', status: 'active' })
    return file
  })
  Reflect.set(prisma.s3StorageConfig, 'findFirstOrThrow', async () => ({
    accessKeyIdEncrypted: encrypted, secretAccessKeyEncrypted: encrypted, region: 'us-east-1', bucket: 'fixture',
  }))
  Reflect.set(prisma.providerConfig, 'findUniqueOrThrow', async () => ({
    clientIdEncrypted: encrypted, clientSecretEncrypted: encrypted, redirectUri: 'http://localhost',
  }))
  let source: Buffer = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>')
  t.mock.method(S3Client.prototype, 'send', async () => ({ Body: { transformToWebStream: () => new Response(source).body } }))
  t.mock.method(globalThis, 'fetch', async () => new Response(source))
  await assert.rejects(get(url), { status: 415 }) // SVG disguised as PNG
  source = Buffer.alloc(16 * 1024 * 1024 + 1)
  await assert.rejects(get(url), { status: 413 }) // stale reported size
  for (const format of ['jpeg', 'png', 'gif', 'webp'] as const) {
    file.mimeType = `image/${format}`
    source = await sharp({ create: { width: 800, height: 400, channels: 3, background: 'red' } }).toFormat(format).toBuffer()
    const result = await sharp(await get(url)).metadata()
    assert.deepEqual([result.format, result.width, result.height], ['webp', 384, 192])
    file.provider = 'google_drive'
  }
  const requests = await Promise.allSettled(Array.from({ length: 5 }, () => get(url)))
  assert.equal(requests.filter(result => result.status === 'fulfilled').length, 4)
  assert.ok(requests.some(result => result.status === 'rejected' && result.reason.status === 429))
})
