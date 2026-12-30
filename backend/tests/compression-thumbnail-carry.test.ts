import assert from 'node:assert/strict'
import { test } from 'bun:test'
import type { Prisma } from '@prisma/client'
import { carryThumbnail, overrideSource } from '../src/modules/compression/replacement-thumbnail.js'
import { thumbnailArtifact, thumbnailKey } from '../src/modules/media/artifact.js'
import { sourceVersion } from '../src/modules/media/version.js'

const file = { id: 'file', userId: 'owner', provider: 's3', connectedAccountId: 'account',
  providerFileId: 'old', checksum: null, sizeBytes: 100n, mimeType: 'video/mp4' }
const next = { version: sourceVersion({ ...file, providerFileId: 'new' }), mimeType: 'video/webm' }
const id = 'job'
const outputKey = thumbnailKey({ id, lease: 'lease', digest: 'a'.repeat(64) })
const ready = { id, outputKey, outputBytes: 100, updatedAt: new Date(), sourceEtag: 'previous' }

function fixture(rows: typeof ready[]) {
  const updates: unknown[] = []
  const deletes: unknown[] = []
  const tx = { mediaJob: {
    findMany({ where }: { where: Prisma.MediaJobWhereInput }) {
      assert.deepEqual(where, { fileId: file.id, userId: file.userId, sourceVersion: sourceVersion(file),
        task: 'video.thumbnail', status: 'completed', outputKey: { not: null } })
      return rows
    },
    deleteMany({ where }: { where: unknown }) { deletes.push(where) },
    update({ data }: { data: unknown }) { updates.push(data) },
  } } as unknown as Prisma.TransactionClient
  return { tx, updates, deletes }
}

test('verified replacement keeps the existing WebP and drops only other jobs', async () => {
  const { tx, updates, deletes } = fixture([ready])
  assert.ok(thumbnailArtifact(ready))
  assert.equal(await carryThumbnail(tx, { file, next }), true)
  assert.deepEqual(deletes, [{ fileId: file.id, userId: file.userId, id: { not: id } }])
  assert.deepEqual(updates, [{ sourceVersion: next.version, sourceEtag: null }])
})

test('missing or malformed thumbnails require normal scheduling', async () => {
  for (const rows of [[], [{ ...ready, outputKey: 'wrong' }]]) {
    const { tx, updates } = fixture(rows)
    assert.equal(await carryThumbnail(tx, { file, next }), false)
    assert.equal(updates.length, 0)
  }
})

test('only a current manual video frame follows the compressed video', () => {
  const manual = { ...file, thumbnailOverrideVersion: 'chosen', thumbnailOverrideSource: sourceVersion(file) }
  assert.equal(overrideSource(manual, next), next.version)
  assert.equal(overrideSource({ ...manual, thumbnailOverrideSource: 'old' }, next), null)
  assert.equal(overrideSource(manual, { ...next, mimeType: 'image/jpeg' }), null)
})
