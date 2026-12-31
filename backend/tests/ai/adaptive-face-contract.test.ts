import { beforeAll, test } from 'bun:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { defaultPolicy } from '../../src/modules/ai/automation-policy.js'
import { findProfile, loadProfileCatalog, profileDigest, profiles } from '../../src/modules/ai/profile-catalog.js'
import { isAdaptiveFaceProfile, profileDescriptor } from '../../src/modules/ai/profile-spec.js'

beforeAll(loadProfileCatalog)

const adaptiveTuple = {
  task: 'face.analysis',
  modelId: 'nine-drive/yunet-edgeface-s-gamma',
  modelRevision: 'yunet23mar-edgeface-s-gamma-v2',
}

test('adaptive face approval is exact and rejects the retired revision', () => {
  const adaptive = findProfile(adaptiveTuple)
  const legacy = findProfile({ ...adaptiveTuple, modelRevision: 'yunet23mar-edgeface-s-gamma-v1' })
  assert.ok(adaptive)
  assert.equal(legacy, undefined)
  assert.equal(adaptive.sampling, 'face-adaptive-v2')
  assert.equal(adaptive.maxFrames, 16)
  assert.equal(adaptive.maxFaces, 16)
  assert.equal(adaptive.releaseLock, 'edgeface-release-v2')
  assert.equal(profileDigest(adaptive), '320490d71b467073f26e27a4cbff4080d1f74f708a1d692b938c1b400392b3f1')

  assert.equal(isAdaptiveFaceProfile(adaptiveTuple), true)
  for (const tuple of [
    { ...adaptiveTuple, modelId: 'nine-drive/other' },
    { ...adaptiveTuple, modelRevision: 'yunet23mar-edgeface-s-gamma-v3' },
    { ...adaptiveTuple, modelRevision: adaptiveTuple.modelRevision.toUpperCase() },
  ]) assert.equal(isAdaptiveFaceProfile(tuple), false)

  const badDescriptors = [
    { ...adaptive, artifacts: adaptive.artifacts.map(item => ({ ...item, sha256: '0'.repeat(64) })) },
    { ...adaptive, artifacts: [...adaptive.artifacts].reverse() },
    { ...adaptive, sampling: 'face-diversity-v1', maxFrames: 4, releaseLock: 'edgeface-release-v1' },
    { ...adaptive, modelRevision: 'yunet23mar-edgeface-s-gamma-v3' },
    { ...adaptive, releaseLock: 'edgeface-release-v1' },
    { ...adaptive, maxFrames: 11 },
    { ...adaptive, adapter: 'external' },
    { ...adaptive, dimension: 256 },
    { ...adaptive, video: false },
    { ...adaptive, sampling: 'face-diversity-v1' },
    { ...adaptive, sampling: 'face-diversity-v1', maxFrames: 4 },
  ]
  const { id: _id, ...approved } = adaptive
  assert.ok(profileDescriptor.safeParse(approved).success)
  for (const { id: _ignored, ...descriptor } of badDescriptors) assert.equal(profileDescriptor.safeParse(descriptor).success, false)
})

test('the new digest fixture contains only the current EdgeFace revision', () => {
  const fixtures = JSON.parse(readFileSync(resolve(__dirname, '../../../contracts/ai/profile-digests.fixture.json'), 'utf8')) as Array<{
    task: string; modelId: string; modelRevision: string; profileDigest: string
  }>
  assert.deepEqual(fixtures.filter(row => row.modelId === adaptiveTuple.modelId).map(row => [row.modelRevision, row.profileDigest]), [
    ['yunet23mar-edgeface-s-gamma-v2', '320490d71b467073f26e27a4cbff4080d1f74f708a1d692b938c1b400392b3f1'],
  ])
})

test('operator catalog entries cannot replace the approved adaptive descriptor', () => {
  const original = process.env.AI_PROFILES
  const adaptive = findProfile(adaptiveTuple)
  assert.ok(adaptive)
  const { id: _id, ...descriptor } = adaptive
  try {
    process.env.AI_PROFILES = JSON.stringify([{ ...descriptor, label: 'Unapproved replacement' }])
    assert.throws(profiles, /Duplicate AI profile/)
  } finally {
    if (original === undefined) delete process.env.AI_PROFILES
    else process.env.AI_PROFILES = original
    profiles()
  }
})

test('the approved adaptive profile is not selected by the default automation policy', () => {
  const policy = defaultPolicy()
  assert.equal(policy.consent, false)
  assert.equal(policy.faceConsent, false)
  const face = policy.tasks.find(row => row.task === 'face.analysis')
  assert.ok(face && 'profileId' in face)
  assert.equal(face.enabled, false)
  assert.equal(face.profileId, null)
})
