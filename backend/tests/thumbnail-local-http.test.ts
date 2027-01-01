import { test, spyOn, onTestFinished } from 'bun:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm, open } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { S3Client } from '@aws-sdk/client-s3'
import express from 'express'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})
const { prisma } = await import('../src/config/prisma.js')
const { signAccessToken } = await import('../src/utils/jwt.js')
const { fileRouter } = await import('../src/modules/files/file.routes.js')
const { galleryRouter } = await import('../src/modules/gallery/gallery.routes.js')
const { errorMiddleware } = await import('../src/middleware/error.middleware.js')
const { sourceVersion, thumbnailVersion } = await import('../src/modules/media/version.js')
const { thumbnailKey } = await import('../src/modules/media/artifact.js')
const { resolveGalleryCovers } = await import('../src/modules/media/thumbnail-batch.js')
const { ReplicaDisk } = await import('../src/modules/thumbnail-replicas/disk.js')
const { installReplicaDisk, installReplicaQueue } = await import('../src/modules/thumbnail-replicas/service.js')

test('local WebP listing, grant and bytes use one proof snapshot without storage; stale and corrupt copies miss', async () => {
  const data = Buffer.from('UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA', 'base64')
  const digest = createHash('sha256').update(data).digest('hex')
  const key = thumbnailKey({ id: 'job', lease: 'worker', digest })
  const file = { id: 'photo', userId: 'owner', provider: 's3', providerFileId: 'source', connectedAccountId: 'account',
    sizeBytes: 500n, mimeType: 'image/png', checksum: 'source', contentSha256: 'a'.repeat(64),
    thumbnailOverrideVersion: null, thumbnailOverrideSource: null, thumbnailOverride: null,
    name: 'photo', createdAt: new Date(), capturedAt: null, galleryAt: new Date(), starred: false, compressedVersion: null }
  const job = { id: 'job', sourceEtag: null, outputBytes: data.length, outputKey: key, profileVersion: 1,
    sourceVersion: sourceVersion(file), fileId: file.id, task: 'image.thumbnail' }
  const proof = { userId: 'owner', fileId: file.id, accountId: 'account', objectKey: key, bytes: BigInt(data.length), digest,
    verifiedEtag: '"current"', verifiedVersion: null, verifyAfter: null as Date | null, deleteAfter: null }
  let authorized = true
  let beforeResolve: (() => void) | undefined
  let fileQueries = 0
  let authorizationQueries = 0
  let authorizationIds: string[] = []
  let proofQueries = 0
  let accountReads = 0
  const tx = {
    file: {
      count: async () => 1,
      findMany: async ({ where }: any) => {
        fileQueries++
        if (where?.user) { authorizationQueries++; authorizationIds = where.id.in }
        beforeResolve?.(); beforeResolve = undefined
        return authorized ? [file] : []
      },
    },
    mediaJob: { findMany: async () => [job] },
    privateArtifact: { findMany: async () => { proofQueries++; return [proof] } },
    s3StorageConfig: { findMany: async () => { accountReads++; throw Error('unexpected signing config read') } },
  }
  const lookup = spyOn(prisma, '$queryRaw').mockImplementation((async (query: any) => String(query.sql ?? '').includes('COUNT(*)') ? [{ total: 1n }] : [file]) as never)
  const spies = [
    spyOn(prisma, '$transaction').mockImplementation((async (fn: (db: unknown) => Promise<unknown>) => fn(tx)) as never),
    lookup,
    spyOn(prisma.file, 'findMany').mockImplementation((async () => [file, { ...file, id: 'lookahead' }]) as never),
    spyOn(prisma.file, 'count').mockImplementation((async () => 1) as never),
    spyOn(prisma.userSession, 'findUnique').mockImplementation((async () => ({ revokedAt: null, expiresAt: new Date(Date.now() + 60000) })) as never),
    spyOn(S3Client.prototype, 'send').mockImplementation((() => { throw Error('unexpected S3 operation') }) as never),
  ]
  const root = await mkdtemp(join(tmpdir(), '9drive-replica-'))
  const disk = await ReplicaDisk.create({ root, kind: 'gallery', budget: { bytes: 1024 * 1024, floor: 0 } })
  const uninstall = installReplicaDisk(disk, { read: true, write: true })
  let hints = 0
  const uninstallQueue = installReplicaQueue(() => { hints++ })
  const [cover] = await resolveGalleryCovers({ db: tx as never, scope: { userId: 'owner', sessionId: 'session' }, targets: [{ userId: 'owner', kind: 'gallery', id: 'photo' }] })
  assert.ok(cover)
  assert.equal(await disk.put({ cover, bytes: data, current: async () => true }), true)
  const app = express().use(express.json()).use('/files', fileRouter).use('/gallery', galleryRouter).use(errorMiddleware)
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  onTestFinished(async () => { server.closeAllConnections(); server.close(); uninstallQueue(); uninstall(); for (const spy of spies) spy.mockRestore(); await rm(root, { recursive: true, force: true }) })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const base = `http://127.0.0.1:${address.port}`
  const headers = { Authorization: 'Bearer ' + signAccessToken({ sub: 'owner', sid: 'session' }), 'Content-Type': 'application/json' }
  const post = (path: string, items: unknown[]) => fetch(base + path, { method: 'POST', headers, body: JSON.stringify({ items }) })
  const before = fileQueries
  const grantResponse = await post('/files/batch/thumbnails', [{ id: 'photo' }])
  const grant = (await grantResponse.json() as { items: any[] }).items[0]
  assert.equal(fileQueries - before, 1)
  assert.equal(grant.local, true)
  assert.equal(grant.url, undefined)
  const beforeListing = fileQueries
  const listing = await (await fetch(base + '/gallery', { headers })).json() as { thumbnailGrants: any[] }
  assert.equal(fileQueries - beforeListing, 1)
  assert.equal(listing.thumbnailGrants[0].revision, cover.revision)
  assert.equal(listing.thumbnailGrants[0].version, thumbnailVersion(file))
  const numberedBefore = authorizationQueries
  const numberedGallery = await fetch(base + '/gallery?page=1&limit=1', { headers })
  assert.equal(numberedGallery.status, 200)
  assert.equal(authorizationQueries - numberedBefore, 1)
  assert.deepEqual(authorizationIds, ['photo'])
  const cursorBefore = authorizationQueries
  const cursorDrive = await fetch(base + '/files?limit=1', { headers })
  assert.equal(cursorDrive.status, 200)
  assert.equal(authorizationQueries - cursorBefore, 1)
  assert.deepEqual(authorizationIds, ['photo'])
  const numberedDriveBefore = authorizationQueries
  const numberedDrive = await fetch(base + '/files?page=1&limit=1', { headers })
  assert.equal(numberedDrive.status, 200)
  assert.equal(authorizationQueries - numberedDriveBefore, 1)
  assert.deepEqual(authorizationIds, ['photo'])
  const idsBefore = authorizationQueries
  const idsOnly = await fetch(base + '/files?idsOnly=1', { headers })
  assert.equal(idsOnly.status, 200)
  assert.equal(authorizationQueries, idsBefore)
  assert.equal('thumbnailGrants' in (await idsOnly.json() as object), false)
  const priorLookups = lookup.mock.calls.length
  const get = await fetch(base + '/files/photo/thumbnail?v=' + grant.version, { headers })
  assert.equal(get.status, 200)
  assert.deepEqual(Buffer.from(await get.arrayBuffer()), data)
  assert.equal(lookup.mock.calls.length, priorLookups, 'a local GET skips the repair job lookup')
  const readForGet = disk.read.bind(disk)
  const revokeGet = spyOn(disk, 'read').mockImplementation(async current => {
    const bytes = await readForGet(current)
    authorized = false
    return bytes
  })
  const revokedGet = await fetch(base + '/files/photo/thumbnail?v=' + grant.version, { headers, redirect: 'manual' })
  assert.equal(revokedGet.status, 404)
  assert.equal(revokedGet.headers.get('location'), null)
  revokeGet.mockRestore()
  authorized = true
  const replacementDigest = 'b'.repeat(64)
  const replacementKey = thumbnailKey({ id: 'job', lease: 'worker-2', digest: replacementDigest })
  const changeGet = spyOn(disk, 'read').mockImplementation(async current => {
    const bytes = await readForGet(current)
    // WHY: Publication revision follows the approved WebP receipt; contentSha256 alone is not a publication change.
    job.outputKey = replacementKey
    proof.objectKey = replacementKey
    proof.digest = replacementDigest
    return bytes
  })
  const changedGet = await fetch(base + '/files/photo/thumbnail?v=' + grant.version, { headers, redirect: 'manual' })
  assert.equal(changedGet.status, 409)
  assert.equal(changedGet.headers.get('location'), null)
  changeGet.mockRestore()
  job.outputKey = key
  proof.objectKey = key
  proof.digest = digest
  beforeResolve = () => { file.checksum = 'replacement'; job.sourceVersion = sourceVersion(file) }
  const changedBeforeRead = await fetch(base + '/files/photo/thumbnail?v=' + grant.version, { headers, redirect: 'manual' })
  assert.equal(changedBeforeRead.status, 409)
  assert.equal(changedBeforeRead.headers.get('location'), null)
  file.checksum = 'source'
  job.sourceVersion = sourceVersion(file)
  const request = { id: 'photo', version: grant.version, revision: grant.revision }
  const beforeBytes = fileQueries
  const response = await post('/files/batch/thumbnail-bytes', [request])
  assert.equal(fileQueries - beforeBytes, 2)
  const body = Buffer.from(await response.arrayBuffer())
  assert.equal(body.readUInt32BE(0), data.length)
  assert.deepEqual(body.subarray(4), data)
  const read = disk.read.bind(disk)
  const race = spyOn(disk, 'read').mockImplementation(async current => {
    const bytes = await read(current)
    authorized = false
    return bytes
  })
  const revokedDuringRead = Buffer.from(await (await post('/files/batch/thumbnail-bytes', [request])).arrayBuffer())
  assert.equal(revokedDuringRead.readUInt32BE(0), 0)
  race.mockRestore()
  authorized = true
  const stale = Buffer.from(await (await post('/files/batch/thumbnail-bytes', [{ ...request, revision: 'f'.repeat(64) }])).arrayBuffer())
  assert.equal(stale.readUInt32BE(0), 0)
  authorized = false
  const denied = Buffer.from(await (await post('/files/batch/thumbnail-bytes', [request])).arrayBuffer())
  assert.equal(denied.readUInt32BE(0), 0)
  authorized = true
  proof.verifyAfter = new Date()
  const unverified = Buffer.from(await (await post('/files/batch/thumbnail-bytes', [request])).arrayBuffer())
  assert.equal(unverified.readUInt32BE(0), 0)
  proof.verifyAfter = null
  const handle = await open(join(root, 'gallery', cover.revision + '.cover'), 'r+')
  await handle.write(Buffer.from([0]), 0, 1, 256)
  await handle.close()
  const corrupt = Buffer.from(await (await post('/files/batch/thumbnail-bytes', [request])).arrayBuffer())
  assert.equal(corrupt.readUInt32BE(0), 0)
  assert.equal(disk.has(cover), false)
  assert.ok(hints > 0)
  assert.equal(accountReads, 0)
  assert.ok(proofQueries > 0)
})
