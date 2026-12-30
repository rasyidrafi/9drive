import { mock, test, afterEach } from 'bun:test'
import assert from 'node:assert/strict'

Object.assign(process.env, { DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4) })
const face = 'a'.repeat(64)
const digest = 'b'.repeat(64)
const objectKey = `.9drive-private/processing/11111111-2222-4333-8444-555555555555/thumbnail.webp/${digest}`
const source = { resultId: 'result', profileId: 'profile', fileId: 'file', scopeEpoch: 1, ignored: false,
  sourceVersion: 'source', version: 1, box: [0, 0, 1, 1], digest: 'c'.repeat(64), transient: false }
mock.module('../../src/modules/ai/people-thumbnail-access.js', () => ({ loadThumbnailSourcesTx: async (_db: unknown, requests: unknown[]) => requests.map(() => source) }))
mock.module('../../src/modules/ai/people-crop-identity.js', () => ({ cropIdentityKey: (parts: { recoveryPin?: string | null }) =>
  parts.recoveryPin ? `identity:${parts.recoveryPin}` : 'identity' }))
mock.module('../../src/modules/ai/people-thumbnail.js', () => ({ parseBox: (box: number[]) => box }))
let proof = true
mock.module('../../src/modules/s3/browser-artifacts.js', () => ({ browserGrants: async (_db: unknown, artifacts: any[]) =>
  new Map(proof ? artifacts.map(artifact => [artifact, { cached: true }]) : []) }))
const { resolvePeopleCovers } = require('../../src/modules/ai/people-thumbnail-batch.js')
const { digest: fingerprint } = require('../../src/modules/ai/people-repository.js')
const { sourceVersion } = require('../../src/modules/media/version.js')
const target = { userId: 'owner', kind: 'people', id: face, ignored: false }
const savedEnv = { delivery: process.env.MEDIA_RECOVERY_ENABLED, enforce: process.env.MEDIA_RECOVERY_ENFORCE_RESTRICTIONS }

afterEach(() => {
  for (const [key, value] of [['MEDIA_RECOVERY_ENABLED', savedEnv.delivery], ['MEDIA_RECOVERY_ENFORCE_RESTRICTIONS', savedEnv.enforce]] as const) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  proof = true
})

function activeFile() {
  return { id: 'file', userId: 'owner', provider: 's3', status: 'active', deletedAt: null, pendingSha256: null,
    providerFileId: 'provider-file', checksum: 'checksum', sizeBytes: 1000n, mimeType: 'image/webp',
    contentSha256: 'f'.repeat(64), connectedAccountId: 'account',
    connectedAccount: { id: 'account', userId: 'owner', provider: 's3', status: 'connected',
      s3StorageConfig: { userId: 'owner', status: 'active' } } }
}

function restrictedDb(file: ReturnType<typeof activeFile>, rows: any[], receiptIdentity: string) {
  return {
    user: { findFirst: async () => ({ id: 'owner', sessions: [{ id: 'session' }] }) },
    file: { findMany: async () => [file] },
    mediaRecoveryJob: { findMany: async () => rows },
    aiPeopleThumbnail: { findMany: async () => [{ userId: 'owner', faceId: face, profileId: 'profile',
      identity: receiptIdentity, proof: fingerprint(source.digest), objectKey, sizeBytes: 123, digest }] },
  }
}

function recoveryRow(file: ReturnType<typeof activeFile>, overrides: Record<string, unknown> = {}) {
  return { fileId: file.id, sourceVersion: sourceVersion(file), previewRestricted: false,
    sourceSha256: file.contentSha256, status: 'READY', outcome: 'REPAIRED', reasonCode: null,
    artifactKey: 'd'.repeat(64), outputMime: 'image/webp', outputBytes: 456n, outputDigest: 'e'.repeat(64),
    coverageSummary: null, ...overrides }
}

const scope = { userId: 'owner', sessionId: 'session' }

test('batch resolution preserves order, requires session, account and private proof', async () => {
  let queries = 0
  let session = 'session'
  let currentKey = objectKey
  const file = activeFile()
  const db = {
    user: { findFirst: async () => ({ id: 'owner', sessions: [{ id: session }] }) },
    file: { findMany: async () => { queries++; return [file] } },
    mediaRecoveryJob: { findMany: async () => [] },
    aiPeopleThumbnail: { findMany: async () => [{ userId: 'owner', faceId: face, profileId: 'profile', identity: 'identity',
      proof: fingerprint(source.digest), objectKey: currentKey, sizeBytes: 123, digest }] },
  }
  const covers = await resolvePeopleCovers({ db, scope, targets: [target, { ...target, userId: 'other' }, target] })
  assert.equal(covers.length, 3)
  assert.equal(covers[0]?.artifact.receipt.digest, digest)
  assert.equal(covers[1], undefined)
  assert.equal(covers[2]?.revision, covers[0]?.revision)
  assert.equal(queries, 1)
  currentKey = `.9drive-private/processing/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee/thumbnail.webp/${digest}`
  const replaced = await resolvePeopleCovers({ db, scope, targets: [target] })
  assert.equal(replaced[0]?.revision, covers[0]?.revision)
  proof = false
  assert.equal((await resolvePeopleCovers({ db, scope, targets: [target] }))[0], undefined)
  proof = true
  session = 'revoked'
  assert.equal((await resolvePeopleCovers({ db, scope, targets: [target] }))[0], undefined)
  session = 'session'
  file.connectedAccount.userId = 'other'
  assert.equal((await resolvePeopleCovers({ db, scope, targets: [target] }))[0], undefined)
})

test('restricted file publishes only with verified recovery pin-bound receipt', async () => {
  process.env.MEDIA_RECOVERY_ENABLED = 'true'
  const file = activeFile()
  const row = recoveryRow(file)
  const pin = `recovery:${row.artifactKey}:${row.outputDigest}`
  const pinned = await resolvePeopleCovers({ db: restrictedDb(file, [row], `identity:${pin}`), scope, targets: [target] })
  assert.equal(pinned[0]?.artifact.receipt.digest, digest)
  const unpinned = await resolvePeopleCovers({ db: restrictedDb(file, [row], 'identity'), scope, targets: [target] })
  assert.equal(unpinned[0], undefined)
})

test('restricted file stays denied for preview restrictions and ambiguous presentations', async () => {
  process.env.MEDIA_RECOVERY_ENABLED = 'true'
  const file = activeFile()
  for (const rows of [
    [recoveryRow(file, { previewRestricted: true, status: 'WAITING_SOURCE', outcome: null, artifactKey: null, outputDigest: null, outputMime: null, outputBytes: null, sourceSha256: null })],
    [recoveryRow(file, { status: 'UNAVAILABLE', outcome: 'UNAVAILABLE', reasonCode: 'AMBIGUOUS_PRESENTATION', artifactKey: null, outputDigest: null, outputMime: null, outputBytes: null })],
  ]) {
    const cover = await resolvePeopleCovers({ db: restrictedDb(file, rows, 'identity'), scope, targets: [target] })
    assert.equal(cover[0], undefined)
  }
})

test('restricted file rejects NORMAL, mime mismatch, missing artifact and source mismatch', async () => {
  process.env.MEDIA_RECOVERY_ENABLED = 'true'
  const file = activeFile()
  for (const overrides of [
    { outcome: 'NORMAL' },
    { outputMime: 'image/png' },
    { artifactKey: null },
    { sourceSha256: '1'.repeat(64), previewRestricted: true },
  ]) {
    const cover = await resolvePeopleCovers({ db: restrictedDb(file, [recoveryRow(file, overrides)], 'identity'), scope, targets: [target] })
    assert.equal(cover[0], undefined)
  }
})

test('restricted file rejects empty content digest publication', async () => {
  process.env.MEDIA_RECOVERY_ENABLED = 'true'
  const file = { ...activeFile(), contentSha256: '' }
  const row = recoveryRow(file, { previewRestricted: true, sourceSha256: '' })
  const pin = `recovery:${row.artifactKey}:${row.outputDigest}`
  assert.equal((await resolvePeopleCovers({ db: restrictedDb(file, [row], `identity:${pin}`), scope, targets: [target] }))[0], undefined)
})

test('restricted file stays denied when recovery delivery is disabled', async () => {
  process.env.MEDIA_RECOVERY_ENFORCE_RESTRICTIONS = 'true'
  delete process.env.MEDIA_RECOVERY_ENABLED
  const file = activeFile()
  const row = recoveryRow(file)
  const pin = `recovery:${row.artifactKey}:${row.outputDigest}`
  assert.equal((await resolvePeopleCovers({ db: restrictedDb(file, [row], `identity:${pin}`), scope, targets: [target] }))[0], undefined)
  process.env.MEDIA_RECOVERY_ENABLED = 'false'
  assert.equal((await resolvePeopleCovers({ db: restrictedDb(file, [row], `identity:${pin}`), scope, targets: [target] }))[0], undefined)
})
