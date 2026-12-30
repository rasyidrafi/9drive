import { test, spyOn, onTestFinished } from 'bun:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { S3Client } from '@aws-sdk/client-s3'
import express from 'express'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost', MEDIA_RECOVERY_ENABLED: 'true',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})
const { prisma } = await import('../src/config/prisma.js')
const { encryptText } = await import('../src/utils/crypto.js')
const { signAccessToken } = await import('../src/utils/jwt.js')
const { fileRouter } = await import('../src/modules/files/file.routes.js')
const { errorMiddleware } = await import('../src/middleware/error.middleware.js')
const { thumbnailVersion, sourceVersion } = await import('../src/modules/media/version.js')
const { processingObjectKey } = await import('../src/modules/workers/processing-object.js')
const { thumbnailKey } = await import('../src/modules/media/artifact.js')
const { resolveGalleryCovers } = await import('../src/modules/media/thumbnail-batch.js')
const { browserGrants, workerGrants } = await import('../src/modules/s3/browser-artifacts.js')
const digest = 'b'.repeat(64)
const key = thumbnailKey({ id: 'job', lease: 'worker', digest })
async function setup() {
  const encrypted = encryptText('fixture')
  const storage = { bucket: 'fixture', endpoint: 'https://s3.example.test', forcePathStyle: true, region: 'us-east-1',
    accessKeyIdEncrypted: encrypted, secretAccessKeyEncrypted: encrypted, userId: 'owner', connectedAccountId: 'account' }
  const file = { id: 'photo', userId: 'owner', provider: 's3', providerFileId: 'source', connectedAccountId: 'account',
    sizeBytes: 500n, mimeType: 'image/png', checksum: 'source', contentSha256: 'a'.repeat(64),
    thumbnailOverrideVersion: null as string | null, thumbnailOverrideSource: null as string | null,
    thumbnailOverride: null as null | { version: string; thumbnailReceipt: object } }
  const job = { id: 'job', sourceEtag: null as string | null, outputBytes: 123, outputKey: key, profileVersion: 1,
    sourceVersion: sourceVersion(file), fileId: file.id, task: 'image.thumbnail' }
  const proof = { userId: 'owner', fileId: file.id, accountId: 'account', objectKey: key, bytes: 123n, digest,
    verifiedEtag: '"current"', verifiedVersion: null as string | null, verifiedModifiedAt: new Date('2024-01-01T00:00:00Z') as Date | null,
    verifyAfter: null as Date | null, deleteAfter: null as Date | null }
  const recovery = { fileId: file.id, sourceVersion: sourceVersion(file), sourceSha256: file.contentSha256,
    status: 'READY', outcome: 'NORMAL', previewRestricted: false, artifactKey: 'c'.repeat(64), outputDigest: 'd'.repeat(64),
    outputMime: 'image/png', outputBytes: 200n }
  const state = { file, job, proof, recovery, authorized: true, revoked: false, fileQueries: 0 }
  const storageRead = spyOn(S3Client.prototype, 'send').mockImplementation((() => { throw Error('unexpected storage request') }) as typeof S3Client.prototype.send)
  const session = spyOn(prisma.userSession, 'findUnique').mockImplementation((async () => ({
    revokedAt: state.revoked ? new Date() : null, expiresAt: new Date(Date.now() + 60_000),
  })) as never)
  const transaction = spyOn(prisma, '$transaction').mockImplementation((async (callback: (tx: unknown) => Promise<unknown>) => await callback({
    file: { findMany: async ({ where }: any) => {
      state.fileQueries++
      assert.equal(where.status, 'active')
      assert.equal(where.userId, file.userId)
      assert.equal(where.user.status, 'active')
      if (where.user.sessions) {
        assert.equal(where.user.sessions.some.id, 'session')
        assert.equal(where.user.sessions.some.revokedAt, null)
      }
      assert.equal(where.connectedAccount.status, 'connected')
      assert.equal(where.connectedAccount.s3StorageConfig.status, 'active')
      assert.equal(where.deletedAt, null)
      assert.equal(where.pendingSha256, null)
      return state.authorized && where.id.in.includes(file.id) ? [file] : []
    } },
    mediaJob: { findMany: async () => [job] },
    mediaRecoveryJob: { findMany: async () => [recovery] },
    privateArtifact: { findMany: async () => [proof] },
    s3StorageConfig: { findMany: async () => [storage] },
  })) as never)
  const app = express()
  app.use(express.json()).use('/files', fileRouter).use(errorMiddleware)
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const url = 'http://127.0.0.1:' + address.port + '/files/batch/thumbnails'
  onTestFinished(() => {
    server.closeAllConnections()
    server.close()
    transaction.mockRestore()
    session.mockRestore()
    const requests = storageRead.mock.calls.length
    storageRead.mockRestore()
    assert.equal(requests, 0)
  })
  const request = async (items: unknown, status = 200) => {
    const response = await fetch(url, { method: 'POST', body: JSON.stringify({ items }),
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + signAccessToken({ sub: 'owner', sid: 'session' }) } })
    assert.equal(response.status, status)
    assert.equal(response.headers.get('cache-control'), 'private, no-store')
    return (await response.json() as { items: any[] }).items
  }
  const lookup = async (known?: string) => (await request([{ id: file.id, version: thumbnailVersion(file), known }]))[0]
  return { state, lookup, request }
}

test('one authorized batch signs pinned reads and validates warm revisions without any HEAD or signed URL', async () => {
  const { state, lookup, request } = await setup()
  const [first, absent] = await request([{ id: 'photo' }, { id: 'absent' }])
  assert.equal(state.fileQueries, 1)
  assert.deepEqual(absent, { id: 'absent', state: 'denied' })
  assert.equal(first.state, 'ready')
  assert.equal(first.ifMatch, '"current"')
  assert.equal('verifiedModifiedMs' in first, false)
  assert.match(new URL(first.url).searchParams.get('X-Amz-SignedHeaders')!, /if-match/)
  assert.equal(first.bytes, 123)
  assert.equal(first.digest, digest)
  const warm = await lookup(first.revision)
  assert.deepEqual(warm, { id: 'photo', state: 'ready', version: thumbnailVersion(state.file), revision: first.revision, cached: true, digest, bytes: 123 })
  state.proof.verifiedVersion = 'generation'
  const pinned = await lookup()
  assert.equal(new URL(pinned.url).searchParams.get('versionId'), 'generation')
  assert.equal(pinned.ifMatch, undefined)
  state.proof.verifiedVersion = 'null'
  assert.equal((await lookup()).ifMatch, '"current"')
  state.proof.objectKey = state.job.outputKey = thumbnailKey({ id: 'job', lease: 'new-worker', digest })
  assert.equal((await lookup(first.revision)).revision, first.revision)
  state.authorized = false
  assert.equal((await lookup(first.revision)).state, 'denied')
  state.revoked = true
  await request([{ id: 'photo' }], 401)
})

test('worker grants bind optional modification time to the same verified receipt', async () => {
  const { state } = await setup()
  const item = { file: state.file, receipt: { key, bytes: 123, digest, mime: 'image/webp' }, cached: false } as Parameters<typeof workerGrants>[1][number]
  const get = () => prisma.$transaction(async db => (await workerGrants(db, [item])).get(item))
  const signed = await get()
  assert.ok(signed && 'url' in signed)
  assert.equal(signed.ifMatch, '"current"')
  assert.equal(signed.verifiedModifiedMs, Date.parse('2024-01-01T00:00:00Z'))
  const url = new URL(signed.url)
  assert.equal(url.searchParams.has('response-content-type'), false)
  assert.equal(url.searchParams.has('response-cache-control'), false)
  const browser = await prisma.$transaction(async db => (await browserGrants(db, [item])).get(item))
  assert.ok(browser && 'url' in browser)
  assert.equal('verifiedModifiedMs' in browser, false)
  assert.equal(new URL(browser.url).searchParams.get('response-content-type'), 'image/webp')
  state.proof.verifiedVersion = 'version'
  const versioned = await get()
  assert.ok(versioned && 'url' in versioned)
  assert.equal(versioned.verifiedModifiedMs, undefined)
  state.proof.verifiedVersion = null
  for (const date of [null, new Date(0), new Date(NaN), new Date('2024-01-01T00:00:00.789Z')]) {
    state.proof.verifiedModifiedAt = date
    const grant = await get()
    assert.ok(grant && 'url' in grant)
    assert.equal(grant.verifiedModifiedMs, undefined)
  }
  state.proof.digest = 'c'.repeat(64)
  assert.equal(await get(), undefined)
})

test('background cover resolution requires current proof and preserves target order', async () => {
  const { state } = await setup()
  const targets = [{ userId: 'owner', kind: 'gallery' as const, id: 'missing' },
    { userId: 'owner', kind: 'gallery' as const, id: 'photo' },
    { userId: 'other', kind: 'gallery' as const, id: 'photo' }]
  const resolve = () => prisma.$transaction(db => resolveGalleryCovers({ db, scope: { userId: 'owner' }, targets }))
  const result = await resolve()
  assert.equal(result[0], undefined)
  assert.equal(result[1]?.task, 'image.thumbnail')
  assert.equal(result[2], undefined)
  state.proof.verifyAfter = new Date()
  assert.equal((await resolve())[1], undefined)
  state.proof.verifyAfter = null
  state.authorized = false
  assert.equal((await resolve())[1], undefined)
})

test('unverified, foreign and deleting receipts never grant cache access or skip individual repair', async () => {
  const { state, lookup, request } = await setup()
  const { revision } = await lookup()
  for (const change of [{ userId: 'another' }, { accountId: 'different' }, { fileId: 'other' }, { bytes: 124n },
    { digest: 'c'.repeat(64) }, { deleteAfter: new Date() }, { verifyAfter: new Date() }, { verifiedEtag: '""' }]) {
    const before = { ...state.proof }
    Object.assign(state.proof, change)
    assert.equal((await lookup(revision)).state, 'resolve')
    Object.assign(state.proof, before)
  }
  const version = thumbnailVersion(state.file)
  state.file.checksum = 'replacement'
  assert.equal((await request([{ id: 'photo', version, known: revision }]))[0].state, 'denied')
  await request([{ id: 'photo', version: 'nope' }], 400)
  await request(Array.from({ length: 41 }, () => ({ id: 'photo' })), 400)
  await request([{ id: 'photo', owner: 'foreign' }], 400)
})

test('manual overrides, repaired thumbnails and stale publications cannot share authorization', async () => {
  const { state: { file, job, proof, recovery }, lookup, request } = await setup()
  const original = await lookup()
  const version = 'e'.repeat(64)
  const override = processingObjectKey({ jobId: '11111111-2222-4333-8444-555555555555', name: 'thumbnail.webp', digest })
  file.thumbnailOverrideSource = sourceVersion(file)
  file.thumbnailOverrideVersion = version
  file.thumbnailOverride = { version, thumbnailReceipt: { key: override, bytes: 123, mime: 'image/webp', digest } }
  proof.objectKey = override
  const manual = await lookup(original.revision)
  assert.notEqual(manual.revision, original.revision)
  assert.ok(new URL(manual.url).pathname.endsWith(override))
  recovery.outcome = 'REPAIRED'
  assert.equal((await lookup(manual.revision)).state, 'resolve')
  job.sourceEtag = 'recovery:' + recovery.artifactKey + ':' + recovery.outputDigest
  proof.objectKey = key
  const repaired = await lookup(manual.revision)
  assert.equal(repaired.version, thumbnailVersion(file) + '.' + recovery.artifactKey)
  assert.ok(new URL(repaired.url).pathname.endsWith(key))
  recovery.artifactKey = 'f'.repeat(64)
  assert.equal((await request([{ id: file.id, version: repaired.version }]))[0].state, 'denied')
  recovery.previewRestricted = true
  recovery.status = 'UNAVAILABLE'
  assert.equal((await lookup(repaired.revision)).state, 'denied')
})
