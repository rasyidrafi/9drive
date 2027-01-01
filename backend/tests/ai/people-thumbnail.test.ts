import { beforeAll, beforeEach, mock, test } from 'bun:test'
import assert from 'node:assert/strict'
import { faceProfileId } from './face-fixture.js'

Object.assign(process.env, { DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4) })
const { prisma } = require('../../src/config/prisma.js')
const { loadProfileCatalog } = require('../../src/modules/ai/profile-catalog.js')
const canonical = require('../../src/modules/ai/canonical-preview.js')
const visual = require('../../src/modules/ai/still-preview.js')
const restrictions = require('../../src/modules/verification/restrictions.js')
const owner = 'owner'
const id = 'file'
const digest = 'a'.repeat(64)
const otherDigest = 'b'.repeat(64)
const job = '11111111-2222-4333-8444-555555555555'
const receipt = (value: string) => ({ key: `.9drive-private/processing/${job}/frame-0.webp/${value}`, bytes: 123, digest: value, mime: 'image/webp' })
let stored: ReturnType<typeof receipt> | null = null
let frames: ReturnType<typeof receipt>[] = []
let renders = 0
let restricted = false
let renderOptions: any
let canonicalLookups = 0
mock.module('../../src/modules/verification/restrictions.js', () => ({ ...restrictions,
  assertOriginalPreviewAllowed: async () => { if (restricted) throw new Error('restricted') },
  isPreviewPending: async () => restricted,
}))
mock.module('../../src/modules/ai/canonical-preview.js', () => ({ ...canonical,
  getPublishedCanonicalPreview: async (_db: unknown, scope: any) => {
    canonicalLookups++
    assert.equal(scope.userId, owner); assert.equal(scope.fileId, id); assert.equal(scope.digest, digest)
    return stored
  },
}))
mock.module('../../src/modules/ai/still-preview.js', () => ({ ...visual, createVisualFrames: async (options: any) => {
  renders++
  renderOptions = options
  assert.equal(options.file.id, id)
  assert.equal(options.task, 'face.analysis')
  if (!await options.authorize()) throw new Error('revoked')
  return frames
} }))
const { loadOwnedActiveFile, reconstructSourceFrame, parseBox } = require('../../src/modules/ai/people-thumbnail.js')
let row: any
beforeAll(loadProfileCatalog)
beforeEach(() => {
  stored = null; frames = []; renders = 0; restricted = false; renderOptions = undefined
  canonicalLookups = 0
  row = { id, userId: owner, status: 'active', deletedAt: null, provider: 's3', mimeType: 'image/jpeg',
    connectedAccountId: 'account', connectedAccount: { id: 'account', userId: owner, status: 'connected' } }
  Reflect.set(prisma.file, 'findFirst', async () => row)
})
const reconstruct = (authorize = async () => true) => reconstructSourceFrame(row, {
  digest, signal: new AbortController().signal, profileId: faceProfileId, authorize,
})

test('loadOwnedActiveFile enforces exact owner, file and connected account', async () => {
  assert.equal(await loadOwnedActiveFile({ userId: owner, fileId: id }), row)
  for (const invalid of [null, { ...row, userId: 'other' }, { ...row, id: 'other' },
    { ...row, status: 'deleted' }, { ...row, deletedAt: new Date() },
    { ...row, connectedAccount: { ...row.connectedAccount, userId: 'other' } },
    { ...row, connectedAccount: { ...row.connectedAccount, status: 'disconnected' } }]) {
    row = invalid
    await assert.rejects(loadOwnedActiveFile({ userId: owner, fileId: id }), (error: any) => error.status === 404)
  }
})

test('reconstruction reuses an authorized canonical receipt without worker dispatch', async () => {
  stored = receipt(digest)
  assert.deepEqual(await reconstruct(), stored)
  assert.equal(renders, 0)
  await assert.rejects(reconstruct(async () => false), (error: any) => error.status === 404)
  assert.equal(renders, 0)
})

test('reconstruction selects only the matching frame digest', async () => {
  frames = [receipt(otherDigest), receipt(digest)]
  assert.deepEqual(await reconstruct(), receipt(digest))
  frames = [receipt(otherDigest)]
  await assert.rejects(reconstruct(), (error: any) => error.status === 404)
})

test('revoked authorization, unsupported media and restricted sources do not render', async () => {
  await assert.rejects(reconstruct(async () => false))
  row.mimeType = 'application/pdf'
  await assert.rejects(reconstruct())
  row.mimeType = 'image/jpeg'; restricted = true
  await assert.rejects(reconstruct(), /restricted/)
  assert.equal(renders, 0)
})

test('invalid regions are rejected', () => {
  for (const box of [[0, 0, 0, 1], [-1, 0, 1, 1], [0, 0, 2, 1], [0, 0, NaN, 1]]) {
    assert.throws(() => parseBox(box), (error: any) => error.status === 400)
  }
})

test('restricted sources still fail closed before canonical lookup or rendering', async () => {
  restricted = true
  stored = receipt(digest)
  await assert.rejects(reconstruct(), /restricted/)
  assert.equal(canonicalLookups, 0)
  assert.equal(renders, 0)
})


test('reconstruction defers if authorization is revoked before remote rendering', async () => {
  let checks = 0
  frames = [receipt(digest)]
  await assert.rejects(reconstruct(async () => ++checks === 1), /revoked/)
  assert.equal(renders, 1)
  assert.equal(checks, 2)
})

test('historical reconstruction keeps face-v2 and exact digest even when event rollout is enabled', async () => {
  const original = process.env.AI_FACE_EVENTS_NOT_BEFORE
  process.env.AI_FACE_EVENTS_NOT_BEFORE = '2027-01-01T00:00:00Z'
  try {
    stored = receipt(digest)
    assert.deepEqual(await reconstruct(), stored)
    assert.equal(renders, 0)

    stored = null
    frames = [receipt(otherDigest), receipt(digest)]
    assert.deepEqual(await reconstruct(), receipt(digest))
    assert.equal(renders, 1)
    assert.equal(renderOptions.faceSampling, undefined)
    assert.equal(renderOptions.adaptiveFace, true)
    assert.equal(renderOptions.singleFrame, false)

    frames = [receipt(otherDigest)]
    await assert.rejects(reconstruct(), (error: any) => error.status === 404)
    assert.equal(renders, 2)
  } finally {
    if (original === undefined) delete process.env.AI_FACE_EVENTS_NOT_BEFORE
    else process.env.AI_FACE_EVENTS_NOT_BEFORE = original
  }
})
