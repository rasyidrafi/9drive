import { beforeAll, beforeEach, mock, test } from 'bun:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ConnectedAccount } from '@prisma/client'
import sharp from 'sharp'
import type { FileWithAccount } from '../../src/modules/ai/still-preview-source.js'
import { faceGrant, faceProfileId, faceQuality, faceVector } from './face-fixture.js'
import { HttpError } from '../../src/utils/http-error.js'
import { HTTP } from '../../src/utils/http-status.js'

Object.assign(process.env, { DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4) })
const { prisma } = require('../../src/config/prisma.js')
const { encryptText } = require('../../src/utils/crypto.js')
const { frameDigest } = require('../../src/modules/ai/input-rendition.js')
const { loadProfileCatalog } = require('../../src/modules/ai/profile-catalog.js')
const { resultSourceVersion } = require('../../src/modules/ai/result-source.js')
const thumbnail = require('../../src/modules/ai/people-thumbnail.js')
const artifact = require('../../src/modules/s3/direct-artifact.js')
const worker = require('../../src/modules/workers/dispatch.js')
let dispatches = 0
let signs = 0
let heads = 0
let onDispatch: (() => void | Promise<void>) | undefined
let onSign: (() => void) | undefined
let dispatchFail = false
let staleSign = false
let receiptOverride: Record<string, unknown> | undefined
let recoveryPinState: string | null = null
const reconstructedPins: (string | null | undefined)[] = []
const sourceRefs: any[] = []
const JOB = '11111111-2222-4333-8444-555555555555'
const cropDigest = 'e'.repeat(64)
const cropReceipt = { key: `.9drive-private/processing/${JOB}/thumbnail.webp/${cropDigest}`, bytes: 123, digest: cropDigest, mime: 'image/webp' }
mock.module('../../src/modules/ai/people-thumbnail.js', () => ({ ...thumbnail,
  loadOwnedActiveFileForCrop: async (key: any) => ({
    file: await thumbnail.loadOwnedActiveFile(key), recoveryPin: recoveryPinState,
  }),
  loadOwnedActiveFileForCropTx: async (tx: any, key: any) => ({
    file: await thumbnail.loadOwnedActiveFileTx(tx, key), recoveryPin: recoveryPinState,
  }),
  reconstructSourceFrame: async (_file: unknown, options: any) => {
    reconstructedPins.push(options.recoveryPin)
    await options.authorize()
    return { key: `.9drive-private/processing/${JOB}/frame-0.webp/${options.digest}`, bytes: 99, digest: options.digest, mime: 'image/webp' }
  },
}))
mock.module('../../src/modules/s3/direct-artifact.js', () => ({ ...artifact,
  verifyArtifactHead: async () => { heads++ },
  signArtifactGet: async () => { signs++; onSign?.(); if (staleSign) { staleSign = false; throw new HttpError(HTTP.CONFLICT, 'ARTIFACT_STALE', 'stale') } return 'https://s3.example.test/signed' },
}))
mock.module('../../src/modules/workers/dispatch.js', () => ({ ...worker, dispatch: async (options: any) => {
  dispatches++
  assert.equal(options.task, 'people.thumbnail')
  assert.equal(options.sourceRef.preview.digest, stateDigest)
  assert.equal(options.sourceRef.preview.digest, options.params.digest)
  assert.equal(options.sourceRef.preview.bytes, options.sourceRef.size)
  assert.ok(!('input' in options))
  sourceRefs.push(options.sourceRef)
  await options.check()
  await onDispatch?.()
  if (dispatchFail) throw new Error('worker unavailable')
  const directory = await mkdtemp(join(tmpdir(), 'people-receipt-'))
  try {
    await writeFile(join(directory, 'thumbnail.webp'), JSON.stringify(receiptOverride ?? cropReceipt))
    await options.readReceipts({ directory, jobId: JOB, result: { file: 'thumbnail.webp', bytes: 123 } })
  } finally { await rm(directory, { recursive: true, force: true }) }
} }))
const { createPeopleThumbnailCache } = require('../../src/modules/ai/people-thumbnail-cache.js')
const { loadThumbnailSourceTx, loadThumbnailSourcesTx } = require('../../src/modules/ai/people-thumbnail-access.js')
beforeAll(loadProfileCatalog)
beforeEach(() => { dispatches = 0; signs = 0; heads = 0; onDispatch = undefined; onSign = undefined; dispatchFail = false; staleSign = false; receiptOverride = undefined; recoveryPinState = null; reconstructedPins.length = 0; sourceRefs.length = 0 })

const encrypted = encryptText('fixture')
const OWNER_ID = '11111111-1111-4111-8111-111111111111'
const FILE_ID = '33333333-3333-4333-8333-333333333333'
const ACCOUNT_ID = '55555555-5555-4555-8555-555555555555'
const RESULT_ID = 'result-1'
const FACE_ID_A = 'a'.repeat(64)
const FACE_ID_B = 'b'.repeat(64)
const GREEN_BOX = [0.55, 0.1, 0.85, 0.4] as const
const BLUE_BOX = [0.1, 0.55, 0.4, 0.85] as const

type FixtureState = {
  file: FileWithAccount | null
  source: Buffer
  etag: string | undefined
  versionId?: string
  missing: boolean
  driveVersion: string
  ownerAdmin: boolean
  sessionActive: boolean
  peopleEnabled: boolean
  indexing: boolean
  ignored: boolean
  ignoredFaces?: Set<string>
  jobStatus: string
  resultAvailable: boolean
  resultId: string
  scopeEpoch: number
  disposition: 'available' | 'archived' | 'erasing'
  sourceVersion: string
  modelRevision: string
  jobUpdatedAt: Date
  peopleSourceVersion: Date
  faces?: { box: readonly number[]; frameIndex: number; observations?: { box: readonly number[]; frameIndex: number }[] }[]
  sampleIndex?: number
  frameDigests?: { digest: string; timestampMs: number }[]
  sourceSpace: string
  reads: number
  heads: number
  getSignals: AbortSignal[]
  userLookups: number
  onGet?: () => void
  onHead?: () => void
  onRead?: () => void
  onTxFileLookup?: () => void
  resultSelect?: any
  onUserLookup?: () => void | Promise<void>
}

function makeAccount(overrides: Partial<ConnectedAccount> = {}): ConnectedAccount {
  return {
    id: ACCOUNT_ID,
    userId: OWNER_ID,
    providerConfigId: 'config',
    provider: 's3',
    providerAccountId: 'provider-account',
    email: 'owner@example.test',
    displayName: null,
    avatarUrl: null,
    accessTokenEncrypted: encrypted,
    refreshTokenEncrypted: encrypted,
    tokenExpiresAt: new Date(Date.now() + 3_600_000),
    scopes: [],
    status: 'connected',
    lastError: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  }
}

function makeFile(source: Buffer, overrides: Partial<FileWithAccount> = {}): FileWithAccount {
  return {
    id: FILE_ID,
    userId: OWNER_ID,
    connectedAccountId: ACCOUNT_ID,
    folderId: null,
    provider: 's3',
    providerFileId: 'provider-file-1',
    name: 'fixture.png',
    storageMimeType: null, mimeType: 'image/png',
    sizeBytes: BigInt(source.length),
    checksum: null,
    status: 'active',
    starred: false,
    capturedAt: null,
    mediaWidth: null, mediaHeight: null,
    galleryAt: new Date(),
    animationDelaysMs: null,
    mediaIndexedAt: null,
    uploadedAt: null,
    aiAutomationProcessedAt: null,
    originalSha256: null, originalSizeBytes: null, contentSha256: null,
    pendingSha256: null, verifyAfter: null,
    localPlacement: false,
    providerMissing: false,
    compressedVersion: null,
    thumbnailPositionX: 0.5,
    thumbnailPositionY: 0.5,
    thumbnailOverrideVersion: null,
    thumbnailOverrideSource: null,
    createdAt: new Date(),
    updatedAt: new Date('2025-01-01T00:00:00.000Z'),
    deletedAt: null,
    connectedAccount: makeAccount(),
    ...overrides,
  }
}

async function quadrantPng(width = 800, height = 400): Promise<Buffer> {
  const halfW = width / 2
  const halfH = height / 2
  const tile = (background: string, w: number, h: number) =>
    sharp({ create: { width: w, height: h, channels: 3, background } }).png().toBuffer()
  const [tl, tr, bl, br] = await Promise.all([
    tile('red', halfW, halfH),
    tile('green', width - halfW, halfH),
    tile('blue', halfW, height - halfH),
    tile('yellow', width - halfW, height - halfH),
  ])
  return sharp({ create: { width, height, channels: 3, background: 'black' } })
    .composite([
      { input: tl, left: 0, top: 0 },
      { input: tr, left: halfW, top: 0 },
      { input: bl, left: 0, top: halfH },
      { input: br, left: halfW, top: halfH },
    ])
    .png()
    .toBuffer()
}

async function expectedDigest(source: Buffer): Promise<string> {
  const frame = await sharp(source)
    .autoOrient()
    .resize(1536, 1536, { fit: 'inside', withoutEnlargement: true })
    .webp({ quality: 75 })
    .toBuffer()
  return frameDigest(frame)
}

let stateDigest = ''

async function makeState(source: Buffer): Promise<FixtureState> {
  stateDigest = await expectedDigest(source)
  const updatedAt = new Date(1)
  const file = makeFile(source)
  return {
    file,
    source,
    etag: '"etag-v1"',
    missing: false,
    driveVersion: '100',
    ownerAdmin: true,
    sessionActive: true,
    peopleEnabled: true,
    indexing: true,
    ignored: false,
    jobStatus: 'completed',
    resultAvailable: true,
    resultId: RESULT_ID,
    scopeEpoch: 0,
    disposition: 'available',
    sourceVersion: resultSourceVersion(file),
    modelRevision: faceGrant.modelRevision,
    jobUpdatedAt: updatedAt,
    peopleSourceVersion: updatedAt,
    sourceSpace: faceProfileId,
    reads: 0,
    heads: 0,
    getSignals: [],
    userLookups: 0,
  }
}

function installStubs(state: FixtureState) {
  const crops = new Map<string, { image: Uint8Array; identity: string; proof: string }>()
  const cropKey = ({ userId, profileId, faceId }: { userId: string; profileId: string; faceId: string }) =>
    `${userId}:${profileId}:${faceId}`
  Reflect.set(prisma.aiCanonicalPreview, 'findFirst', async () => null)
  Reflect.set(prisma.aiCanonicalPreview, 'findMany', async () => [])
  const findCrop = async ({ where }: any) => crops.get(cropKey(where.userId_profileId_faceId)) ?? null
  const createCrops = async ({ data: [crop] }: any) => {
    if (!crops.has(cropKey(crop))) crops.set(cropKey(crop), crop)
  }
  const updateCrops = async ({ where, data }: any) => {
    const stored = crops.get(cropKey(where))
    if (!stored || (where.identity !== undefined && stored.identity !== where.identity)) return { count: 0 }
    crops.set(cropKey(where), { ...stored, ...data })
    return { count: 1 }
  }
  const deleteCrops = async ({ where }: any) => { crops.delete(cropKey(where.userId_profileId_faceId ?? where)) }
  Reflect.set(prisma.aiPeopleThumbnail, 'findUnique', findCrop)
  Reflect.set(prisma.aiPeopleThumbnail, 'createMany', createCrops)
  Reflect.set(prisma.aiPeopleThumbnail, 'updateMany', updateCrops)
  Reflect.set(prisma.aiPeopleThumbnail, 'deleteMany', deleteCrops)
  let fileLoads = 0
  const findFile = async ({ where }: any) => {
    fileLoads += 1
    const file = state.file
    if (
      !file ||
      where.id !== file.id ||
      where.userId !== OWNER_ID ||
      where.userId !== file.userId ||
      where.status !== 'active' ||
      file.status !== 'active' ||
      file.deletedAt !== null
    )
      return null
    return file
  }
  Reflect.set(prisma.file, 'findFirst', findFile)
  Reflect.set(prisma.s3StorageConfig, 'findFirstOrThrow', async () => ({
    accessKeyIdEncrypted: encrypted,
    secretAccessKeyEncrypted: encrypted,
    region: 'us-east-1',
    bucket: 'fixture',
  }))
  Reflect.set(prisma.providerConfig, 'findUniqueOrThrow', async () => ({
    id: 'config',
    clientIdEncrypted: encrypted,
    clientSecretEncrypted: encrypted,
    redirectUri: 'http://localhost/oauth/callback',
  }))
  Reflect.set(prisma.userSession, 'findUnique', async () =>
    state.sessionActive ? { revokedAt: null, expiresAt: new Date(Date.now() + 60_000) } : null,
  )
  Reflect.set(prisma.user, 'findUnique', async () =>
    state.ownerAdmin ? { role: 'admin', status: 'active' } : { role: 'member', status: 'active' },
  )
  const tx = {
    $queryRaw: async (sql: TemplateStringsArray) =>
      sql.join('').includes('FROM files') ? [{ id: FILE_ID }] : [{ id: OWNER_ID }],
    user: {
      findFirst: async () => {
        state.userLookups += 1
        await state.onUserLookup?.()
        return {
          aiVectorPolicy: { face: state.indexing },
          aiPeopleState: { enabled: state.peopleEnabled, revision: 1 },
        }
      },
    },
    file: { findFirst: async (args: any) => { state.onTxFileLookup?.(); return await findFile(args) } },
    aiPeopleThumbnail: {
      findUnique: (args: any) => prisma.aiPeopleThumbnail.findUnique(args),
      createMany: (args: any) => prisma.aiPeopleThumbnail.createMany(args),
      updateMany: (args: any) => prisma.aiPeopleThumbnail.updateMany(args),
      deleteMany: (args: any) => prisma.aiPeopleThumbnail.deleteMany(args),
    },
    aiPeopleFace: {
      findMany: async ({ where }: any) => {
        if (where.userId !== OWNER_ID) return []
        return where.id.in.flatMap((id: string) => {
          const slot = id === FACE_ID_A ? 0 : id === FACE_ID_B ? 1 : -1
          if (slot < 0) return []
          return [{
            id, userId: OWNER_ID, resultId: state.resultId, fileId: FILE_ID, slot, profileId: faceProfileId,
            ignored: state.ignoredFaces?.has(id) ?? state.ignored,
            sampleIndex: state.sampleIndex ?? -1,
            frames: state.frameDigests?.map((_, index) => index) ?? [0],
          }]
        })
      },
    },
    aiOwnerProfile: {
      findMany: async () => [{ profileId: faceProfileId, disposition: state.disposition, scopeEpoch: state.scopeEpoch }],
    },
    aiResult: {
      findMany: async ({ select }: any) => {
        state.resultSelect = select
        return state.resultAvailable && state.file
          ? [{
              result: {
                faces: (state.faces ?? [
                  { box: GREEN_BOX, frameIndex: 0 },
                  { box: BLUE_BOX, frameIndex: 0 },
                ]).map(({ box, frameIndex, observations }) => ({
                  box, frameIndex, score: 1, quality: faceQuality, vector: faceVector(1),
                  ...(observations && { observations: [{ box, frameIndex, score: 1 },
                    ...observations.map(observation => ({ ...observation, score: 0.9 }))] }),
                })),
              },
              id: state.resultId,
              userId: OWNER_ID,
              profileId: faceProfileId,
              sourceVersion: state.sourceVersion,
              completedAt: state.jobUpdatedAt,
              fileId: FILE_ID,
              modelId: faceGrant.modelId,
              modelRevision: state.modelRevision,
              peopleSource: {
                userId: OWNER_ID,
                version: state.peopleSourceVersion,
                resultId: state.resultId,
                fileId: FILE_ID,
                profileId: state.sourceSpace,
                available: true,
              },
              frameDigests: state.frameDigests ?? [{ digest: stateDigest, timestampMs: 0 }],
              videoFaceConsent: true,
              job: { file: state.file, status: state.jobStatus },
            }]
          : []
      },
    },
  }
  Reflect.set(prisma, '$transaction', async (run: any) => run(tx))
  return () => fileLoads
}


test('cold receipt is stored and warm cache revalidates access before signing', async () => {
  const state = await makeState(await quadrantPng())
  const loads = installStubs(state)
  const cache = createPeopleThumbnailCache()
  assert.equal(await cache.getForFace({ userId: OWNER_ID, faceId: FACE_ID_A }), 'https://s3.example.test/signed')
  assert.equal(dispatches, 1)
  const priorLoads = loads()
  assert.equal(await cache.getForFace({ userId: OWNER_ID, faceId: FACE_ID_A }), 'https://s3.example.test/signed')
  assert.equal(dispatches, 1)
  assert.ok(loads() > priorLoads)
  assert.equal(signs, 2)
  assert.equal(heads, 1)
  state.peopleEnabled = false
  await assert.rejects(cache.getForFace({ userId: OWNER_ID, faceId: FACE_ID_A }))
  assert.equal(signs, 2)
})

test('scope, owner, ignored disposition and source generation fail closed', async () => {
  const state = await makeState(await quadrantPng())
  installStubs(state)
  const cache = createPeopleThumbnailCache()
  await assert.rejects(cache.getForFace({ userId: 'foreign', faceId: FACE_ID_A }))
  state.ignored = true
  await assert.rejects(cache.getForFace({ userId: OWNER_ID, faceId: FACE_ID_A }))
  state.ignored = false
  state.disposition = 'erasing'
  await assert.rejects(cache.getForFace({ userId: OWNER_ID, faceId: FACE_ID_A }))
  state.disposition = 'available'
  state.sourceVersion = 'f'.repeat(64)
  await assert.rejects(cache.getForFace({ userId: OWNER_ID, faceId: FACE_ID_A }))
  assert.equal(dispatches, 0)
  assert.equal(signs, 0)
})

test('revocation during worker or after signing never publishes a URL', async () => {
  const state = await makeState(await quadrantPng())
  installStubs(state)
  const cache = createPeopleThumbnailCache()
  onDispatch = () => { state.peopleEnabled = false }
  await assert.rejects(cache.getForFace({ userId: OWNER_ID, faceId: FACE_ID_A }))
  assert.equal(signs, 0)
  state.peopleEnabled = true
  onDispatch = undefined
  onSign = () => { state.peopleEnabled = false }
  await assert.rejects(cache.getForFace({ userId: OWNER_ID, faceId: FACE_ID_A }))
  assert.equal(signs, 1)
})

test('concurrent source changes prevent committing a stale receipt', async () => {
  const state = await makeState(await quadrantPng())
  installStubs(state)
  const cache = createPeopleThumbnailCache()
  onDispatch = () => { state.file = { ...state.file!, providerFileId: 'replaced-object' } }
  await assert.rejects(cache.getForFace({ userId: OWNER_ID, faceId: FACE_ID_A }))
  assert.equal(signs, 0)
})

test('worker unavailability and invalid receipt defer without signing or caching', async () => {
  const state = await makeState(await quadrantPng())
  installStubs(state)
  const cache = createPeopleThumbnailCache()
  dispatchFail = true
  await assert.rejects(cache.getForFace({ userId: OWNER_ID, faceId: FACE_ID_A }))
  dispatchFail = false
  receiptOverride = { ...cropReceipt, digest: 'f'.repeat(64) }
  await assert.rejects(cache.getForFace({ userId: OWNER_ID, faceId: FACE_ID_A }))
  assert.equal(signs, 0)
  receiptOverride = undefined
  assert.equal(await cache.getForFace({ userId: OWNER_ID, faceId: FACE_ID_A }), 'https://s3.example.test/signed')
  assert.equal(dispatches, 3)
})

test('direct miss generates and stale verified receipt repairs before delivery', async () => {
  const state = await makeState(await quadrantPng())
  installStubs(state)
  const cache = createPeopleThumbnailCache()
  assert.equal(await cache.getForFace({ userId: OWNER_ID, faceId: FACE_ID_A }), 'https://s3.example.test/signed')
  assert.equal(dispatches, 1)
  assert.equal(heads, 1)
  staleSign = true
  assert.equal(await cache.getForFace({ userId: OWNER_ID, faceId: FACE_ID_A }), 'https://s3.example.test/signed')
  assert.equal(dispatches, 2)
  assert.equal(heads, 2)
  assert.equal(signs, 3)
  assert.equal(await cache.getForFace({ userId: OWNER_ID, faceId: FACE_ID_A, background: true }), null)
  assert.equal(heads, 3)
  assert.equal(dispatches, 2)
  assert.equal(signs, 3)
})

test('changed scope under the write lock rejects a stale crop and cannot be signed', async () => {
  const state = await makeState(await quadrantPng())
  installStubs(state)
  state.onTxFileLookup = () => { state.scopeEpoch += 1 }
  const cache = createPeopleThumbnailCache()
  await assert.rejects(cache.getForFace({ userId: OWNER_ID, faceId: FACE_ID_A }))
  assert.equal(signs, 0)
})

test('cached receipt key and digest must match before any signing', async () => {
  const state = await makeState(await quadrantPng())
  installStubs(state)
  const cache = createPeopleThumbnailCache()
  await cache.getForFace({ userId: OWNER_ID, faceId: FACE_ID_A })
  const original = prisma.aiPeopleThumbnail.findUnique
  Reflect.set(prisma.aiPeopleThumbnail, 'findUnique', async (args: any) => {
    const row = await original(args)
    return { ...row, digest: 'f'.repeat(64) }
  })
  await assert.rejects(cache.getForFace({ userId: OWNER_ID, faceId: FACE_ID_A }))
  assert.equal(signs, 1)
})


test('revoked indexing grant, model revision and malformed frame digest block dispatch', async () => {
  const state = await makeState(await quadrantPng())
  installStubs(state)
  const cache = createPeopleThumbnailCache()
  state.indexing = false
  await assert.rejects(cache.getForFace({ userId: OWNER_ID, faceId: FACE_ID_A }))
  state.indexing = true
  state.modelRevision = 'revoked-model-revision'
  await assert.rejects(cache.getForFace({ userId: OWNER_ID, faceId: FACE_ID_A }))
  state.modelRevision = faceGrant.modelRevision
  state.frameDigests = [{ digest: 'invalid', timestampMs: 0 }]
  await assert.rejects(cache.getForFace({ userId: OWNER_ID, faceId: FACE_ID_A }))
  assert.equal(dispatches, 0)
  assert.equal(signs, 0)
})


test('concurrent requests coalesce the same receipt while each request rechecks access', async () => {
  const state = await makeState(await quadrantPng())
  const loads = installStubs(state)
  const cache = createPeopleThumbnailCache()
  let release!: () => void
  let started!: () => void
  const blocked = new Promise<void>(resolve => { release = resolve })
  const entered = new Promise<void>(resolve => { started = resolve })
  onDispatch = async () => { started(); await blocked }
  const first = cache.getForFace({ userId: OWNER_ID, faceId: FACE_ID_A })
  await entered
  const second = cache.getForFace({ userId: OWNER_ID, faceId: FACE_ID_A })
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(dispatches, 1)
  release()
  assert.deepEqual(await Promise.all([first, second]), ['https://s3.example.test/signed', 'https://s3.example.test/signed'])
  assert.equal(dispatches, 1)
  assert.equal(signs, 2)
  assert.ok(loads() >= 4)
})


test('recovery pin binds crop identity, render source and stored receipt', async () => {
  const state = await makeState(await quadrantPng())
  installStubs(state)
  const cache = createPeopleThumbnailCache()
  assert.equal(await cache.getForFace({ userId: OWNER_ID, faceId: FACE_ID_A }), 'https://s3.example.test/signed')
  assert.equal(dispatches, 1)
  const unpinned = await prisma.aiPeopleThumbnail.findUnique({ where: { userId_profileId_faceId: { userId: OWNER_ID, profileId: faceProfileId, faceId: FACE_ID_A } } })
  assert.ok(unpinned?.identity)
  assert.equal(reconstructedPins[0], null)
  assert.ok(!('recoveryPin' in sourceRefs[0]))

  assert.equal(await cache.getForFace({ userId: OWNER_ID, faceId: FACE_ID_A }), 'https://s3.example.test/signed')
  assert.equal(dispatches, 1)
  const again = await prisma.aiPeopleThumbnail.findUnique({ where: { userId_profileId_faceId: { userId: OWNER_ID, profileId: faceProfileId, faceId: FACE_ID_A } } })
  assert.equal(again?.identity, unpinned.identity)

  recoveryPinState = 'recovery:artifact-key:digest'
  assert.equal(await cache.getForFace({ userId: OWNER_ID, faceId: FACE_ID_A }), 'https://s3.example.test/signed')
  assert.equal(dispatches, 2)
  assert.equal(reconstructedPins.at(-1), recoveryPinState)
  assert.equal(sourceRefs.at(-1).recoveryPin, recoveryPinState)
  const pinned = await prisma.aiPeopleThumbnail.findUnique({ where: { userId_profileId_faceId: { userId: OWNER_ID, profileId: faceProfileId, faceId: FACE_ID_A } } })
  assert.notEqual(pinned?.identity, unpinned.identity)
})

test('recovery pin change during render or write lock rejects the stale crop', async () => {
  const state = await makeState(await quadrantPng())
  installStubs(state)
  recoveryPinState = 'recovery:artifact-key:digest'
  const cache = createPeopleThumbnailCache()
  onDispatch = () => { recoveryPinState = 'recovery:other-key:digest' }
  await assert.rejects(cache.getForFace({ userId: OWNER_ID, faceId: FACE_ID_A }))
  assert.equal(signs, 0)
  recoveryPinState = 'recovery:artifact-key:digest'
  onDispatch = undefined
  state.onTxFileLookup = () => { recoveryPinState = 'recovery:other-key:digest' }
  await assert.rejects(cache.getForFace({ userId: OWNER_ID, faceId: FACE_ID_A }))
  assert.equal(signs, 0)
})

test('single and batch share scope, disposition, frame and current source authorization', async () => {
  const state = await makeState(await quadrantPng())
  installStubs(state)
  await prisma.$transaction(async (tx: any) => {
    const request = { userId: OWNER_ID, id: FACE_ID_A }
    const single = await loadThumbnailSourceTx(tx, request)
    const [same, wrongOwner, badFrame, unavailableFrame] = await loadThumbnailSourcesTx(tx, [request,
      { ...request, userId: 'foreign' }, { ...request, frameIndex: -1 }, { ...request, frameIndex: 1 }])
    assert.deepEqual(same, single)
    assert.equal(wrongOwner, undefined)
    assert.equal(badFrame, undefined)
    assert.equal(unavailableFrame, undefined)
    await assert.rejects(loadThumbnailSourceTx(tx, { ...request, frameIndex: -1 }))
    assert.equal(state.resultSelect.job.select.file.select.status, true)
    assert.equal(state.resultSelect.job.select.file.select.deletedAt, true)
    assert.equal(state.resultSelect.job.select.file.select.name, undefined)
    state.ignored = true
    assert.equal((await loadThumbnailSourcesTx(tx, [{ ...request, allowIgnored: true }]))[0], undefined)
    assert.equal((await loadThumbnailSourceTx(tx, { ...request, allowIgnored: true })).ignored, true)
    assert.equal((await loadThumbnailSourcesTx(tx, [{ ...request, ignored: true }]))[0]?.ignored, true)
    state.ignored = false
    state.peopleSourceVersion = new Date(state.jobUpdatedAt.getTime() + 1)
    assert.equal((await loadThumbnailSourcesTx(tx, [request]))[0], undefined)
    await assert.rejects(loadThumbnailSourceTx(tx, request))
  })
})
