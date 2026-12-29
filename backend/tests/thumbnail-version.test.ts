import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { fileDto } from '../src/modules/files/file-dto.js'
import { profileVersion } from '../src/modules/media/profile.js'
import { activeThumbnailOverride, sourceVersion, thumbnailVersion } from '../src/modules/media/version.js'

const file = {
  id: 'photo', userId: 'owner', provider: 'google_drive', connectedAccountId: 'account',
  providerFileId: 'private-provider-key', checksum: 'first-checksum', sizeBytes: 12n, mimeType: 'image/jpeg',
  name: 'before.jpg', folderId: 'folder', starred: false, capturedAt: null,
  createdAt: new Date('2024-01-01'), updatedAt: new Date('2024-01-01'),
}

test('thumbnail identity matches the durable source and profile without exposing either', () => {
  assert.equal(sourceVersion(file), createHash('sha256').update(
    '["owner","photo","google_drive","account","private-provider-key","first-checksum","12","image/jpeg"]',
  ).digest('hex'))
  const version = thumbnailVersion(file)
  const digest = (profile: number) => createHash('sha256').update(JSON.stringify(['thumbnail', sourceVersion(file), profile])).digest('hex')
  assert.match(version, /^[0-9a-f]{64}$/)
  assert.equal(version, digest(profileVersion))
  assert.notEqual(version, digest(profileVersion + 1))
  assert.ok(!version.includes(file.checksum))
  assert.ok(!version.includes(file.providerFileId))
  assert.equal(fileDto(file).thumbnailVersion, version)
  assert.equal(fileDto(file).sizeBytes, '12')
  const privateFile = { ...file, originalSizeBytes: 19n, originalSha256: 'original', contentSha256: 'content',
    pendingSha256: 'content', verifyAfter: new Date() }
  assert.deepEqual(fileDto(privateFile), fileDto(file))
  assert.deepEqual(fileDto({ ...privateFile, provider: 's3', status: 'integrity_failed', pendingSha256: 'expected' }),
    { ...fileDto({ ...file, provider: 's3', status: 'integrity_failed' }), integrityError: 'UPLOAD_DIGEST_MISMATCH' })
})

test('metadata changes preserve the version but owner, source and same-size replacement change it', () => {
  const baseline = thumbnailVersion(file)
  const changedMetadata = { ...file, name: 'after.jpg', folderId: 'another', starred: true,
    capturedAt: new Date(), createdAt: new Date(), updatedAt: new Date() }
  assert.equal(thumbnailVersion(changedMetadata), baseline)
  assert.equal(thumbnailVersion({ ...file, mimeType: 'IMAGE/JPEG' }), baseline)
  for (const change of [
    { userId: 'other-owner' }, { id: 'other-file' }, { provider: 's3' },
    { connectedAccountId: 'other-account' }, { providerFileId: 'new-key' },
    { checksum: 'replacement-same-size' }, { checksum: null }, { sizeBytes: 13n }, { mimeType: 'video/mp4' },
  ]) assert.notEqual(thumbnailVersion({ ...file, ...change }), baseline, JSON.stringify(change, (_, value) => typeof value === 'bigint' ? value.toString() : value))
})

test('manual identity is source-bound, changes only on replacement or restoration, and stays private', () => {
  const automatic = thumbnailVersion(file)
  const manual = { ...file, thumbnailPositionX: 0.2, thumbnailPositionY: 0.7,
    thumbnailOverrideSource: sourceVersion(file), thumbnailOverrideVersion: 'a'.repeat(64) }
  const version = thumbnailVersion(manual)
  assert.equal(activeThumbnailOverride(manual), 'a'.repeat(64))
  assert.notEqual(version, automatic)
  assert.equal(sourceVersion(manual), sourceVersion(file))
  const repositioned = { ...manual, thumbnailPositionX: 0.9, thumbnailPositionY: 0.1 }
  assert.equal(thumbnailVersion(repositioned), version)
  assert.notEqual(thumbnailVersion({ ...manual, thumbnailOverrideVersion: 'b'.repeat(64) }), version)
  assert.equal(thumbnailVersion({ ...manual, thumbnailOverrideVersion: null }), automatic)
  assert.equal(thumbnailVersion({ ...manual, thumbnailOverrideVersion: '' }), automatic)
  assert.equal(thumbnailVersion({ ...manual, thumbnailOverrideSource: 'wrong' }), automatic)
  const replaced = { ...manual, checksum: 'replacement' }
  assert.equal(activeThumbnailOverride(replaced), undefined)
  assert.equal(thumbnailVersion(replaced), thumbnailVersion({ ...replaced, thumbnailOverrideVersion: null }))
  const dto = fileDto(manual)
  assert.equal(dto.thumbnailVersion, version)
  assert.equal(dto.thumbnailPositionX, 0.2)
  assert.equal(dto.thumbnailPositionY, 0.7)
  assert.ok(!('thumbnailOverrideSource' in dto))
  assert.ok(!('thumbnailOverrideVersion' in dto))
  assert.equal(fileDto(file).thumbnailPositionX, 0.5)
  assert.equal(fileDto(file).thumbnailPositionY, 0.5)
})
