import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { cropIdentityKey } from '../../src/modules/ai/people-crop-identity.js'

test('publication and observation IDs never invalidate a crop; owner, file and pixel changes do', () => {
  const base = { userId: 'owner', fileId: 'file', sourceVersion: 'source', digest: 'frame', box: [0, 0, 1, 1] }
  const a = { ...base, profileId: 'a', resultId: 'a', faceId: 'a', version: 1, scopeEpoch: 1 }
  const b = { ...base, profileId: 'b', resultId: 'b', faceId: 'b', version: 2, scopeEpoch: 2 }
  assert.equal(cropIdentityKey(a), cropIdentityKey(b))
  for (const change of [{ userId: 'other' }, { fileId: 'other' }, { digest: 'other' },
    { sourceVersion: 'other' }, { box: [0.1, 0, 1, 1] }])
    assert.notEqual(cropIdentityKey(a), cropIdentityKey({ ...b, ...change }))
})

test('bounded video verification does not enable whole-file staging', async () => {
  Object.assign(process.env, { DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
    VIDEO_FACE_ANALYSIS_ENABLED: 'true', JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4) })
  const { sourceVersion } = await import('../../src/modules/media/version.js')
  const { canStreamVideoDigest, hasVerifiedPeopleSource } = await import('../../src/modules/ai/verified-people-source.js')
  const file = { id: 'file', provider: 's3', userId: 'owner', connectedAccountId: 'account', providerFileId: 'key',
    sizeBytes: 220_000_000n, contentSha256: 'a'.repeat(64), checksum: null, mimeType: 'video/mp4', compressedVersion: '' }
  file.compressedVersion = sourceVersion(file)
  assert.equal(canStreamVideoDigest(file), true)
  assert.equal(hasVerifiedPeopleSource(file), false)
  assert.equal(canStreamVideoDigest({ ...file, compressedVersion: null }), true)
  assert.equal(canStreamVideoDigest({ ...file, compressedVersion: 'outdated' }), false)
  assert.equal(canStreamVideoDigest({ ...file, compressedVersion: null, mimeType: 'image/webp' }), false)
  assert.equal(canStreamVideoDigest({ ...file, contentSha256: null }), false)
  file.sizeBytes = 268_435_457n
  file.compressedVersion = sourceVersion(file)
  assert.equal(canStreamVideoDigest(file), false)
})
