import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import { buffer } from 'node:stream/consumers'
import { S3Client } from '@aws-sdk/client-s3'
import { once } from 'node:events'
import { test, type TestContext } from 'node:test'
import type { Prisma } from '@prisma/client'
import express from 'express'

// Opt in only with a migrated, disposable local database.
const testDatabase = process.env.UPLOAD_DUPLICATES_TEST_DATABASE_URL
if (testDatabase) {
  const url = new URL(testDatabase)
  assert.equal(url.protocol, 'mysql:')
  assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))
  assert.match(url.pathname, /^\/upload_duplicates_test\w*$/)
  assert.equal(url.search, '')
}
Object.assign(process.env, {
  DATABASE_URL: testDatabase ?? 'mysql://unused:unused@127.0.0.1:1/upload_duplicates_test',
  FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4),
  TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})

const { prisma }: typeof import('../src/config/prisma.js') = require('../src/config/prisma.js')
const { uploadRouter }: typeof import('../src/modules/uploads/upload.routes.js') = require('../src/modules/uploads/upload.routes.js')
const { errorMiddleware }: typeof import('../src/middleware/error.middleware.js') = require('../src/middleware/error.middleware.js')
const { signAccessToken }: typeof import('../src/utils/jwt.js') = require('../src/utils/jwt.js')

async function serve(t: TestContext) {
  const app = express()
  app.use(express.json())
  app.use('/uploads', uploadRouter)
  app.use(errorMiddleware)
  const server = app.listen(0, '127.0.0.1')
  t.after(() => { server.close() })
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  return `http://127.0.0.1:${address.port}/uploads`
}

async function duplicateLookup(t: TestContext) {
  const origin = await serve(t)
  return (body: unknown, token?: string) => fetch(`${origin}/duplicates`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  })
}

test('requires authentication and validates every hash and the batch size before lookup', async t => {
  const post = await duplicateLookup(t)
  const token = signAccessToken({ sub: 'owner', sid: 'session' })
  const originalSession = prisma.userSession.findUnique
  const originalQuery = prisma.$queryRaw
  t.after(() => {
    Reflect.set(prisma.userSession, 'findUnique', originalSession)
    Reflect.set(prisma, '$queryRaw', originalQuery)
  })
  Reflect.set(prisma.userSession, 'findUnique', async () => ({ expiresAt: new Date(Date.now() + 60_000) }))
  let lookups = 0
  Reflect.set(prisma, '$queryRaw', async () => { lookups++; return [] })

  const sha256 = 'a'.repeat(64)
  const valid = { sha256, visualHash: 'b'.repeat(16) }
  assert.equal((await post({ files: [valid] })).status, 401)
  for (const body of [
    {}, { files: [{ visualHash: valid.visualHash }] },
    { files: [{ sha256: sha256.toUpperCase() }] }, { files: [{ sha256: 'a'.repeat(63) }] },
    { files: [{ sha256, visualHash: 'B'.repeat(16) }] }, { files: [{ sha256, visualHash: 'b'.repeat(17) }] },
    { files: Array.from({ length: 101 }, () => valid) },
  ]) {
    const response = await post(body, token)
    assert.equal(response.status, 400)
    assert.match(JSON.stringify(await response.json()), /VALIDATION_ERROR/)
  }
  assert.deepEqual(await (await post({ files: [] }, token)).json(), { matches: [] })
  assert.equal(lookups, 0)
  const response = await post({ files: Array.from({ length: 100 }, () => valid) }, token)
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { matches: [] })
  assert.equal(lookups, 1)
})

async function createOwner(t: TestContext) {
  const user = await prisma.user.create({ data: {
    name: 'Duplicate lookup test', email: `${randomUUID()}@test.invalid`, passwordHash: 'unused',
  } })
  t.after(async () => { await prisma.user.delete({ where: { id: user.id } }) })
  const account = await prisma.connectedAccount.create({ data: {
    userId: user.id, provider: 's3', providerAccountId: randomUUID(), email: user.email, scopes: [],
  } })
  return { userId: user.id, connectedAccountId: account.id }
}

test('ranks indexed matches and returns only the authenticated owner’s active nondeleted files', { skip: !testDatabase }, async t => {
  const owner = await createOwner(t)
  const other = await createOwner(t)
  t.after(async () => { await prisma.$disconnect() })
  const session = await prisma.userSession.create({ data: {
    userId: owner.userId, refreshTokenHash: randomUUID(), expiresAt: new Date(Date.now() + 60_000),
  } })
  const folder = await prisma.folder.create({ data: { userId: owner.userId, name: 'Photos' } })
  const uploadedAt = new Date('2026-01-02T03:04:05.678Z')
  const createdAt = new Date('2025-01-02T03:04:05.678Z')
  const originalSha256 = 'a'.repeat(64)
  const contentSha256 = 'b'.repeat(64)
  const pendingSha256 = 'c'.repeat(64)
  const noExact = 'd'.repeat(64)
  const excludedHash = 'e'.repeat(64)
  const visualHash = 'f'.repeat(16)
  const excludedVisual = '0'.repeat(16)
  const seed = (data: Partial<Prisma.FileCreateManyInput>) => prisma.file.create({ data: {
    ...owner, provider: 's3', providerFileId: randomUUID(), mimeType: 'image/jpeg', sizeBytes: 10n,
    name: 'Photo', createdAt, ...data,
  } })
  const exact = await seed({ originalSha256, contentSha256, folderId: folder.id, uploadedAt, compressedVersion: '1'.repeat(64) })
  const pending = await seed({ pendingSha256, contentSha256: originalSha256 })
  const similar = await seed({ visualHash, pendingSha256: contentSha256 })
  await seed({ ...other, originalSha256: excludedHash, visualHash: excludedVisual })
  await seed({ originalSha256: excludedHash, visualHash: excludedVisual, status: 'trashed' })
  await seed({ originalSha256: excludedHash, visualHash: excludedVisual, deletedAt: uploadedAt })

  const post = await duplicateLookup(t)
  const response = await post({ files: [
    { sha256: originalSha256, visualHash }, { sha256: contentSha256, visualHash },
    { sha256: pendingSha256, visualHash }, { sha256: noExact, visualHash },
    { sha256: noExact }, { sha256: excludedHash, visualHash: excludedVisual },
  ] }, signAccessToken({ sub: owner.userId, sid: session.id }))
  assert.equal(response.status, 200)
  const inFolder = {
    fileId: exact.id, name: 'Photo', folderId: folder.id, folderName: 'Photos',
    uploadedAt: uploadedAt.toISOString(), compressed: true,
  }
  const atRoot = {
    name: 'Photo', folderId: null, folderName: null, uploadedAt: createdAt.toISOString(), compressed: false,
  }
  assert.deepEqual(await response.json(), { matches: [
    { sha256: originalSha256, kind: 'original', ...inFolder },
    { sha256: contentSha256, kind: 'current', ...inFolder },
    { sha256: pendingSha256, kind: 'pending', fileId: pending.id, ...atRoot },
    { sha256: noExact, kind: 'similar', fileId: similar.id, ...atRoot },
  ] })
})


test('simultaneous resumable uploads reserve one identity, then publish verified bytes across names', { skip: !testDatabase }, async t => {
  const { encryptText } = await import('../src/utils/crypto.js')
  const { verifyNextUpload } = await import('../src/modules/uploads/verification-queue.js')
  const owner = await createOwner(t)
  const { userId, connectedAccountId } = owner
  const session = await prisma.userSession.create({ data: {
    userId, refreshTokenHash: randomUUID(), expiresAt: new Date(Date.now() + 60_000),
  } })
  await prisma.storageAccount.create({ data: { connectedAccountId } })
  await prisma.s3StorageConfig.create({ data: { ...owner, name: 'Fixture', bucket: 'fixture', region: 'us-east-1',
    accessKeyIdEncrypted: encryptText('unused'), secretAccessKeyEncrypted: encryptText('unused') } })
  const bytes = Buffer.from('upload identity test')
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  let stored: Buffer | undefined
  t.mock.method(S3Client.prototype, 'send', async (command: { input: { Body: Readable } }) => {
    const meta = { $metadata: { httpStatusCode: 200 }, ETag: '"test"', ContentLength: bytes.length, ContentType: 'text/plain' }
    switch (command.constructor.name) {
      case 'PutObjectCommand': stored = await buffer(command.input.Body); return meta
      case 'HeadObjectCommand': return meta
      case 'GetObjectCommand': assert.ok(stored); return { ...meta, Body: Readable.from([stored]) }
      case 'ListObjectsV2Command': return { ...meta, Contents: [] }
      default: throw new Error(command.constructor.name)
    }
  })
  const origin = await serve(t)
  const token = signAccessToken({ sub: userId, sid: session.id })
  const headers = { Authorization: `Bearer ${token}` }
  const post = (path: string, body: unknown) => fetch(`${origin}/${path}`, {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })
  const init = (fileName: string, allowDuplicate = false) => post('resumable/init', {
    fileName, mimeType: 'text/plain', sha256, sizeBytes: String(bytes.length), allowDuplicate,
  })
  const [accepted, rejected] = (await Promise.all([init('a.txt'), init('b.txt')])).sort((a,b) => a.status - b.status)
  assert.deepEqual([accepted.status, rejected.status], [201, 409])
  assert.equal((await rejected.json()).code, 'UPLOAD_IN_PROGRESS')
  const { sessionId } = await accepted.json()
  const upload = await fetch(`${origin}/resumable/chunk/${sessionId}`, {
    method: 'PUT', headers: { ...headers, 'Content-Range': `bytes 0-${bytes.length - 1}/${bytes.length}` }, body: bytes,
  })
  assert.equal(upload.status, 201)
  const lookup = async () => (await (await post('duplicates', { files: [{ sha256 }] })).json()).matches[0]
  assert.equal((await lookup()).kind, 'pending')
  assert.ok(await verifyNextUpload(new AbortController().signal))
  assert.equal((await lookup()).kind, 'original')
  assert.equal(await verifyNextUpload(new AbortController().signal), false)
  assert.equal((await (await init('renamed.txt')).json()).code, 'DUPLICATE_FILE')
  assert.equal((await init('intentional-copy.txt', true)).status, 201)
})
