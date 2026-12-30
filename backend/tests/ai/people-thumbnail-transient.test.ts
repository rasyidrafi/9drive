import { test } from 'bun:test'
import assert from 'node:assert/strict'
import type { ThumbnailSource } from '../../src/modules/ai/people-thumbnail-access.js'
import { forgetTransientReceipt, rememberTransientReceipt, transientReceipt } from '../../src/modules/ai/people-thumbnail-transient.js'

test('transient crop receipts are bound to owner, face, exact frame and source epoch', () => {
  const source: ThumbnailSource = { resultId: 'result', profileId: 'profile', fileId: 'file', scopeEpoch: 1,
    ignored: false, sourceVersion: 'version', version: 1, box: [0, 0, 1, 1], digest: 'a'.repeat(64),
    requestedFrameIndex: 2, transient: true }
  const receipt = { key: 'key', bytes: 10, digest: 'b'.repeat(64), mime: 'image/webp' as const }
  rememberTransientReceipt({ userId: 'owner', faceId: 'face', source, cropKey: 'crop' }, receipt)
  assert.equal(transientReceipt({ userId: 'owner', faceId: 'face', source, cropKey: 'crop' }), receipt)
  assert.equal(transientReceipt({ userId: 'other', faceId: 'face', source, cropKey: 'crop' }), undefined)
  assert.equal(transientReceipt({ userId: 'owner', faceId: 'other', source, cropKey: 'crop' }), undefined)
  assert.equal(transientReceipt({ userId: 'owner', faceId: 'face', source: { ...source, requestedFrameIndex: 3 }, cropKey: 'crop' }), undefined)
  assert.equal(transientReceipt({ userId: 'owner', faceId: 'face', source: { ...source, scopeEpoch: 2 }, cropKey: 'crop' }), undefined)
  assert.equal(transientReceipt({ userId: 'owner', faceId: 'face', source: { ...source, ignored: true }, cropKey: 'crop' }), undefined)
  forgetTransientReceipt({ userId: 'owner', faceId: 'face', source, cropKey: 'crop' })
  assert.equal(transientReceipt({ userId: 'owner', faceId: 'face', source, cropKey: 'crop' }), undefined)
  rememberTransientReceipt({ userId: 'owner', faceId: 'oldest', source, cropKey: 'crop' }, receipt)
  for (let index = 0; index < 256; index++) rememberTransientReceipt({ userId: 'owner', faceId: `face-${index}`, source, cropKey: 'crop' }, receipt)
  assert.equal(transientReceipt({ userId: 'owner', faceId: 'oldest', source, cropKey: 'crop' }), undefined)
  assert.equal(transientReceipt({ userId: 'owner', faceId: 'face-255', source, cropKey: 'crop' }), receipt)
})
