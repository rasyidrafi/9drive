import { describe, test } from 'bun:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// This test must never target a deployment database, even if DATABASE_URL is set by a local environment file.
const testDatabase = process.env.THUMBNAIL_REPLICA_TEST_DATABASE_URL
if (testDatabase !== undefined && testDatabase !== '') {
  let safe = false
  try {
    const url = new URL(testDatabase)
    safe = testDatabase === process.env.DATABASE_URL && url.protocol === 'mysql:' && url.hostname === '127.0.0.1' &&
      url.pathname === '/thumbnail_replica_test' && url.search === '' && url.hash === ''
  } catch { /* Invalid URLs are rejected without printing credentials. */ }
  if (!safe) throw new Error('THUMBNAIL_REPLICA_TEST_DATABASE_URL must equal DATABASE_URL and name the loopback thumbnail_replica_test database')
}

async function freePort() {
  const listener = createServer()
  await new Promise<void>(resolve => listener.listen(0, '127.0.0.1', resolve))
  const address = listener.address()
  if (!address || typeof address === 'string') throw new Error('No loopback port')
  await new Promise<void>((resolve, reject) => listener.close(error => error ? reject(error) : resolve()))
  return address.port
}

describe.skipIf(!testDatabase)('thumbnail replicas with disposable MySQL', () => {
  test('hydrates through authenticated ingress, survives restart and revalidates proofs and session', async () => {
    const root = await mkdtemp(join(tmpdir(), 'thumbnail-mysql-'))
    const keys = ['FRONTEND_URL', 'JWT_ACCESS_SECRET', 'TOKEN_ENCRYPTION_KEY', 'MEDIA_RECOVERY_ENABLED',
      'THUMBNAIL_REPLICA_ROOT', 'THUMBNAIL_GALLERY_READ', 'THUMBNAIL_GALLERY_WRITE', 'THUMBNAIL_PEOPLE_READ',
      'THUMBNAIL_PEOPLE_WRITE', 'THUMBNAIL_GALLERY_MIB', 'THUMBNAIL_FREE_MIB', 'THUMBNAIL_REPLICA_PORT',
      'THUMBNAIL_REPLICA_WORKERS', 'THUMBNAIL_HYDRATE_EXISTING'] as const
    const previous = new Map(keys.map(key => [key, process.env[key]]))
    Object.assign(process.env, { FRONTEND_URL: 'http://localhost', JWT_ACCESS_SECRET: 'test-only-secret-'.repeat(3),
      TOKEN_ENCRYPTION_KEY: 'test-only-secret-'.repeat(3), MEDIA_RECOVERY_ENABLED: 'false', THUMBNAIL_REPLICA_ROOT: root,
      THUMBNAIL_GALLERY_READ: 'true', THUMBNAIL_GALLERY_WRITE: 'true', THUMBNAIL_PEOPLE_READ: 'false',
      THUMBNAIL_PEOPLE_WRITE: 'false', THUMBNAIL_GALLERY_MIB: '16', THUMBNAIL_FREE_MIB: '1', THUMBNAIL_HYDRATE_EXISTING: 'false' })
    const [{ prisma }, { encryptText }, { signAccessToken }, { tokenHash }, { sourceVersion }, { thumbnailKey },
      { startThumbnailReplicas }, { hintReplica }, { copyReplicaOnce }, { fileRouter }, { galleryRouter },
      { errorMiddleware }, expressModule, { libraryRouter }, { processingObjectKey }, { resolveGalleryCovers }, sharpModule] = await Promise.all([
      import('../src/config/prisma.js'), import('../src/utils/crypto.js'), import('../src/utils/jwt.js'),
      import('../src/modules/workers/runtime.js'), import('../src/modules/media/version.js'), import('../src/modules/media/artifact.js'),
      import('../src/modules/thumbnail-replicas/runtime.js'), import('../src/modules/thumbnail-replicas/service.js'),
      import('../src/modules/thumbnail-replicas/worker-client.js'), import('../src/modules/files/file.routes.js'),
      import('../src/modules/gallery/gallery.routes.js'), import('../src/middleware/error.middleware.js'), import('express'),
      import('../src/modules/library/library.routes.js'), import('../src/modules/workers/processing-object.js'),
      import('../src/modules/media/thumbnail-batch.js'), import('sharp'),
    ])
    let userId: string | undefined
    let stop: (() => void) | undefined
    let server: ReturnType<ReturnType<typeof expressModule.default>['listen']> | undefined
    try {
      const user = await prisma.user.create({ data: { name: 'Replica fixture', email: `${randomUUID()}@test.invalid`, passwordHash: 'unused' } })
      userId = user.id
      const session = await prisma.userSession.create({ data: { userId: user.id, refreshTokenHash: randomUUID(), expiresAt: new Date(Date.now() + 600_000) } })
      const account = await prisma.connectedAccount.create({ data: { userId: user.id, provider: 's3', providerAccountId: randomUUID(), email: user.email, scopes: [] } })
      await prisma.s3StorageConfig.create({ data: { userId: user.id, connectedAccountId: account.id, name: 'Fixture',
        bucket: 'fixture', region: 'us-east-1', endpoint: 'https://replica-test.invalid', forcePathStyle: true,
        accessKeyIdEncrypted: encryptText('dummy-access'), secretAccessKeyEncrypted: encryptText('dummy-secret') } })
      const file = await prisma.file.create({ data: { userId: user.id, connectedAccountId: account.id, provider: 's3',
        providerFileId: randomUUID(), name: 'fixture.png', mimeType: 'image/png', sizeBytes: 500n, checksum: 'dummy-source', contentSha256: 'a'.repeat(64) } })
      const workerToken = randomUUID() + randomUUID()
      const worker = await prisma.registeredWorker.create({ data: { userId: user.id, name: 'Replica test worker', status: 'active',
        grants: [{ task: 'image.thumbnail' }, { task: 'video.thumbnail' }], credentialHash: tokenHash(workerToken) } })
      const frameToken = randomUUID() + randomUUID()
      const frameWorker = await prisma.registeredWorker.create({ data: { userId: user.id, name: 'Frame replica worker', status: 'active',
        grants: [], processingGrants: [{ task: 'video.frame' }], credentialHash: tokenHash(frameToken) } })
      const data = Buffer.from('UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA', 'base64')
      const digest = createHash('sha256').update(data).digest('hex')
      const jobId = randomUUID()
      const objectKey = thumbnailKey({ id: jobId, lease: randomUUID(), digest })
      await prisma.mediaJob.create({ data: { id: jobId, userId: user.id, fileId: file.id, task: 'image.thumbnail',
        sourceVersion: sourceVersion(file), status: 'completed', completedAt: new Date(), outputKey: objectKey, outputBytes: data.length } })
      const verifiedModifiedAt = new Date('2025-01-01T00:00:00Z')
      const proof = await prisma.privateArtifact.create({ data: { userId: user.id, accountId: account.id, fileId: file.id,
        objectKey, bytes: BigInt(data.length), digest, verifiedEtag: '"synthetic-etag"', verifiedModifiedAt } })
      const port = await freePort()
      process.env.THUMBNAIL_REPLICA_PORT = String(port)
      process.env.THUMBNAIL_REPLICA_WORKERS = `${worker.id},${frameWorker.id}`
      stop = await startThumbnailReplicas()
      let endpoint = `http://127.0.0.1:${port}`
      const sources = new Map<string, Buffer>([[objectKey, data]])
      let sourceReads = 0
      const fetcher: typeof fetch = Object.assign(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
        if (url.origin === endpoint) return await fetch(input, init)
        if (url.protocol !== 'https:' || url.hostname !== 'replica-test.invalid') throw new Error('Unexpected external request')
        assert.equal(url.searchParams.has('X-Amz-Signature'), true)
        assert.equal(new Headers(init?.headers).get('if-match'), '"synthetic-etag"')
        const matching = [...sources.entries()].find(([key]) => decodeURIComponent(url.pathname).endsWith('/' + key))
        if (!matching) throw new Error('Unexpected synthetic object')
        const payload = matching[1]
        sourceReads++
        const generation = matching[0] === objectKey ? { ETag: '""', 'Last-Modified': verifiedModifiedAt.toUTCString() } :
          { ETag: '"synthetic-etag"' }
        return new Response(payload, { headers: { 'Content-Type': 'image/webp', 'Content-Length': String(payload.length), ...generation } })
      }, { preconnect: fetch.preconnect })
      hintReplica({ userId: user.id, kind: 'gallery', id: file.id })
      assert.equal(await copyReplicaOnce({ endpoint, token: workerToken, signal: new AbortController().signal, fetcher }), true)
      assert.equal(sourceReads, 1)
      const express = expressModule.default
      server = express().use(express.json()).use('/files', fileRouter).use('/gallery', galleryRouter).use('/library', libraryRouter).use(errorMiddleware).listen(0, '127.0.0.1')
      await once(server, 'listening')
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('No API port')
      const base = `http://127.0.0.1:${address.port}`
      const headers = { Authorization: 'Bearer ' + signAccessToken({ sub: user.id, sid: session.id }), 'Content-Type': 'application/json' }
      const listing = async () => {
        const response = await fetch(base + '/gallery', { headers })
        assert.equal(response.status, 200)
        return await response.json() as { thumbnailGrants: { id: string; version: string; revision: string; local: boolean }[] }
      }
      const bytes = async (item: { id: string; version: string; revision: string }) => {
        const response = await fetch(base + '/files/batch/thumbnail-bytes', { method: 'POST', headers, body: JSON.stringify({ items: [item] }) })
        assert.equal(response.status, 200)
        return Buffer.from(await response.arrayBuffer())
      }
      const grant = (await listing()).thumbnailGrants.find(item => item.id === file.id)
      assert.ok(grant?.local)
      const request = { id: grant.id, version: grant.version, revision: grant.revision }
      const first = await bytes(request)
      assert.equal(first.readUInt32BE(0), data.length)
      assert.deepEqual(first.subarray(4), data)
      stop()
      stop = undefined
      process.env.THUMBNAIL_REPLICA_PORT = String(await freePort())
      stop = await startThumbnailReplicas()
      endpoint = `http://127.0.0.1:${process.env.THUMBNAIL_REPLICA_PORT}`
      assert.equal((await listing()).thumbnailGrants.find(item => item.id === file.id)?.revision, grant.revision)
      assert.deepEqual((await bytes(request)).subarray(4), data)

      const firstAlbum = await prisma.album.create({ data: { userId: user.id, name: 'Shared cover A' } })
      const secondAlbum = await prisma.album.create({ data: { userId: user.id, name: 'Shared cover B' } })
      await prisma.albumFile.createMany({ data: [firstAlbum, secondAlbum].map(album => ({ albumId: album.id, fileId: file.id })) })
      const driveResponse = await fetch(base + '/files?limit=40', { headers })
      assert.equal(driveResponse.status, 200)
      const drive = await driveResponse.json() as { files: { id: string }[]; thumbnailGrants: { id: string; revision: string; local: boolean }[] }
      assert.ok(drive.files.some(item => item.id === file.id))
      assert.equal(drive.thumbnailGrants.find(item => item.id === file.id)?.revision, grant.revision)
      assert.equal(drive.thumbnailGrants.find(item => item.id === file.id)?.local, true)
      const albumResponse = await fetch(base + '/library/albums', { headers })
      assert.equal(albumResponse.status, 200)
      const albums = await albumResponse.json() as { albums: { id: string; coverFileId: string | null }[];
        thumbnailGrants: { id: string; revision: string; local: boolean }[] }
      assert.equal(albums.albums.filter(album => [firstAlbum.id, secondAlbum.id].includes(album.id) && album.coverFileId === file.id).length, 2)
      assert.equal(albums.thumbnailGrants.filter(item => item.id === file.id).length, 1)
      assert.equal(albums.thumbnailGrants.find(item => item.id === file.id)?.revision, grant.revision)
      assert.equal(albums.thumbnailGrants.find(item => item.id === file.id)?.local, true)

      const video = await prisma.file.create({ data: { userId: user.id, connectedAccountId: account.id, provider: 's3',
        providerFileId: randomUUID(), name: 'fixture.mp4', mimeType: 'video/mp4', sizeBytes: 900n, checksum: 'video-source', contentSha256: 'c'.repeat(64) } })
      const videoJobId = randomUUID()
      const videoKey = thumbnailKey({ id: videoJobId, lease: randomUUID(), digest })
      await prisma.mediaJob.create({ data: { id: videoJobId, userId: user.id, fileId: video.id, task: 'video.thumbnail',
        sourceVersion: sourceVersion(video), status: 'completed', completedAt: new Date(), outputKey: videoKey, outputBytes: data.length } })
      await prisma.privateArtifact.create({ data: { userId: user.id, accountId: account.id, fileId: video.id,
        objectKey: videoKey, bytes: BigInt(data.length), digest, verifiedEtag: '"synthetic-etag"' } })
      sources.set(videoKey, data)
      hintReplica({ userId: user.id, kind: 'gallery', id: video.id })
      assert.equal(await copyReplicaOnce({ endpoint, token: workerToken, signal: new AbortController().signal, fetcher }), true)
      const original = (await listing()).thumbnailGrants.find(item => item.id === video.id)
      assert.ok(original?.local)
      const originalRequest = { id: video.id, version: original.version, revision: original.revision }
      assert.deepEqual((await bytes(originalRequest)).subarray(4), data)

      const manualData = await sharpModule.default({ create: { width: 8, height: 8, channels: 3, background: '#35a' } }).webp().toBuffer()
      const manualDigest = createHash('sha256').update(manualData).digest('hex')
      const manualKey = processingObjectKey({ jobId: randomUUID(), name: 'thumbnail.webp', digest: manualDigest })
      const manualVersion = createHash('sha256').update('selected manual fixture').digest('hex')
      await prisma.thumbnailOverride.create({ data: { fileId: video.id, version: manualVersion, timestampMs: 1234,
        thumbnailReceipt: { key: manualKey, bytes: manualData.length, digest: manualDigest, mime: 'image/webp' } } })
      await prisma.file.update({ where: { id: video.id }, data: { thumbnailOverrideVersion: manualVersion, thumbnailOverrideSource: sourceVersion(video) } })
      await prisma.privateArtifact.create({ data: { userId: user.id, accountId: account.id, fileId: video.id,
        objectKey: manualKey, bytes: BigInt(manualData.length), digest: manualDigest, verifiedEtag: '"synthetic-etag"' } })
      sources.set(manualKey, manualData)
      const [manualCover] = await prisma.$transaction(db => resolveGalleryCovers({ db, scope: { userId: user.id },
        targets: [{ userId: user.id, kind: 'gallery', id: video.id }] }))
      assert.equal(manualCover?.task, 'video.frame')
      assert.equal(manualCover?.artifact.receipt.key, manualKey)
      assert.notEqual(manualCover?.revision, original.revision)
      assert.equal((await bytes(originalRequest)).readUInt32BE(0), 0)
      hintReplica({ userId: user.id, kind: 'gallery', id: video.id })
      assert.equal(await copyReplicaOnce({ endpoint, token: workerToken, signal: new AbortController().signal, fetcher }), false)
      assert.equal(await copyReplicaOnce({ endpoint, token: frameToken, signal: new AbortController().signal, fetcher }), true)
      const manual = (await listing()).thumbnailGrants.find(item => item.id === video.id)
      assert.ok(manual?.local)
      assert.equal(manual.revision, manualCover?.revision)
      const manualRequest = { id: video.id, version: manual.version, revision: manual.revision }
      const manualBody = await bytes(manualRequest)
      assert.equal(manualBody.readUInt32BE(0), manualData.length)
      assert.deepEqual(manualBody.subarray(4), manualData)
      await prisma.file.update({ where: { id: video.id }, data: { thumbnailOverrideVersion: null, thumbnailOverrideSource: null } })
      await prisma.thumbnailOverride.delete({ where: { fileId: video.id } })
      assert.equal((await bytes(manualRequest)).readUInt32BE(0), 0)
      assert.deepEqual((await bytes(originalRequest)).subarray(4), data)
      assert.equal((await listing()).thumbnailGrants.find(item => item.id === video.id)?.revision, original.revision)

      await prisma.privateArtifact.update({ where: { id: proof.id }, data: { verifyAfter: new Date() } })
      assert.equal((await listing()).thumbnailGrants.some(item => item.id === file.id), false)
      assert.equal((await bytes(request)).readUInt32BE(0), 0)
      await prisma.privateArtifact.update({ where: { id: proof.id }, data: { verifyAfter: null, digest: 'b'.repeat(64) } })
      assert.equal((await bytes(request)).readUInt32BE(0), 0)
      await prisma.privateArtifact.update({ where: { id: proof.id }, data: { digest } })
      assert.deepEqual((await bytes(request)).subarray(4), data)
      await prisma.userSession.update({ where: { id: session.id }, data: { revokedAt: new Date() } })
      assert.equal((await fetch(base + '/gallery', { headers })).status, 401)
      assert.equal((await fetch(base + '/files/batch/thumbnail-bytes', { method: 'POST', headers, body: JSON.stringify({ items: [request] }) })).status, 401)
      assert.equal(sourceReads, 3)
    } finally {
      if (server) { server.closeAllConnections(); await new Promise<void>(resolve => server!.close(() => resolve())) }
      stop?.()
      if (userId) {
        await prisma.privateArtifact.deleteMany({ where: { userId } })
        await prisma.user.delete({ where: { id: userId } })
      }
      await prisma.$disconnect()
      await rm(root, { recursive: true, force: true })
      for (const key of keys) { const value = previous.get(key); if (value === undefined) delete process.env[key]; else process.env[key] = value }
    }
  }, 30_000)
})
