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

test('different encoded frames produce different crop identities and receipt keys', async () => {
  const { default: sharp } = await import('sharp')
  const { frameDigest } = await import('../../src/modules/ai/input-rendition.js')
  const { getPublishedCanonicalPreview } = await import('../../src/modules/ai/canonical-preview.js')
  const red = await sharp({ create: { width: 32, height: 32, channels: 3, background: 'red' } }).webp().toBuffer()
  const blue = await sharp({ create: { width: 32, height: 32, channels: 3, background: 'blue' } }).webp().toBuffer()
  const digest = frameDigest(red)
  const otherDigest = frameDigest(blue)
  const base = { userId: 'owner', fileId: 'video', sourceVersion: 'source', digest, box: [0, 0, 1, 1] }
  assert.notEqual(cropIdentityKey(base), cropIdentityKey({ ...base, digest: otherDigest }))
  const key = `.9drive-private/processing/11111111-2222-4333-8444-555555555555/frame-0.webp/${digest}`
  const db = { aiCanonicalPreview: { findFirst: async ({ where }: any) =>
    where.userId === base.userId && where.fileId === base.fileId && where.digest === digest
      ? { digest, objectKey: key, sizeBytes: red.length } : null } }
  assert.deepEqual(await getPublishedCanonicalPreview(db as never, base), { key, digest, bytes: red.length, mime: 'image/webp' })
  assert.equal(await getPublishedCanonicalPreview(db as never, { ...base, digest: otherDigest }), null)
  assert.equal(await getPublishedCanonicalPreview(db as never, { ...base, userId: 'other' }), null)
})
