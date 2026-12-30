import { beforeAll, beforeEach, mock, test } from 'bun:test'
import assert from 'node:assert/strict'
import { faceProfileId } from './face-fixture.js'

Object.assign(process.env, { DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4) })
const { prisma } = require('../../src/config/prisma.js')
const { loadProfileCatalog } = require('../../src/modules/ai/profile-catalog.js')
const canonical = require('../../src/modules/ai/canonical-preview.js')
const visual = require('../../src/modules/ai/still-preview.js')
const restrictions = require('../../src/modules/recovery/restrictions.js')
const recovered = require('../../src/modules/media/recovered-input.js')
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
let canonicalLookups = 0
let visualPins: (string | null | undefined)[] = []
let cropPin: string | null = null
let cropError: Error | null = null
let cropDb: unknown
let pinnedCalls: { file: unknown; pin: string }[] = []
let pinnedError: Error | null = null
const pinnedArtifact = { key: '.9drive-private/recovery-v1/fixture', bytes: 456, mime: 'image/jpeg', digest: 'f'.repeat(64) }
mock.module('../../src/modules/recovery/restrictions.js', () => ({ ...restrictions,
  assertOriginalPreviewAllowed: async () => { if (restricted) throw new Error('restricted') },
  requiresRecoveryPresentation: async () => restricted,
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
  visualPins.push(options.recoveryPin)
  assert.equal(options.file.id, id)
  assert.equal(options.task, 'face.analysis')
  if (!await options.authorize()) throw new Error('revoked')
  return frames
} }))
mock.module('../../src/modules/media/recovered-input.js', () => ({ ...recovered,
  cropRecoveryPin: async (_file: unknown, db: unknown) => {
    cropDb = db
    if (cropError) throw cropError
    return cropPin
  },
  pinnedRecoveryPresentation: async (file: unknown, pin: string) => {
    pinnedCalls.push({ file, pin })
    if (pinnedError) throw pinnedError
    return pinnedArtifact
  },
}))
const { loadOwnedActiveFile, loadOwnedActiveFileForCrop, loadOwnedActiveFileForCropTx, reconstructSourceFrame, parseBox } = require('../../src/modules/ai/people-thumbnail.js')
let row: any
beforeAll(loadProfileCatalog)
beforeEach(() => {
  stored = null; frames = []; renders = 0; restricted = false
  canonicalLookups = 0; visualPins = []
  cropPin = null; cropError = null; cropDb = undefined
  pinnedCalls = []; pinnedError = null
  row = { id, userId: owner, status: 'active', deletedAt: null, provider: 's3', mimeType: 'image/jpeg',
    connectedAccountId: 'account', connectedAccount: { id: 'account', userId: owner, status: 'connected' } }
  Reflect.set(prisma.file, 'findFirst', async () => row)
})
const reconstruct = (authorize = async () => true, recoveryPin?: string | null) => reconstructSourceFrame(row, {
  digest, signal: new AbortController().signal, profileId: faceProfileId, authorize,
  ...(recoveryPin === undefined ? {} : { recoveryPin }),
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

test('crop loaders resolve recovery pins and reject restricted sources without a publication', async () => {
  const pin = `recovery:${'d'.repeat(64)}:${'e'.repeat(64)}`
  cropPin = pin
  assert.deepEqual(await loadOwnedActiveFileForCrop({ userId: owner, fileId: id }), { file: row, recoveryPin: pin })
  assert.equal(cropDb, prisma)
  const tx = { file: { findFirst: async () => row } }
  assert.deepEqual(await loadOwnedActiveFileForCropTx(tx as any, { userId: owner, fileId: id }), { file: row, recoveryPin: pin })
  assert.equal(cropDb, tx)
  cropPin = null
  assert.deepEqual(await loadOwnedActiveFileForCrop({ userId: owner, fileId: id }), { file: row, recoveryPin: null })
  cropError = Object.assign(new Error('unavailable'), { status: 404, code: 'PREVIEW_UNAVAILABLE' })
  await assert.rejects(loadOwnedActiveFileForCrop({ userId: owner, fileId: id }),
    (error: any) => error.status === 404 && error.code === 'PREVIEW_UNAVAILABLE')
  await assert.rejects(loadOwnedActiveFileForCropTx(tx as any, { userId: owner, fileId: id }),
    (error: any) => error.status === 404 && error.code === 'PREVIEW_UNAVAILABLE')
})

test('reconstruction with a recovery pin validates the pin, skips canonical lookup and passes the pin to rendering', async () => {
  const pin = `recovery:${'d'.repeat(64)}:${'e'.repeat(64)}`
  restricted = true
  stored = receipt(digest)
  frames = [receipt(digest)]
  assert.deepEqual(await reconstruct(async () => true, pin), receipt(digest))
  assert.equal(canonicalLookups, 0)
  assert.equal(renders, 1)
  assert.equal(pinnedCalls.length, 1)
  assert.equal(pinnedCalls[0]?.file, row)
  assert.equal(pinnedCalls[0]?.pin, pin)
  assert.equal(visualPins.at(-1), pin)
  pinnedError = Object.assign(new Error('unavailable'), { status: 404, code: 'PREVIEW_UNAVAILABLE' })
  await assert.rejects(reconstruct(async () => true, pin),
    (error: any) => error.status === 404 && error.code === 'PREVIEW_UNAVAILABLE')
  assert.equal(renders, 1)
})

test('restricted sources without a recovery pin still fail closed before canonical lookup or rendering', async () => {
  restricted = true
  stored = receipt(digest)
  await assert.rejects(reconstruct(), /restricted/)
  assert.equal(canonicalLookups, 0)
  assert.equal(renders, 0)
  assert.equal(pinnedCalls.length, 0)
})


test('reconstruction defers if authorization is revoked before remote rendering', async () => {
  let checks = 0
  frames = [receipt(digest)]
  await assert.rejects(reconstruct(async () => ++checks === 1), /revoked/)
  assert.equal(renders, 1)
  assert.equal(checks, 2)
})
