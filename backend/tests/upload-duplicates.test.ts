import { onTestFinished, test } from 'bun:test'
import assert from 'node:assert/strict'
import { z } from 'zod'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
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

async function serve() {
  const app = express()
  app.use(express.json())
  app.use('/uploads', uploadRouter)
  app.use(errorMiddleware)
  const server = app.listen(0, '127.0.0.1')
  onTestFinished(() => { server.close() })
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  return `http://127.0.0.1:${address.port}/uploads`
}

async function duplicateLookup() {
  const origin = await serve()
  return (body: unknown, token?: string) => fetch(`${origin}/duplicates`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  })
}

test('requires authentication and validates every hash and the batch size before lookup', async () => {
  const post = await duplicateLookup()
  const token = signAccessToken({ sub: 'owner', sid: 'session' })
  const originalSession = prisma.userSession.findUnique
  const originalQuery = prisma.$queryRaw
  onTestFinished(() => {
    Reflect.set(prisma.userSession, 'findUnique', originalSession)
    Reflect.set(prisma, '$queryRaw', originalQuery)
  })
  Reflect.set(prisma.userSession, 'findUnique', async () => ({ expiresAt: new Date(Date.now() + 60_000) }))
  let lookups = 0
  Reflect.set(prisma, '$queryRaw', async () => { lookups++; return [] })

  const sha256 = 'a'.repeat(64)
  const valid = { sha256 }
  assert.equal((await post({ files: [valid] })).status, 401)
  for (const body of [
    {}, { files: [{}] },
    { files: [{ sha256: sha256.toUpperCase() }] }, { files: [{ sha256: 'a'.repeat(63) }] },
    { files: [{ sha256, unexpected: true }] },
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

async function createOwner() {
  const user = await prisma.user.create({ data: {
    name: 'Duplicate lookup test', email: `${randomUUID()}@test.invalid`, passwordHash: 'unused',
  } })
  onTestFinished(async () => { await prisma.user.delete({ where: { id: user.id } }) })
  const account = await prisma.connectedAccount.create({ data: {
    userId: user.id, provider: 's3', providerAccountId: randomUUID(), email: user.email, scopes: [],
  } })
  return { userId: user.id, connectedAccountId: account.id }
}

test.skipIf(!testDatabase)('ranks indexed matches and returns only the authenticated owner’s active nondeleted files', async () => {
  const owner = await createOwner()
  const other = await createOwner()
  onTestFinished(async () => { await prisma.$disconnect() })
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
  const seed = (data: Partial<Prisma.FileCreateManyInput>) => prisma.file.create({ data: {
    ...owner, provider: 's3', providerFileId: randomUUID(), mimeType: 'image/jpeg', sizeBytes: 10n,
    name: 'Photo', createdAt, ...data,
  } })
  const exact = await seed({ originalSha256, contentSha256, folderId: folder.id, uploadedAt, compressedVersion: '1'.repeat(64) })
  const pending = await seed({ pendingSha256, contentSha256: originalSha256 })
  await seed({ pendingSha256: contentSha256 })
  await seed({ ...other, originalSha256: excludedHash })
  await seed({ originalSha256: excludedHash, status: 'trashed' })
  await seed({ originalSha256: excludedHash, deletedAt: uploadedAt })

  const post = await duplicateLookup()
  const response = await post({ files: [
    { sha256: originalSha256 }, { sha256: contentSha256 },
    { sha256: pendingSha256 }, { sha256: noExact },
    { sha256: excludedHash },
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
  ] })
})


test.skipIf(!testDatabase)('pending duplicate becomes an original only after worker verification', async () => {
  const { acceptVerifiedDigest } = await import('../src/modules/uploads/content-verification.js')
  const owner = await createOwner()
  const worker = await prisma.registeredWorker.create({ data: { userId: owner.userId, name: 'fixture', status: 'active',
    grants: [], credentialHash: 'credential', processingGrants: ['image.rendition'] } })
  const oldWorker = process.env.MEDIA_RECOVERY_REMOTE_WORKER_ID
  const oldTasks = process.env.MEDIA_RECOVERY_REMOTE_TASKS
  process.env.MEDIA_RECOVERY_REMOTE_WORKER_ID = worker.id
  process.env.MEDIA_RECOVERY_REMOTE_TASKS = 'image.recovery'
  onTestFinished(() => {
    if (oldWorker === undefined) delete process.env.MEDIA_RECOVERY_REMOTE_WORKER_ID
    else process.env.MEDIA_RECOVERY_REMOTE_WORKER_ID = oldWorker
    if (oldTasks === undefined) delete process.env.MEDIA_RECOVERY_REMOTE_TASKS
    else process.env.MEDIA_RECOVERY_REMOTE_TASKS = oldTasks
  })
  const session = await prisma.userSession.create({ data: {
    userId: owner.userId, refreshTokenHash: randomUUID(), expiresAt: new Date(Date.now() + 60_000),
  } })
  const sha256 = createHash('sha256').update('upload identity test').digest('hex')
  const file = await prisma.file.create({ data: { ...owner, provider: 's3', providerFileId: randomUUID(),
    name: 'a.txt', mimeType: 'text/plain', sizeBytes: 20n, pendingSha256: sha256, verifyAfter: new Date() } })
  const post = await duplicateLookup()
  const token = signAccessToken({ sub: owner.userId, sid: session.id })
  const lookup = async () => z.object({ matches: z.array(z.object({ kind: z.string() })).min(1) })
    .parse(await (await post({ files: [{ sha256 }] }, token)).json()).matches[0]
  assert.equal((await lookup()).kind, 'pending')
  assert.equal(await acceptVerifiedDigest(file, { digest: sha256, pinned: {
    workerId: worker.id, ownerId: owner.userId, credentialHash: 'credential', tasks: ['image.recovery'],
  } }), true)
  assert.equal((await lookup()).kind, 'original')
})
