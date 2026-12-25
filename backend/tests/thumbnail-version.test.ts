import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { fileDto } from '../src/modules/files/file-dto.js'
import { profileVersion } from '../src/modules/media/profile.js'
import { sourceVersion, thumbnailVersion } from '../src/modules/media/version.js'

const file = {
  id: 'photo', userId: 'owner', provider: 'google_drive', connectedAccountId: 'account',
  providerFileId: 'private-provider-key', checksum: 'first-checksum', sizeBytes: 12n, mimeType: 'image/jpeg',
  name: 'before.jpg', folderId: 'folder', starred: false, capturedAt: null,
  createdAt: new Date('2024-01-01'), updatedAt: new Date('2024-01-01'),
}

test('thumbnail identity matches the durable source and profile without exposing either', () => {
  const version = thumbnailVersion(file)
  const digest = (profile: number) => createHash('sha256').update(JSON.stringify(['thumbnail', sourceVersion(file), profile])).digest('hex')
  assert.match(version, /^[0-9a-f]{64}$/)
  assert.equal(version, digest(profileVersion))
  assert.notEqual(version, digest(profileVersion + 1))
  assert.ok(!version.includes(file.checksum))
  assert.ok(!version.includes(file.providerFileId))
  assert.equal(fileDto(file).thumbnailVersion, version)
  assert.equal(fileDto(file).sizeBytes, '12')
})

test('metadata changes preserve the version but owner, source and same-size replacement change it', () => {
  const baseline = thumbnailVersion(file)
  assert.equal(thumbnailVersion({ ...file, name: 'after.jpg', folderId: 'another', starred: true,
    capturedAt: new Date(), createdAt: new Date(), updatedAt: new Date() }), baseline)
  assert.equal(thumbnailVersion({ ...file, mimeType: 'IMAGE/JPEG' }), baseline)
  for (const change of [
    { userId: 'other-owner' }, { id: 'other-file' }, { provider: 's3' },
    { connectedAccountId: 'other-account' }, { providerFileId: 'new-key' },
    { checksum: 'replacement-same-size' }, { checksum: null }, { sizeBytes: 13n }, { mimeType: 'video/mp4' },
  ]) assert.notEqual(thumbnailVersion({ ...file, ...change }), baseline, JSON.stringify(change, (_, value) => typeof value === 'bigint' ? value.toString() : value))
})
