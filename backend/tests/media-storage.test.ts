import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { thumbnailArtifact, thumbnailKey } from '../src/modules/media/artifact.js'
import { maxResultBytes } from '../src/modules/media/profile.js'

test('a thumbnail retry uses the same private key and new leases publish distinct immutable objects', () => {
  const request = { id: randomUUID(), lease: randomUUID(), digest: 'ab'.repeat(32) }
  const key = thumbnailKey(request)
  assert.ok(key.length <= 256)
  assert.ok(key.startsWith(`.9drive-private/thumb/${request.id}/`))
  assert.ok(!key.includes(request.lease))
  assert.equal(key, thumbnailKey(request))
  assert.notEqual(key, thumbnailKey({ ...request, lease: randomUUID() }))
  assert.notEqual(key, thumbnailKey({ ...request, id: randomUUID() }))
  assert.notEqual(key, thumbnailKey({ ...request, digest: 'cd'.repeat(32) }))
  assert.deepEqual(thumbnailArtifact({ id: request.id, outputKey: key, outputBytes: maxResultBytes }),
    { key, bytes: maxResultBytes, digest: request.digest, mime: 'image/webp' })
})

test('delivery rejects malformed receipts, wrong jobs and unbounded or absent byte counts', () => {
  const id = randomUUID()
  const digest = 'ab'.repeat(32)
  const outputKey = thumbnailKey({ id, lease: randomUUID(), digest })
  assert.equal(thumbnailArtifact(null), null)
  for (const outputBytes of [null, -1, 0, 1.5, maxResultBytes + 1, NaN, Infinity]) {
    assert.equal(thumbnailArtifact({ id, outputKey, outputBytes }), null)
  }
  for (const key of [null, '', outputKey + '/tail', '../' + outputKey, outputKey.replace(id, randomUUID()),
    outputKey.replace(digest, 'a'), outputKey.replace('thumb/', 'archives/'), outputKey.replace('.webp', '.png')]) {
    assert.equal(thumbnailArtifact({ id, outputKey: key, outputBytes: 1 }), null)
  }
})
