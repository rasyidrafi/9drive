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
mock.module('../../src/modules/ai/people-crop-identity.js', () => ({ cropIdentityKey: () => 'identity' }))
mock.module('../../src/modules/ai/people-thumbnail.js', () => ({ parseBox: (box: number[]) => box }))
let proof = true
mock.module('../../src/modules/s3/browser-artifacts.js', () => ({ browserGrants: async (_db: unknown, artifacts: any[]) =>
  new Map(proof ? artifacts.map(artifact => [artifact, { cached: true }]) : []) }))
const { resolvePeopleCovers } = require('../../src/modules/ai/people-thumbnail-batch.js')
const { digest: fingerprint } = require('../../src/modules/ai/people-repository.js')
const { frameCropIdentity } = require('../../src/modules/ai/people-thumbnail-transient.js')
const target = { userId: 'owner', kind: 'people', id: face, ignored: false }

afterEach(() => {
  proof = true
})

const scope = { userId: 'owner', sessionId: 'session' }
function activeFile() {
  return { id: 'file', userId: 'owner', provider: 's3', status: 'active', deletedAt: null, pendingSha256: null,
    providerFileId: 'provider-file', checksum: 'checksum', sizeBytes: 1000n, mimeType: 'image/webp',
    contentSha256: 'f'.repeat(64), connectedAccountId: 'account',
    connectedAccount: { id: 'account', userId: 'owner', provider: 's3', status: 'connected',
      s3StorageConfig: { userId: 'owner', status: 'active' } } }
}

test('batch resolution preserves order, requires session, account and private proof', async () => {
  let queries = 0
  let session = 'session'
  let currentKey = objectKey
  const file = activeFile()
  const db = {
    user: { findFirst: async () => ({ id: 'owner', sessions: [{ id: session }] }) },
    file: { findMany: async () => { queries++; return [file] } },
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


test('alternate face frames survive cold cache and verified compression but never cross observation scope', async () => {
  const original = { ...source }
  Object.assign(source, { transient: true, requestedFrameIndex: 2 })
  try {
    const identity = frameCropIdentity(source)
    const db = {
      user: { findFirst: async () => ({ id: 'owner', sessions: [{ id: 'session' }] }) },
      file: { findMany: async () => [activeFile()] },
      aiPeopleThumbnail: { findMany: async () => [] },
      aiFrameCrop: { findMany: async () => [{ userId: 'owner', faceId: face, profileId: 'profile', identity,
        objectKey, sizeBytes: 123, digest }] },
    }
    const lookup = async () => (await resolvePeopleCovers({ db, scope, targets: [{ ...target, frame: 2 }] }))[0]
    const first = await lookup()
    assert.equal(first?.artifact.receipt.digest, digest)
    source.sourceVersion = 'compressed'
    assert.equal((await lookup())?.revision, first.revision)
    source.scopeEpoch++
    assert.equal(await lookup(), undefined)
  } finally {
    Object.assign(source, original)
    Reflect.deleteProperty(source, 'requestedFrameIndex')
  }
})
