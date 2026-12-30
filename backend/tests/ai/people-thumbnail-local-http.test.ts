import { test, spyOn, onTestFinished } from 'bun:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { S3Client } from '@aws-sdk/client-s3'
import express from 'express'
import { faceGrant, faceProfileId, faceQuality, faceVector } from './face-fixture.js'

Object.assign(process.env, { DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4) })
const { prisma } = await import('../../src/config/prisma.js')
const { signAccessToken } = await import('../../src/utils/jwt.js')
const { encryptText } = await import('../../src/utils/crypto.js')
const { errorMiddleware } = await import('../../src/middleware/error.middleware.js')
const { peopleRouter } = await import('../../src/modules/ai/people.routes.js')
const { loadProfileCatalog } = await import('../../src/modules/ai/profile-catalog.js')
const { resultSourceVersion } = await import('../../src/modules/ai/result-source.js')
const { cropIdentityKey } = await import('../../src/modules/ai/people-crop-identity.js')
const { digest: fingerprint } = await import('../../src/modules/ai/people-repository.js')
const { resolvePeopleCovers } = await import('../../src/modules/ai/people-thumbnail-batch.js')
const { residentPeopleGrants } = await import('../../src/modules/ai/people-thumbnail-routes.js')
const { ReplicaDisk } = await import('../../src/modules/thumbnail-replicas/disk.js')
const { installReplicaDisk } = await import('../../src/modules/thumbnail-replicas/service.js')

test('People HTTP grants and bytes use real private disk, current access and no provider traffic', async () => {
  loadProfileCatalog()
  const userId = 'owner'
  const id = 'a'.repeat(64)
  const data = Buffer.from('UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA', 'base64')
  const digest = createHash('sha256').update(data).digest('hex')
  const key = `.9drive-private/processing/11111111-2222-4333-8444-555555555555/thumbnail.webp/${digest}`
  const frameDigest = 'b'.repeat(64)
  const box = [0.1, 0.1, 0.5, 0.5]
  const file = { id: 'file', userId, provider: 's3', providerFileId: 'source', connectedAccountId: 'account',
    status: 'active', deletedAt: null, pendingSha256: null, contentSha256: 'c'.repeat(64), sizeBytes: 123n,
    mimeType: 'image/jpeg', checksum: 'checksum', compressedVersion: null,
    connectedAccount: { id: 'account', userId, provider: 's3', status: 'connected', s3StorageConfig: { userId, status: 'active' } } }
  const version = resultSourceVersion(file)
  const completedAt = new Date('2025-01-01T00:00:00Z')
  let enabled = true
  let session = true
  let fileQueries = 0
  let revokeAfterRead = false
  let accountReads = 0
  let proofActive = true
  let signingAllowed = true
  const face = { id, userId, resultId: 'result', fileId: file.id, slot: 0, profileId: faceProfileId, sampleIndex: -1, frames: [0], ignored: false }
  const result = { id: 'result', userId, fileId: file.id, profileId: faceProfileId, sourceVersion: version, completedAt,
    modelId: faceGrant.modelId, modelRevision: faceGrant.modelRevision, videoFaceConsent: true,
    result: { faces: [{ box, frameIndex: 0, score: 1, quality: faceQuality, vector: faceVector(1) }] },
    frameDigests: [{ digest: frameDigest, timestampMs: 0 }],
    peopleSource: { available: true, userId, resultId: 'result', fileId: file.id, profileId: faceProfileId, version: completedAt },
    job: { file } }
  const receipt = { userId, profileId: faceProfileId, faceId: id,
    identity: cropIdentityKey({ userId, fileId: file.id, sourceVersion: version, digest: frameDigest, box }),
    proof: fingerprint(frameDigest), objectKey: key, sizeBytes: data.length, digest }
  const proof = { userId, fileId: file.id, accountId: 'account', objectKey: key, bytes: BigInt(data.length), digest,
    verifiedEtag: '"current"', verifiedVersion: null, verifyAfter: null, deleteAfter: null }
  const tx = {
    user: { findFirst: async () => ({ id: userId, sessions: session ? [{ id: 'session' }] : [],
      aiVectorPolicy: { face: true }, aiPeopleState: { enabled, revision: 1 } }) },
    aiPeopleFace: { findMany: async () => [face] },
    aiOwnerProfile: { findMany: async () => [{ profileId: faceProfileId, disposition: 'available', scopeEpoch: 1 }] },
    aiResult: { findMany: async () => [result] },
    file: { findMany: async (args: any) => { fileQueries++; assert.equal(args.select.connectedAccount.select.s3StorageConfig.select.userId, true); if (revokeAfterRead) { revokeAfterRead = false; enabled = false } return [file] } },
    aiPeopleThumbnail: { findMany: async () => [receipt] },
    privateArtifact: { findMany: async () => proofActive ? [proof] : [] },
    s3StorageConfig: { findMany: async () => { accountReads++; return [{ connectedAccountId: 'account', userId,
      status: 'active', bucket: 'fixture', region: 'us-east-1', endpoint: signingAllowed ? 'https://s3.example.test' : 'http://invalid.test',
      forcePathStyle: true, accessKeyIdEncrypted: encryptText('fixture'), secretAccessKeyEncrypted: encryptText('fixture') }] } },
    mediaRecoveryJob: { findMany: async () => [] },
  }
  let storageCalls = 0
  const spies = [
    spyOn(prisma, '$transaction').mockImplementation((async (fn: (db: unknown) => Promise<unknown>) => fn(tx)) as never),
    spyOn(prisma.userSession, 'findUnique').mockImplementation((async () => ({ revokedAt: null, expiresAt: new Date(Date.now() + 60_000) })) as never),
    spyOn(prisma.user, 'findUnique').mockImplementation((async () => ({ role: 'admin', status: 'active' })) as never),
    spyOn(S3Client.prototype, 'send').mockImplementation((() => { storageCalls++; throw Error('unexpected S3 operation') }) as never),
  ]
  const root = await mkdtemp(join(tmpdir(), '9drive-people-replica-'))
  const disk = await ReplicaDisk.create({ root, kind: 'people', budget: { bytes: 1024 * 1024, floor: 0 } })
  let uninstall = installReplicaDisk(disk, { read: true, write: true })
  const [cover] = await resolvePeopleCovers({ db: tx as never, scope: { userId, sessionId: 'session' }, targets: [{ userId, kind: 'people', id, ignored: false }] })
  assert.ok(cover)
  assert.equal(await disk.put({ cover, bytes: data, current: async () => true }), true)
  const beforeGrants = fileQueries
  const resident = await residentPeopleGrants({ userId, sessionId: 'session' }, [{ id }, { id, ignored: false }, { id }])
  assert.equal(resident.length, 1)
  assert.equal(fileQueries - beforeGrants, 1)
  const app = express().use(express.json()).use('/system/ai/people', peopleRouter({} as never)).use(errorMiddleware)
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  onTestFinished(async () => { server.closeAllConnections(); server.close(); uninstall(); for (const spy of spies) spy.mockRestore(); await rm(root, { recursive: true, force: true }) })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const base = `http://127.0.0.1:${address.port}/system/ai/people`
  const headers = { Authorization: 'Bearer ' + signAccessToken({ sub: userId, sid: 'session' }), 'Content-Type': 'application/json' }
  const post = (path: string, items: unknown[]) => fetch(base + path, { method: 'POST', headers, body: JSON.stringify({ items }) })
  const grants = await (await post('/faces/thumbnails', [{ id }])).json() as { items: any[] }
  assert.equal(grants.items[0].state, 'ready')
  assert.equal(grants.items[0].local, true)
  assert.equal(grants.items[0].revision, cover.revision)
  const localKnown = await (await post('/faces/thumbnails', [{ id, known: cover.revision }])).json() as { items: any[] }
  assert.equal(localKnown.items[0].local, true)
  assert.equal(localKnown.items[0].cached, undefined)
  assert.equal(localKnown.items[0].url, undefined)
  assert.equal(accountReads, 0)
  uninstall()
  const memory = await (await post('/faces/thumbnails', [{ id, known: cover.revision }])).json() as { items: any[] }
  assert.deepEqual(memory.items[0], { id, ignored: false, state: 'ready', revision: cover.revision, bytes: data.length, digest, cached: true })
  assert.equal(accountReads, 0, 'known bytes with proof do not sign')
  proofActive = false
  const missing = await (await post('/faces/thumbnails', [{ id }])).json() as { items: any[] }
  assert.deepEqual(missing.items[0], { id, ignored: false, state: 'resolve' })
  const missingKnown = await (await post('/faces/thumbnails', [{ id, known: cover.revision }])).json() as { items: any[] }
  assert.equal(missingKnown.items[0].state, 'resolve')
  assert.equal(accountReads, 0, 'missing proof never signs')
  proofActive = true
  const invalidKnown = await post('/faces/thumbnails', [{ id, known: 'invalid' }])
  assert.equal(invalidKnown.status, 400)
  assert.equal(accountReads, 0)
  const signed = await (await post('/faces/thumbnails', [{ id, known: 'f'.repeat(64) }])).json() as { items: any[] }
  assert.equal(signed.items[0].state, 'ready')
  assert.equal(signed.items[0].revision, cover.revision)
  assert.equal(signed.items[0].ifMatch, proof.verifiedEtag)
  assert.equal(signed.items[0].cached, undefined)
  assert.equal(signed.items[0].local, undefined)
  assert.equal(signed.items[0].known, undefined)
  const url = new URL(signed.items[0].url)
  assert.equal(url.protocol, 'https:')
  assert.ok(url.searchParams.get('X-Amz-SignedHeaders')?.split(';').includes('if-match'))
  assert.ok(url.searchParams.get('X-Amz-Signature'))
  assert.equal(accountReads, 1)
  signingAllowed = false
  const failed = await (await post('/faces/thumbnails', [{ id }])).json() as { items: any[] }
  assert.equal(failed.items[0].state, 'resolve')
  assert.equal(accountReads, 2)
  signingAllowed = true
  uninstall = installReplicaDisk(disk, { read: true, write: true })
  const bytes = Buffer.from(await (await post('/faces/thumbnail-bytes', [{ id, revision: cover.revision }])).arrayBuffer())
  assert.equal(bytes.readUInt32BE(0), data.length)
  assert.deepEqual(bytes.subarray(4), data)
  const before = fileQueries
  const response = await fetch(`${base}/faces/${id}/thumbnail`, { headers })
  assert.equal(response.status, 200)
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), data)
  assert.equal(fileQueries - before, 2)
  revokeAfterRead = true
  const revokedDuringRead = Buffer.from(await (await post('/faces/thumbnail-bytes', [{ id, revision: cover.revision }])).arrayBuffer())
  assert.equal(revokedDuringRead.readUInt32BE(0), 0)
  enabled = true
  revokeAfterRead = true
  const revokedGet = await fetch(`${base}/faces/${id}/thumbnail`, { headers })
  assert.equal(revokedGet.status, 404)
  enabled = false
  const denied = Buffer.from(await (await post('/faces/thumbnail-bytes', [{ id, revision: cover.revision }])).arrayBuffer())
  assert.equal(denied.readUInt32BE(0), 0)
  enabled = true
  session = false
  const revoked = await (await post('/faces/thumbnails', [{ id }])).json() as { items: any[] }
  assert.equal(revoked.items[0].state, 'denied')
  assert.equal(accountReads, 2)
  assert.equal(storageCalls, 0)
})
