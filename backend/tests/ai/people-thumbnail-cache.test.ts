import { afterEach, beforeAll, beforeEach, mock, onTestFinished, spyOn, test } from 'bun:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import type { Socket } from 'node:net'
import { GetObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3'
import type { ConnectedAccount } from '@prisma/client'
import { S3Client } from '@aws-sdk/client-s3'
import express from 'express'
import sharp from 'sharp'
import type { FileWithAccount } from '../../src/modules/ai/still-preview-source.js'
import type { SelectedFrame } from '../../src/modules/ai/frame-selection.js'
import { installPeopleEngineDispatch } from './people-engine-dispatch-fixture.js'
import { faceGrant, faceProfileId, faceQuality, faceVector } from './face-fixture.js'
import type { createPeopleThumbnailCache as CreateThumbnailCache } from '../../src/modules/ai/people-thumbnail-cache.js'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test',
  FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4),
  TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})

let cropRenders = 0
beforeEach(async () => { cropRenders = 0; await installPeopleEngineDispatch(task => { if (task === 'people.thumbnail') cropRenders += 1 }) })
const { prisma } = require('../../src/config/prisma.js')
Reflect.set(prisma.workerPolicy, 'findUnique', async () => null)
const { prepareThumbnails } = require('../../src/modules/ai/people-thumbnail-worker.js')
const { encryptText } = require('../../src/utils/crypto.js')
const { signAccessToken } = require('../../src/utils/jwt.js')
const { errorMiddleware } = require('../../src/middleware/error.middleware.js')
const { frameDigest } = require('../../src/modules/ai/input-rendition.js')
const { loadProfileCatalog } = require('../../src/modules/ai/profile-catalog.js')
const { resultSourceVersion } = require('../../src/modules/ai/result-source.js')
const { createVisualFrames } = require('../../src/modules/ai/still-preview.js')
const {
  createPeopleThumbnailCache: productionCache,
  peopleThumbnailCache,
} = require('../../src/modules/ai/people-thumbnail-cache.js')
const { peopleRouter } = require('../../src/modules/ai/people.routes.js')
const { cropIdentityKey } = require('../../src/modules/ai/people-crop-identity.js')
const { sourceVersion } = require('../../src/modules/media/version.js')

beforeAll(loadProfileCatalog)

const encrypted = encryptText('fixture')
const OWNER_ID = '11111111-1111-4111-8111-111111111111'
const FILE_ID = '33333333-3333-4333-8333-333333333333'
const ACCOUNT_ID = '55555555-5555-4555-8555-555555555555'
const SPACE = 'people-cache-faces'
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
    mimeType: 'image/png',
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

async function dominantColor(buffer: Buffer): Promise<string> {
  const { data } = await sharp(buffer).resize(1, 1).raw().toBuffer({ resolveWithObject: true })
  const [r, g, b] = [data[0], data[1], data[2]]
  if (r > 150 && g < 110 && b < 110) return 'red'
  if (g > 120 && r < 110 && b < 110) return 'green'
  if (b > 120 && r < 110 && g < 110) return 'blue'
  return `rgb(${r},${g},${b})`
}

let stateDigest = ''
let fixtureSourceVersion = ''

function createPeopleThumbnailCache(options: { maxFlights?: number } = {}) {
  const cache = (productionCache as typeof CreateThumbnailCache)({
    ...options, authorize: async () => undefined, authorizeShared: async () => undefined,
  })
  type Arguments = Parameters<typeof cache.get>
  type Identity = 'fileId' | 'profileId' | 'resultId' | 'scopeEpoch' | 'sourceVersion' | 'ignored'
  return { ...cache, get: (key: Arguments[0], input: Omit<Arguments[1], Identity> & Partial<Pick<Arguments[1], Identity>>) =>
    cache.get(key, { fileId: key.fileId, profileId: faceProfileId, resultId: RESULT_ID, scopeEpoch: 0,
      sourceVersion: fixtureSourceVersion, ignored: false, ...input }) }
}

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

function enableVerifiedSource(state: FixtureState, digest = state.source): void {
  if (!state.file) throw new Error('Missing file fixture')
  state.file = { ...state.file, contentSha256: createHash('sha256').update(digest).digest('hex') }
}

function installStubs(state: FixtureState) {
  if (state.file) fixtureSourceVersion = resultSourceVersion(state.file)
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
      findFirst: async ({ where }: any) => {
        const slot = where.id === FACE_ID_A ? 0 : where.id === FACE_ID_B ? 1 : -1
        if (slot < 0) return null
        return {
          id: where.id, userId: OWNER_ID, resultId: state.resultId, fileId: FILE_ID, slot, profileId: faceProfileId,
          ignored: state.ignoredFaces?.has(where.id) ?? state.ignored,
          sampleIndex: state.sampleIndex ?? -1,
          frames: state.frameDigests?.map((_, index) => index) ?? [0],
        }
      },
    },
    aiOwnerProfile: {
      findUnique: async () => ({ disposition: state.disposition, scopeEpoch: state.scopeEpoch }),
    },
    aiResult: {
      findFirst: async () =>
        state.resultAvailable && state.file
          ? {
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
            }
          : null,
    },
  }
  Reflect.set(prisma, '$transaction', async (run: any) => run(tx))
  return () => fileLoads
}

function notFoundError() {
  return Object.assign(new Error('NotFound'), {
    name: 'NotFound',
    $metadata: { httpStatusCode: 404 },
  })
}

function stubS3(
  state: FixtureState,
  options: {
    delayMs?: number
    fail?: boolean
    headExtra?: Record<string, unknown>
  } = {},
) {
  return spyOn(S3Client.prototype, 'send').mockImplementation(async (command: unknown, opts?: unknown) => {
    if (command instanceof HeadObjectCommand) {
      state.heads += 1
      state.onHead?.()
      if (state.missing) throw notFoundError()
      return {
        $metadata: { httpStatusCode: 200 },
        ETag: state.etag,
        VersionId: state.versionId,
        ContentLength: Number(state.file?.sizeBytes ?? state.source.length),
        ...options.headExtra,
      }
    }
    assert.ok(command instanceof GetObjectCommand)
    state.reads += 1
    state.onGet?.()
    state.onRead?.()
    const signal = opts && typeof opts === 'object' && 'abortSignal' in opts && opts.abortSignal instanceof AbortSignal
      ? opts.abortSignal : undefined
    if (signal) state.getSignals.push(signal)
    if (options.delayMs) {
      await new Promise<void>((resolve, reject) => {
        const abort = () => {
          clearTimeout(timer)
          reject(new Error('provider read aborted'))
        }
        const timer = setTimeout(() => {
          signal?.removeEventListener('abort', abort)
          resolve()
        }, options.delayMs)
        if (signal?.aborted) abort()
        else signal?.addEventListener('abort', abort, { once: true })
      })
    }
    if (state.missing) throw notFoundError()
    if (options.fail) throw new Error('provider secret failure detail')
    return {
      $metadata: { httpStatusCode: 200 },
      Body: Uint8Array.from(state.source),
    }
  })
}

test('sequential same-crop hits avoid all provider calls while revalidating DB', async () => {
  const source = await quadrantPng()
  const state = await makeState(source)
  const loads = installStubs(state)
  stubS3(state)
  const cache = createPeopleThumbnailCache()
  const key = { userId: OWNER_ID, fileId: FILE_ID, faceId: FACE_ID_A }
  const first = await cache.get(key, { box: GREEN_BOX, digest: stateDigest, version: 1 })
  assert.equal(state.reads, 1)
  assert.equal(await dominantColor(first), 'green')
  const loadsAfterFirst = loads()
  const headsBeforeHit = state.heads

  const second = await cache.get(key, { box: GREEN_BOX, digest: stateDigest, version: 1 })
  assert.deepEqual(second, first)
  assert.equal(state.reads, 1, 'warm hit must not download provider content again')
  assert.equal(state.heads, headsBeforeHit, 'warm hit skips provider metadata')
  assert.ok(loads() >= loadsAfterFirst + 2, 'warm hit still re-loads active file before and after')

  state.jobUpdatedAt = new Date(2)
  state.peopleSourceVersion = state.jobUpdatedAt
  await cache.get(key, { box: GREEN_BOX, digest: stateDigest, version: 2 })
  assert.equal(state.reads, 1, 'publication time cannot invalidate identical pixels')
})

test('ready canonical reads return only stored crops without provider calls or joining cold work', async () => {
  const state = await makeState(await quadrantPng())
  installStubs(state)
  stubS3(state, { delayMs: 60 })
  const cache = productionCache()
  const args = { userId: OWNER_ID, faceId: FACE_ID_A }

  assert.equal(await cache.getReadyForFace(args), null)
  assert.equal(state.reads, 0)
  assert.equal(state.heads, 0)

  let started: () => void = () => {}
  const downloading = new Promise<void>(resolve => { started = resolve })
  state.onGet = started
  const cold = cache.getForFace(args)
  await downloading
  assert.equal(await cache.getReadyForFace(args), null, 'ready lookup does not join an active miss')
  assert.equal(cropRenders, 0)

  const rendered = await cold
  const reads = state.reads
  const heads = state.heads
  assert.deepEqual(await cache.getReadyForFace(args), rendered)
  assert.equal(state.reads, reads)
  assert.equal(state.heads, heads)
})

for (const backgroundFirst of [true, false]) test(`worker and browser share actual crop with background first: ${backgroundFirst}`, async () => {
  const state = await makeState(await quadrantPng())
  installStubs(state)
  let writes = 0
  const create = prisma.aiPeopleThumbnail.createMany
  Reflect.set(prisma.aiPeopleThumbnail, 'createMany', async (args: any) => { writes += 1; return create(args) })
  stubS3(state, { delayMs: 100 })
  const cache = productionCache()
  let started: () => void = () => {}
  const downloading = new Promise<void>(resolve => { started = resolve })
  state.onGet = started
  const run = (background: boolean) => cache.getForFace({ userId: OWNER_ID, faceId: FACE_ID_A, background })
  const first = run(backgroundFirst)
  await downloading
  const second = run(!backgroundFirst)
  const [a, b] = await Promise.all([first, second])
  assert.deepEqual(a, b)
  assert.equal(cropRenders, 1)
  assert.equal(writes, 1)
  const checks = state.userLookups
  await run(true)
  assert.equal(state.userLookups - checks, 2, 'warm worker checks eligibility before and after')
  assert.equal(cropRenders, 1)
})

test('weak proof permits only foreground transient rendering and independently cancels callers', async () => {
  const state = await makeState(await quadrantPng())
  state.etag = 'W/"weak-etag"'
  installStubs(state)
  let writes = 0
  Reflect.set(prisma.aiPeopleThumbnail, 'createMany', async () => { writes += 1 })
  stubS3(state, { delayMs: 100 })
  const cache = productionCache()
  let started: () => void = () => {}
  const downloading = new Promise<void>(resolve => { started = resolve })
  state.onGet = started
  const controller = new AbortController()
  const first = cache.getForFace({ userId: OWNER_ID, faceId: FACE_ID_A, signal: controller.signal })
  await downloading
  const second = cache.getForFace({ userId: OWNER_ID, faceId: FACE_ID_A })
  const background = cache.getForFace({ userId: OWNER_ID, faceId: FACE_ID_A, background: true })
  await assert.rejects(background)
  controller.abort()
  await assert.rejects(first)
  assert.equal(await dominantColor(await second), 'green')
  assert.equal(cropRenders, 1)
  assert.equal(writes, 0)
  assert.equal(state.reads, 1)
})

test('correct-length S3 HEAD with no usable validator persists crops from SHA-256 verified bytes', async () => {
  const state = await makeState(await quadrantPng())
  enableVerifiedSource(state)
  state.etag = ''
  installStubs(state)
  let writes = 0
  const create = prisma.aiPeopleThumbnail.createMany
  Reflect.set(prisma.aiPeopleThumbnail, 'createMany', async (args: any) => { writes += 1; return create(args) })
  stubS3(state)
  const cache = productionCache()

  const first = await cache.getForFace({ userId: OWNER_ID, faceId: FACE_ID_A, background: true })
  assert.equal(await dominantColor(first), 'green')
  assert.equal(state.reads, 1)
  assert.equal(state.heads, 1, 'verified digest proof does not require a second HEAD')
  assert.equal(writes, 1)
  const stored = await prisma.aiPeopleThumbnail.findUnique({
    where: { userId_profileId_faceId: { userId: OWNER_ID, profileId: faceProfileId, faceId: FACE_ID_A } },
  })
  const provenance = JSON.stringify(['verified_content_sha256', state.file!.contentSha256, state.file!.sizeBytes.toString()])
  assert.equal(stored.proof, createHash('sha256').update(JSON.stringify(provenance)).digest('hex'))

  const reads = state.reads
  const heads = state.heads
  assert.deepEqual(await cache.getForFace({ userId: OWNER_ID, faceId: FACE_ID_A }), first)
  assert.equal(state.reads, reads, 'verified crop hit does not restage source bytes')
  assert.equal(state.heads, heads, 'verified crop hit does not repeat HEAD')
  assert.equal(writes, 1)
})

test('S3 HEAD authorization errors do not enable the verified-byte fallback', async () => {
  const state = await makeState(await quadrantPng())
  enableVerifiedSource(state)
  installStubs(state)
  let writes = 0
  Reflect.set(prisma.aiPeopleThumbnail, 'createMany', async () => { writes += 1 })
  spyOn(S3Client.prototype, 'send').mockImplementation((async (command: unknown) => {
    assert.ok(command instanceof HeadObjectCommand)
    state.heads += 1
    throw Object.assign(new Error('authorization failure'), { $metadata: { httpStatusCode: 403 } })
  }) as typeof S3Client.prototype.send)
  const cache = productionCache()

  await assert.rejects(cache.getForFace({ userId: OWNER_ID, faceId: FACE_ID_A, background: true }))
  assert.equal(state.heads, 1)
  assert.equal(state.reads, 0, 'failed HEAD does not trigger a verified source GET')
  assert.equal(writes, 0)
})

test('verified source digest mismatch rejects and cannot persist a crop', async () => {
  const state = await makeState(await quadrantPng())
  enableVerifiedSource(state, Buffer.from('wrong bytes'))
  state.etag = 'W/"weak-etag"'
  installStubs(state)
  let writes = 0
  Reflect.set(prisma.aiPeopleThumbnail, 'createMany', async () => { writes += 1 })
  stubS3(state)
  const cache = productionCache()

  await assert.rejects(cache.getForFace({ userId: OWNER_ID, faceId: FACE_ID_A, background: true }))
  assert.equal(state.reads, 1)
  assert.equal(cropRenders, 0, 'unmatched source digest is rejected before crop dispatch')
  assert.equal(writes, 0)
})

test('verified source digest changes during rendering fail the file fence', async () => {
  const state = await makeState(await quadrantPng())
  enableVerifiedSource(state)
  state.etag = undefined
  installStubs(state)
  let writes = 0
  Reflect.set(prisma.aiPeopleThumbnail, 'createMany', async () => { writes += 1 })
  stubS3(state)
  const cache = productionCache()
  state.onRead = () => { state.file = { ...state.file!, contentSha256: 'f'.repeat(64) } }

  await assert.rejects(cache.getForFace({ userId: OWNER_ID, faceId: FACE_ID_A }), (error: any) => error.status === 404)
  assert.equal(state.reads, 1)
  assert.equal(cropRenders, 0, 'changed DB digest is detected before renderer dispatch')
  assert.equal(writes, 0)
})

test('verified source digest is rechecked under the locked crop write', async () => {
  const state = await makeState(await quadrantPng())
  enableVerifiedSource(state)
  state.etag = undefined
  installStubs(state)
  let writes = 0
  Reflect.set(prisma.aiPeopleThumbnail, 'createMany', async () => { writes += 1 })
  stubS3(state)
  const cache = productionCache()
  state.onTxFileLookup = () => { state.file = { ...state.file!, contentSha256: 'f'.repeat(64) } }

  await assert.rejects(cache.getForFace({ userId: OWNER_ID, faceId: FACE_ID_A }), (error: any) => error.status === 404)
  assert.equal(state.reads, 1)
  assert.equal(cropRenders, 1, 'digest changes after rendering reach the locked persistence fence')
  assert.equal(writes, 0)
  const stored = await prisma.aiPeopleThumbnail.findUnique({
    where: { userId_profileId_faceId: { userId: OWNER_ID, profileId: faceProfileId, faceId: FACE_ID_A } },
  })
  assert.equal(stored, null)
})

test('different crops share one SHA-256 verified source decode', async () => {
  const state = await makeState(await quadrantPng())
  enableVerifiedSource(state)
  state.etag = 'W/"weak-etag"'
  installStubs(state)
  stubS3(state, { delayMs: 30 })
  const cache = productionCache()

  const [green, blue] = await Promise.all([
    cache.getForFace({ userId: OWNER_ID, faceId: FACE_ID_A }),
    cache.getForFace({ userId: OWNER_ID, faceId: FACE_ID_B }),
  ])
  assert.equal(await dominantColor(green), 'green')
  assert.equal(await dominantColor(blue), 'blue')
  assert.equal(state.reads, 1, 'verified frame decode is shared across faces')
  assert.equal(cropRenders, 2)
})

test('split video crops verify weak S3 content once and reuse the exact retained observation after compression', async () => {
  const previous = process.env.VIDEO_FACE_ANALYSIS_ENABLED
  process.env.VIDEO_FACE_ANALYSIS_ENABLED = 'true'
  onTestFinished(() => {
    if (previous === undefined) delete process.env.VIDEO_FACE_ANALYSIS_ENABLED
    else process.env.VIDEO_FACE_ANALYSIS_ENABLED = previous
  })
  const state = await makeState(await quadrantPng())
  const bytes = await sharp(state.source).webp({ quality: 84 }).toBuffer()
  const digest = frameDigest(bytes)
  state.file = makeFile(state.source, { mimeType: 'video/mp4', compressedVersion: 'c'.repeat(64) })
  state.sourceVersion = resultSourceVersion(state.file)
  state.etag = 'W/"weak"'
  state.sampleIndex = 1
  state.frameDigests = [{ digest: stateDigest, timestampMs: 0 }, { digest, timestampMs: 900 }]
  state.faces = [{ box: GREEN_BOX, frameIndex: 0, observations: [{ box: BLUE_BOX, frameIndex: 1 }] }]
  enableVerifiedSource(state)
  installStubs(state)
  stubS3(state)
  Reflect.set(prisma.aiCanonicalPreview, 'findFirst', async ({ where }: any) => {
    assert.equal(where.fileId, FILE_ID)
    assert.equal(where.userId, OWNER_ID)
    assert.equal(where.digest, digest)
    return { digest, bytes, sizeBytes: bytes.length, expiresAt: new Date(Date.now() + 60000) }
  })
  const cache = productionCache()
  const args = { userId: OWNER_ID, faceId: FACE_ID_A }
  const original = state.source
  state.source = Buffer.alloc(original.length)
  await assert.rejects(cache.getForFace({ ...args, background: true }))
  assert.equal(cropRenders, 0)
  assert.equal(await cache.getReadyForFace(args), null)
  state.source = original
  const crop = await cache.getForFace({ ...args, background: true })
  assert.equal(await dominantColor(crop), 'blue')
  assert.deepEqual(await cache.getReadyForFace(args), crop)
  assert.deepEqual(await cache.getForFace(args), crop)
  assert.equal(state.reads, 2)
  assert.equal(state.heads, 0)
  assert.equal(cropRenders, 1)

  state.ignored = true
  const ignoredCrop = await cache.getForFace({ ...args, ignored: true })
  assert.deepEqual(ignoredCrop, crop, 'ignored split/video requests reuse the persistent exact-frame crop')
  assert.deepEqual(await productionCache().getForFace({ ...args, ignored: true }), crop,
    'the ignored crop remains available after a cache instance restart')
  assert.equal(state.reads, 2)
  assert.equal(cropRenders, 1)
  await prisma.aiPeopleThumbnail.deleteMany({
    where: { userId_profileId_faceId: { userId: OWNER_ID, profileId: faceProfileId, faceId: FACE_ID_A } },
  })
  const coldIgnored = await productionCache().getForFace({ ...args, ignored: true, background: true })
  assert.equal(await dominantColor(coldIgnored), 'blue')
  const ignoredReads = state.reads
  const ignoredRenders = cropRenders
  assert.deepEqual(await productionCache().getForFace({ ...args, ignored: true }), coldIgnored,
    'cold ignored split/video crops persist across cache restarts')
  assert.equal(state.reads, ignoredReads)
  assert.equal(cropRenders, ignoredRenders)
  await assert.rejects(cache.getForFace(args), (error: any) => error.status === 404,
    'normal requests cannot read an ignored observation')
})

test('a large compressed video verifies once and uses the expired exact alternate canvas without decoding', async () => {
  const previous = process.env.VIDEO_FACE_ANALYSIS_ENABLED
  process.env.VIDEO_FACE_ANALYSIS_ENABLED = 'true'
  onTestFinished(() => {
    if (previous === undefined) delete process.env.VIDEO_FACE_ANALYSIS_ENABLED
    else process.env.VIDEO_FACE_ANALYSIS_ENABLED = previous
  })
  const image = await quadrantPng()
  const state = await makeState(image)
  const canvas = await sharp(image).webp({ lossless: true }).toBuffer()
  const digest = frameDigest(canvas)
  const replacement = Buffer.alloc(40 * 1024 ** 2, 13)
  const file = makeFile(replacement, { mimeType: 'video/mp4' })
  state.file = { ...file, compressedVersion: sourceVersion(file) }
  state.sourceVersion = resultSourceVersion(state.file)
  state.source = replacement
  state.etag = '""'
  state.frameDigests = [{ digest: stateDigest, timestampMs: 0 }, { digest, timestampMs: 900 }]
  state.faces = [{ box: GREEN_BOX, frameIndex: 0, observations: [{ box: BLUE_BOX, frameIndex: 1 }] }]
  enableVerifiedSource(state)
  installStubs(state)
  stubS3(state)
  Reflect.set(prisma.aiCanonicalPreview, 'findFirst', async ({ where }: any) => {
    assert.equal(where.digest, digest)
    assert.equal(where.expiresAt, undefined)
    return { digest, bytes: canvas, sizeBytes: canvas.length, expiresAt: new Date(0) }
  })
  const cache = productionCache()
  const imageBytes = await cache.getForFace({ userId: OWNER_ID, faceId: FACE_ID_A, frameIndex: 1 })
  assert.equal(await dominantColor(imageBytes), 'blue')
  assert.equal(state.reads, 1)
  assert.equal(cropRenders, 1)
})

test('verified per-frame crops remain transient and are not persisted', async () => {
  const state = await makeState(await quadrantPng())
  enableVerifiedSource(state)
  state.etag = ''
  installStubs(state)
  stubS3(state)
  state.frameDigests = [
    { digest: stateDigest, timestampMs: 0 },
    { digest: stateDigest, timestampMs: 100 },
  ]
  state.faces = [
    { box: GREEN_BOX, frameIndex: 0, observations: [{ box: BLUE_BOX, frameIndex: 1 }] },
    { box: BLUE_BOX, frameIndex: 0 },
  ]
  let writes = 0
  Reflect.set(prisma.aiPeopleThumbnail, 'createMany', async () => { writes += 1 })
  const cache = productionCache()

  const transient = await cache.getForFace({ userId: OWNER_ID, faceId: FACE_ID_A, frameIndex: 1 })
  assert.equal(await dominantColor(transient), 'blue')
  assert.equal(state.reads, 1)
  assert.equal(cropRenders, 1)
  assert.equal(writes, 0)
})

test('provider changes remain stale until local invalidation', async () => {
  const source = await quadrantPng()
  const state = await makeState(source)
  installStubs(state)
  stubS3(state)
  const cache = createPeopleThumbnailCache()
  const key = { userId: OWNER_ID, fileId: FILE_ID, faceId: FACE_ID_A }
  const original = await cache.get(key, { box: GREEN_BOX, digest: stateDigest, version: 1 })
  assert.equal(await dominantColor(original), 'green')
  assert.equal(state.reads, 1)

  // Invisible overwrite: DB row object (checksum, sizeBytes, updatedAt, providerFileId) is untouched.
  const purple = await sharp({
    create: { width: 800, height: 400, channels: 3, background: 'purple' },
  }).png().toBuffer()
  assert.ok(purple.length < source.length, 'replacement fixture smaller for exact padding')
  state.source = Buffer.concat([purple, Buffer.alloc(source.length - purple.length)])
  state.etag = '"etag-v2"'
  assert.deepEqual(await cache.get(key, { box: GREEN_BOX, digest: stateDigest, version: 1 }), original)
  state.missing = true
  assert.deepEqual(await cache.get(key, { box: GREEN_BOX, digest: stateDigest, version: 1 }), original)
  assert.equal(state.reads, 1)
  assert.deepEqual(await cache.get(key, { box: GREEN_BOX, digest: stateDigest, version: 2 }), original)
  await assert.rejects(cache.get(key, { box: BLUE_BOX, digest: stateDigest, version: 2 }))
})

test('untrusted weak or missing S3 ETag retains nothing', async () => {
  const source = await quadrantPng()
  const state = await makeState(source)
  installStubs(state)
  state.etag = 'W/"weak-etag"'
  stubS3(state)
  const cache = createPeopleThumbnailCache()
  const key = { userId: OWNER_ID, fileId: FILE_ID, faceId: FACE_ID_A }
  await assert.rejects(cache.get(key, { box: GREEN_BOX, digest: stateDigest, version: 1, background: true }))
  assert.equal(state.reads, 0, 'background retries never redownload originals that cannot be cached')
  const a = await cache.get(key, { box: GREEN_BOX, digest: stateDigest, version: 1 })
  const b = await cache.get(key, { box: GREEN_BOX, digest: stateDigest, version: 1 })
  assert.deepEqual(a, b)
  assert.equal(state.reads, 2, 'weak ETag path never retains completed crops')

  // Staging requires a provider ETag for its conditional read.
  state.etag = undefined
  state.reads = 0
  const results = await Promise.allSettled([
    cache.get(key, { box: GREEN_BOX, digest: stateDigest, version: 1 }),
    cache.get(key, { box: GREEN_BOX, digest: stateDigest, version: 1 }),
  ])
  assert.ok(results.every(result => result.status === 'rejected'))
  assert.equal(state.reads, 0)
})

test('Google Drive warm hits skip provider calls and cold crops share proof', async () => {
  const source = await quadrantPng()
  const state = await makeState(source)
  state.file = makeFile(source, {
    provider: 'google_drive',
    mimeType: 'image/png',
    connectedAccount: makeAccount({ provider: 'google_drive', providerConfigId: 'config' }),
  })
  state.sourceVersion = resultSourceVersion(state.file)
  installStubs(state)
  let mediaFetches = 0
  let metadataFetches = 0
  let gate: Promise<void> | undefined
  const driveFetch = async (input: Parameters<typeof fetch>[0]) => {
    const url = input instanceof Request ? input.url : String(input)
    if (url.includes('alt=media')) {
      mediaFetches += 1
      if (state.missing) return new Response('missing', { status: 404 })
      return new Response(Uint8Array.from(state.source), {
        status: 200,
        headers: { 'Content-Type': 'image/png', 'Content-Length': String(state.source.length) },
      })
    }
    metadataFetches += 1
    await gate
    if (state.missing) return new Response('{}', { status: 404 })
    return new Response(
      JSON.stringify({
        id: state.file!.providerFileId,
        version: state.driveVersion,
        size: String(state.file!.sizeBytes),
        title: 'fixture.png',
        fileSize: String(state.file!.sizeBytes),
        md5Checksum: 'a'.repeat(32),
        etag: `"${state.driveVersion}"`,
        parents: [],
        labels: { trashed: false },
        trashed: false,
        mimeType: state.file!.mimeType,
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    )
  }
  spyOn(globalThis, 'fetch').mockImplementation(Object.assign(driveFetch, { preconnect: fetch.preconnect }))
  const cache = createPeopleThumbnailCache()
  const key = { userId: OWNER_ID, fileId: FILE_ID, faceId: FACE_ID_A }
  const first = await cache.get(key, { box: GREEN_BOX, digest: stateDigest, version: 1 })
  assert.equal(await dominantColor(first), 'green')
  assert.equal(mediaFetches, 1)
  const metadataBeforeHit = metadataFetches
  const hit = await cache.get(key, { box: GREEN_BOX, digest: stateDigest, version: 1 })
  assert.deepEqual(hit, first)
  assert.equal(mediaFetches, 1, 'Drive warm hit skips media download')
  assert.equal(metadataFetches, metadataBeforeHit, 'Drive hit skips metadata too')

  const secondKey = { ...key, faceId: FACE_ID_B }
  await cache.get(secondKey, { box: BLUE_BOX, digest: stateDigest, version: 1 })
  state.jobUpdatedAt = new Date(2)
  state.peopleSourceVersion = state.jobUpdatedAt
  let release!: () => void
  gate = new Promise<void>(resolve => { release = resolve })
  const before = metadataFetches
  for (const faceId of [key.faceId, secondKey.faceId]) {
    await prisma.aiPeopleThumbnail.deleteMany({ where: { userId: OWNER_ID, profileId: faceProfileId, faceId } })
  }
  const cancelled = new AbortController()
  const firstPending = cache.get(key, { box: GREEN_BOX, digest: stateDigest, version: 2, signal: cancelled.signal })
  const secondPending = cache.get(secondKey, { box: BLUE_BOX, digest: stateDigest, version: 2 })
  // Allow both callers to enter the shared metadata request before cancelling one.
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(metadataFetches - before, 1, 'concurrent cold crops share the initial proof')
  cancelled.abort()
  release()
  await assert.rejects(firstPending)
  assert.equal(await dominantColor(await secondPending), 'blue')
  gate = undefined

  const checkedCache = (productionCache as typeof CreateThumbnailCache)()
  await checkedCache.getForFace({ userId: OWNER_ID, faceId: FACE_ID_A })
  const checksBeforeHit = state.userLookups
  assert.equal(await dominantColor(await checkedCache.getForFace({ userId: OWNER_ID, faceId: FACE_ID_A })), 'green')
  assert.equal(state.userLookups - checksBeforeHit, 2, 'warm face lookup checks eligibility before and after work')

  const callsBeforeChange = metadataFetches + mediaFetches
  state.driveVersion = '101'
  state.missing = true
  assert.deepEqual(await checkedCache.getForFace({ userId: OWNER_ID, faceId: FACE_ID_A }), first)
  assert.equal(metadataFetches + mediaFetches, callsBeforeChange)
})

test('concurrent different boxes and same-crop bursts coalesce source reconstruction', async () => {
  const source = await quadrantPng()
  const state = await makeState(source)
  installStubs(state)
  stubS3(state, { delayMs: 20 })
  const cache = createPeopleThumbnailCache()
  const key = { userId: OWNER_ID, fileId: FILE_ID, faceId: FACE_ID_A }
  const blueKey = { ...key, faceId: FACE_ID_B }

  const [green, blue] = await Promise.all([
    cache.get(key, { box: GREEN_BOX, digest: stateDigest, version: 1 }),
    cache.get(blueKey, { box: BLUE_BOX, digest: stateDigest, version: 1 }),
  ])
  assert.equal(await dominantColor(green), 'green')
  assert.equal(await dominantColor(blue), 'blue')
  assert.equal(state.reads, 1, 'different boxes share one source reconstruction')

  installStubs(state)
  const greenReads = state.reads
  const burst = await Promise.all(
    Array.from({ length: 8 }, () =>
      cache.get(key, { box: GREEN_BOX, digest: stateDigest, version: 1 })),
  )
  for (const item of burst) assert.deepEqual(item, green)
  assert.equal(state.reads - greenReads, 1, 'same-crop concurrent burst coalesces to one render')
})

test('source flight shares complete frame set across callers selecting different digests', async () => {
  const raw = Buffer.concat(
    ['red', 'blue'].map((color) =>
      Buffer.alloc(64 * 64 * 3, color === 'red' ? Buffer.from([255, 0, 0]) : Buffer.from([0, 0, 255]))),
  )
  const source = await sharp(raw, {
    raw: { width: 64, height: 128, pageHeight: 64, channels: 3 },
  }).webp({ lossless: true, delay: [100, 100] }).toBuffer()
  const state = await makeState(source)
  state.file = makeFile(source, { mimeType: 'image/webp' })
  state.sourceVersion = resultSourceVersion(state.file)
  installStubs(state)
  stubS3(state, { delayMs: 20 })

  const decoded = await createVisualFrames({
    file: state.file,
    task: 'face.analysis',
    edge: 1536,
    signal: new AbortController().signal,
  })
  assert.equal(decoded.length, 2)
  const firstDigest = frameDigest(decoded[0].encoded)
  const secondDigest = frameDigest(decoded[1].encoded)
  assert.notEqual(firstDigest, secondDigest)
  state.faces = [
    { box: GREEN_BOX, frameIndex: 0 },
    { box: BLUE_BOX, frameIndex: 1 },
  ]
  state.frameDigests = [
    { digest: firstDigest, timestampMs: 0 },
    { digest: secondDigest, timestampMs: 100 },
  ]
  state.reads = 0

  const cache = createPeopleThumbnailCache()
  const key = { userId: OWNER_ID, fileId: FILE_ID, faceId: FACE_ID_A }
  const secondKey = { ...key, faceId: FACE_ID_B }
  const [firstCrop, secondCrop, missingResult] = await Promise.all([
    cache.get(key, { box: GREEN_BOX, digest: firstDigest, version: 1 }),
    cache.get(secondKey, { box: BLUE_BOX, digest: secondDigest, version: 1 }),
    cache.get(key, { box: GREEN_BOX, digest: '0'.repeat(64), version: 1 }).catch(
      (error: unknown) => error,
    ),
  ])
  assert.equal(await dominantColor(firstCrop), 'red')
  assert.equal(await dominantColor(secondCrop), 'blue')
  assert.ok(missingResult instanceof Error && (missingResult as any).status === 404)
  assert.equal(state.reads, 1, 'multi-digest concurrent callers share one complete rendition decode')
})

test('shared video reconstruction rechecks each face independently after the initiating face is restored', async () => {
  const previous = process.env.VIDEO_FACE_ANALYSIS_ENABLED
  process.env.VIDEO_FACE_ANALYSIS_ENABLED = 'true'
  onTestFinished(() => {
    if (previous === undefined) delete process.env.VIDEO_FACE_ANALYSIS_ENABLED
    else process.env.VIDEO_FACE_ANALYSIS_ENABLED = previous
  })
  const state = await makeState(await quadrantPng())
  const source = execFileSync('ffmpeg', [
    '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=red:s=96x64:r=8:d=2',
    '-c:v', 'mpeg4', '-g', '4', '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4', 'pipe:1',
  ])
  const file = makeFile(source, { mimeType: 'video/mp4' })
  state.file = file
  state.source = source
  state.sourceVersion = resultSourceVersion(file)
  installStubs(state)
  stubS3(state, { delayMs: 80 })
  const frames = await createVisualFrames({
    file, task: 'face.analysis', edge: 1536, signal: new AbortController().signal,
  })
  assert.ok(frames.length > 0)
  state.frameDigests = frames.map((frame: SelectedFrame) => ({
    digest: frameDigest(frame.encoded), timestampMs: frame.timestampMs,
  }))
  state.faces = [
    { box: GREEN_BOX, frameIndex: 0 },
    { box: BLUE_BOX, frameIndex: 0 },
  ]
  state.ignoredFaces = new Set([FACE_ID_A])
  state.reads = 0
  state.heads = 0

  const cache = productionCache()
  let started: () => void = () => {}
  const downloading = new Promise<void>(resolve => { started = resolve })
  state.onGet = started
  state.onRead = () => { state.ignoredFaces?.delete(FACE_ID_A) }
  const ignored = cache.getForFace({ userId: OWNER_ID, faceId: FACE_ID_A, ignored: true })
  await downloading
  const active = cache.getForFace({ userId: OWNER_ID, faceId: FACE_ID_B })
  const [ignoredResult, activeResult] = await Promise.allSettled([ignored, active])

  assert.equal(ignoredResult.status, 'rejected', 'the initiating ignored request fails after Restore')
  assert.equal((ignoredResult as PromiseRejectedResult).reason.status, 404)
  assert.equal(activeResult.status, 'fulfilled', 'the unrelated active face still uses the shared decode')
  if (activeResult.status === 'fulfilled') assert.equal(await dominantColor(activeResult.value), 'red')
  assert.equal(state.reads, 1, 'both faces share one video source reconstruction')
  assert.equal(cropRenders, 1, 'only the still-authorized face reaches the crop worker')
})

test('shared reconstruction rechecks People consent before crop dispatch', async () => {
  const state = await makeState(await quadrantPng())
  installStubs(state)
  stubS3(state, { delayMs: 60 })
  state.onRead = () => { state.peopleEnabled = false }

  await assert.rejects(
    productionCache().getForFace({ userId: OWNER_ID, faceId: FACE_ID_A }),
    (error: any) => error.status === 404,
  )
  assert.equal(state.reads, 1, 'revocation happened after source transfer started')
  assert.equal(cropRenders, 0, 'revoked consent blocks the thumbnail worker dispatch')
  const stored = await prisma.aiPeopleThumbnail.findUnique({
    where: { userId_profileId_faceId: { userId: OWNER_ID, profileId: faceProfileId, faceId: FACE_ID_A } },
  })
  assert.equal(stored, null, 'revoked consent leaves no persisted crop')
})

test('post-render metadata updates preserve crops, but content replacement fails closed', async () => {
  const source = await quadrantPng()
  for (const field of ['updatedAt', 'compressedVersion'] as const) {
    const state = await makeState(source)
    installStubs(state)
    let mutated = false
    state.onGet = () => {
      if (mutated) return
      mutated = true
      const base = state.file!
      state.file = field === 'updatedAt'
        ? { ...base, name: 'renamed.png', updatedAt: new Date(base.updatedAt.getTime() + 5_000) }
        : { ...base, compressedVersion: 'compressed-replacement' }
    }
    stubS3(state, { delayMs: 10 })
    const cache = createPeopleThumbnailCache()
    const crop = cache.get({ userId: OWNER_ID, fileId: FILE_ID, faceId: FACE_ID_A }, {
      box: GREEN_BOX, digest: stateDigest, version: 1,
    })
    if (field === 'updatedAt') assert.equal(await dominantColor(await crop), 'green')
    else await assert.rejects(crop, (error: any) => error.status === 404)
    assert.ok(mutated)
  }
})

test('provider generation change or deletion during reconstruction fails closed and retains nothing', async () => {
  const source = await quadrantPng()
  const state = await makeState(source)
  installStubs(state)
  stubS3(state, { delayMs: 10 })
  const cache = createPeopleThumbnailCache()
  const key = { userId: OWNER_ID, fileId: FILE_ID, faceId: FACE_ID_A }

  state.onRead = () => { state.etag = '"etag-changed-during-render"' }
  await assert.rejects(
    cache.get(key, { box: GREEN_BOX, digest: stateDigest, version: 1 }),
    (error: any) => error.status === 502,
    'ETag change after read must not return stale rendered bytes',
  )
  state.onRead = undefined
  state.etag = '"etag-v1"'
  assert.equal(state.reads, 1)
  const recovered = await cache.get(key, { box: GREEN_BOX, digest: stateDigest, version: 1 })
  assert.equal(await dominantColor(recovered), 'green')
  assert.equal(state.reads, 2, 'failed proof race never populated retained cache')

  state.onRead = () => { state.missing = true }
  await assert.rejects(
    cache.get(key, { box: BLUE_BOX, digest: stateDigest, version: 1 }),
    (error: any) => error.status === 502,
    'provider proof disappearing during reconstruction fails closed',
  )
  state.onRead = undefined
  state.missing = false
})

test('in-flight admission cap rejects excess work with busy instead of starting untracked renders', async () => {
  const source = await quadrantPng()
  const state = await makeState(source)
  installStubs(state)
  stubS3(state, { delayMs: 25 })
  const cache = createPeopleThumbnailCache({ maxFlights: 1 })
  const key = { userId: OWNER_ID, fileId: FILE_ID, faceId: FACE_ID_A }

  const active = cache.get(key, { box: GREEN_BOX, digest: stateDigest, version: 1 })
  await assert.rejects(
    cache.get({ ...key, faceId: FACE_ID_B }, { box: BLUE_BOX, digest: stateDigest, version: 1 }),
    (error: any) => error.status === 429 && error.code === 'THUMBNAIL_BUSY',
  )
  assert.equal(await dominantColor(await active), 'green')
  assert.equal(state.reads, 1, 'rejected request did not start a provider read')
  const next = await cache.get({ ...key, faceId: FACE_ID_B }, { box: BLUE_BOX, digest: stateDigest, version: 1 })
  assert.equal(await dominantColor(next), 'blue')
})

test('cache hits fail closed on revocation, account disconnect and unknown digest', async () => {
  const source = await quadrantPng()
  const state = await makeState(source)
  installStubs(state)
  stubS3(state)
  const cache = createPeopleThumbnailCache()
  const key = { userId: OWNER_ID, fileId: FILE_ID, faceId: FACE_ID_A }
  await cache.get(key, { box: GREEN_BOX, digest: stateDigest, version: 1 })
  const baselineReads = state.reads

  const validFile = state.file!
  state.file = makeFile(source, { status: 'deleted' })
  await assert.rejects(
    cache.get(key, { box: GREEN_BOX, digest: stateDigest, version: 1 }),
    (error: any) => error.status === 404,
  )
  state.file = makeFile(source, { deletedAt: new Date() })
  await assert.rejects(
    cache.get(key, { box: GREEN_BOX, digest: stateDigest, version: 1 }),
    (error: any) => error.status === 404,
  )
  state.file = makeFile(source, { connectedAccount: makeAccount({ status: 'disconnected' }) })
  await assert.rejects(
    cache.get(key, { box: GREEN_BOX, digest: stateDigest, version: 1 }),
    (error: any) => error.status === 404,
  )
  state.file = validFile
  await assert.rejects(
    cache.get(key, { box: GREEN_BOX, digest: '0'.repeat(64), version: 1 }),
    (error: any) => error.status === 404,
  )
  assert.equal(state.reads, baselineReads + 1, 'revoked hits never touch provider content')
})

test('persistent crops survive a renderer restart and stay scoped to their face', async () => {
  const source = await quadrantPng()
  const state = await makeState(source)
  installStubs(state)
  stubS3(state)
  const key = { userId: OWNER_ID, fileId: FILE_ID, faceId: FACE_ID_A }
  const input = { box: GREEN_BOX, digest: stateDigest, version: 1 }
  const first = await createPeopleThumbnailCache().get(key, input)
  const restarted = createPeopleThumbnailCache()
  assert.deepEqual(await restarted.get(key, input), first)
  assert.equal(state.reads, 1)
  await restarted.get({ ...key, faceId: FACE_ID_B }, { ...input, box: BLUE_BOX })
  assert.equal(state.reads, 2)
})

test('provider failures are not cached and do not wedge later requests', async () => {
  const source = await quadrantPng()
  const state = await makeState(source)
  installStubs(state)
  let fail = true
  stubS3(state)
  spyOn(S3Client.prototype, 'send').mockImplementation(async (command: unknown) => {
    if (command instanceof HeadObjectCommand) {
      return { $metadata: { httpStatusCode: 200 }, ETag: state.etag, ContentLength: source.length }
    }
    state.reads += 1
    if (fail) throw new Error('temporary provider outage')
    return { $metadata: { httpStatusCode: 200 }, Body: Uint8Array.from(source) }
  })
  const cache = createPeopleThumbnailCache()
  const key = { userId: OWNER_ID, fileId: FILE_ID, faceId: FACE_ID_A }
  const results = await Promise.allSettled([
    cache.get(key, { box: GREEN_BOX, digest: stateDigest, version: 1 }),
    cache.get(key, { box: GREEN_BOX, digest: stateDigest, version: 1 }),
  ])
  for (const result of results) {
    assert.equal(result.status, 'rejected')
    if (result.status === 'rejected') {
      assert.ok(!String(result.reason?.message).includes('temporary provider outage'))
    }
  }
  assert.equal(state.reads, 1, 'concurrent failure coalesced')

  fail = false
  const recovered = await cache.get(key, { box: GREEN_BOX, digest: stateDigest, version: 1 })
  assert.equal(await dominantColor(recovered), 'green')
  assert.equal(state.reads, 2)
})

test('request disconnect without other consumers cancels provider work; other consumers keep going', async () => {
  const source = await quadrantPng()
  const state = await makeState(source)
  installStubs(state)
  stubS3(state, { delayMs: 60 })
  const cache = createPeopleThumbnailCache()
  const key = { userId: OWNER_ID, fileId: FILE_ID, faceId: FACE_ID_A }

  const solo = new AbortController()
  const soloPromise = cache.get(key, {
    box: GREEN_BOX,
    digest: stateDigest,
    version: 1,
    signal: solo.signal,
  })
  setTimeout(() => solo.abort(), 15)
  await assert.rejects(soloPromise)
  assert.ok(state.getSignals.length >= 1)
  assert.equal(state.getSignals[0]?.aborted, true, 'sole consumer disconnect aborts provider read')

  state.getSignals = []
  const leaving = new AbortController()
  const first = cache.get(key, {
    box: GREEN_BOX,
    digest: stateDigest,
    version: 1,
    signal: leaving.signal,
  })
  const second = cache.get({ ...key, faceId: FACE_ID_B }, { box: BLUE_BOX, digest: stateDigest, version: 1 })
  setTimeout(() => leaving.abort(), 15)
  await assert.rejects(first)
  const remaining = await second
  assert.equal(await dominantColor(remaining), 'blue')
  assert.equal(state.reads, 2, 'remaining consumer reused shared source without a second read')
})

async function startPeopleServer(config: any, beforeRouter?: express.RequestHandler) {
  const app = express()
  if (beforeRouter) app.use(beforeRouter)
  app.use('/ai/people', peopleRouter(config))
  app.use(errorMiddleware)
  const sockets = new Set<Socket>()
  const server = app.listen(0, '127.0.0.1')
  server.on('connection', (socket: Socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  await once(server, 'listening')
  onTestFinished(async () => {
    peopleThumbnailCache.clear()
    for (const socket of sockets) socket.destroy()
    server.closeAllConnections?.()
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  return {
    base: `http://127.0.0.1:${address.port}/ai/people/faces`,
    server,
    sockets,
  }
}

function peopleConfig() {
  return {
    spaces: [
      {
        task: 'face.analysis',
        modelId: faceGrant.modelId,
        modelRevision: faceGrant.modelRevision,
        profileId: faceProfileId,
        dimension: 512,
        collection: SPACE,
      },
    ],
    store: { healthy: async () => true },
    intervalMs: 60_000,
  }
}

test('HTTP route reads archived results independently of an unavailable worker or queue state', async () => {
  const source = await quadrantPng()
  const state = await makeState(source)
  installStubs(state)
  stubS3(state, { delayMs: 15 })
  const { base } = await startPeopleServer({ ...peopleConfig(), spaces: [] })
  const token = signAccessToken({ sub: OWNER_ID, sid: 'session-1' })
  const getFace = (id: string, headers: Record<string, string> = {}) =>
    fetch(`${base}/${id}/thumbnail`, {
      headers: { Authorization: `Bearer ${token}`, ...headers },
    })

  Reflect.set(prisma.aiPeopleFace, 'findMany', async ({ where }: any) => {
    assert.equal(where.thumbnail, null)
    return [FACE_ID_A, FACE_ID_B].map(id => ({ id, userId: OWNER_ID }))
  })
  const prepared = await prepareThumbnails(peopleConfig(), '')
  assert.equal(prepared.failed, false)
  assert.equal(prepared.after, FACE_ID_B)
  assert.equal(state.reads, 1, 'both thumbnails generated before browsing from one source read')
  const [resA, resB] = await Promise.all([getFace(FACE_ID_A), getFace(FACE_ID_B)])
  assert.equal(resA.status, 200)
  assert.equal(resB.status, 200)
  assert.equal(resA.headers.get('content-type'), 'image/webp')
  assert.equal(await dominantColor(Buffer.from(await resA.arrayBuffer())), 'green')
  assert.equal(await dominantColor(Buffer.from(await resB.arrayBuffer())), 'blue')
  assert.equal(state.reads, 1, 'first HTTP page uses stored crops without loading the original')

  state.disposition = 'archived'
  state.jobStatus = 'failed'
  const checksBeforeHit = state.userLookups
  const hit = await getFace(FACE_ID_A)
  assert.equal(hit.status, 200)
  assert.equal(hit.headers.get('cache-control'), 'private, no-store')
  await hit.arrayBuffer()
  assert.equal(state.reads, 1)
  assert.equal(state.userLookups - checksBeforeHit, 2, 'warm route checks eligibility before and after work')

  const denyChecks: Array<() => void> = [
    () => { state.peopleEnabled = false },
    () => { state.indexing = false },
    () => { state.modelRevision = 'stale-model-revision' },
    () => { state.jobUpdatedAt = new Date(state.jobUpdatedAt.getTime() + 1_000) },
    () => { state.resultAvailable = false },
    () => { state.disposition = 'erasing' },
    () => { state.sourceSpace = 'foreign-profile' },
    () => { state.sourceVersion = 'wrong-version' },
    () => { state.file = makeFile(source, { status: 'deleted' }) },
    () => { state.file = makeFile(source, { connectedAccount: makeAccount({ status: 'disconnected' }) }) },
  ]
  for (const mutate of denyChecks) {
    const snapshot = { ...state }
    mutate()
    const denied = await getFace(FACE_ID_A)
    assert.equal(denied.status, 404, 'cached thumbnail must still fail closed on fresh checks')
    const { reads, heads, userLookups } = state
    Object.assign(state, snapshot, { reads, heads, userLookups })
  }

  state.ownerAdmin = false
  assert.equal((await getFace(FACE_ID_A)).status, 403)
  state.ownerAdmin = true
  state.sessionActive = false
  assert.equal((await getFace(FACE_ID_A)).status, 401)
  state.sessionActive = true
  assert.equal((await fetch(`${base}/${FACE_ID_A}/thumbnail`)).status, 401)

  installStubs(state)
  state.onRead = () => { state.jobUpdatedAt = new Date(state.jobUpdatedAt.getTime() + 60_000) }
  const raced = await getFace(FACE_ID_A)
  assert.equal(raced.status, 404)
  state.jobUpdatedAt = state.peopleSourceVersion
  state.onRead = () => { state.scopeEpoch += 1 }
  assert.equal((await getFace(FACE_ID_A)).status, 404)
  state.onRead = () => { state.resultId = 'replaced-result' }
  assert.equal((await getFace(FACE_ID_A)).status, 404)
  state.onRead = undefined
})

test('ignored thumbnail route requires the exact ignored state and rechecks it on persisted hits', async () => {
  const source = await quadrantPng()
  const state = await makeState(source)
  installStubs(state)
  stubS3(state)
  state.ignored = true
  const { base } = await startPeopleServer(peopleConfig())
  const token = signAccessToken({ sub: OWNER_ID, sid: 'session-1' })
  const get = (url: string) => fetch(url, { headers: { Authorization: `Bearer ${token}` } })
  const ordinary = `${base}/${FACE_ID_A}/thumbnail`
  const ignored = `${ordinary}?ignored=1`

  assert.equal((await get(ordinary)).status, 404, 'the ordinary endpoint refuses ignored faces')
  const cold = await get(ignored)
  assert.equal(cold.status, 200)
  const bytes = Buffer.from(await cold.arrayBuffer())
  assert.equal(await dominantColor(bytes), 'green')
  const reads = state.reads
  const warm = await get(ignored)
  assert.equal(warm.status, 200)
  assert.deepEqual(Buffer.from(await warm.arrayBuffer()), bytes)
  assert.equal(state.reads, reads, 'ignored crop is persisted for later visits')

  state.ignored = false
  assert.equal((await get(ignored)).status, 404, 'ignored route fails after Restore even for a persisted crop')
  assert.equal((await get(ordinary)).status, 200, 'normal file and People thumbnails still use the stored crop')
  assert.equal((await get(`${ordinary}?ignored=0`)).status, 400, 'only the explicit ignored=1 variant is accepted')
  assert.equal((await get(`${ordinary}?ignored=1&ready=1`)).status, 400,
    'ignored observations cannot use the active cover probe')

  state.ignored = true
  state.onRead = () => { state.ignored = false }
  assert.equal((await get(`${base}/${FACE_ID_B}/thumbnail?ignored=1`)).status, 404,
    'status changes during source reconstruction are caught before delivery or persistence')
  state.onRead = undefined
})

test('ignored status is rechecked inside the locked persistent crop write', async () => {
  const state = await makeState(await quadrantPng())
  state.ignored = true
  installStubs(state)
  stubS3(state)
  state.onTxFileLookup = () => { state.ignored = false }

  await assert.rejects(
    productionCache().getForFace({ userId: OWNER_ID, faceId: FACE_ID_A, ignored: true }),
    (error: any) => error.status === 404,
  )
  assert.equal(cropRenders, 1, 'status flips after the crop is generated')
  const stored = await prisma.aiPeopleThumbnail.findUnique({
    where: { userId_profileId_faceId: { userId: OWNER_ID, profileId: faceProfileId, faceId: FACE_ID_A } },
  })
  assert.equal(stored, null, 'a stale ignored crop cannot be persisted after Restore')
})

test('ready-only route probes return 202 on misses and deliver warm canonical covers without cold work', async () => {
  const source = await quadrantPng()
  const state = await makeState(source)
  installStubs(state)
  stubS3(state)
  const { base } = await startPeopleServer(peopleConfig())
  const token = signAccessToken({ sub: OWNER_ID, sid: 'session-1' })
  const url = `${base}/${FACE_ID_A}/thumbnail?ready=1`
  const get = (target: string) => fetch(target, { headers: { Authorization: `Bearer ${token}` } })

  const miss = await get(url)
  assert.equal(miss.status, 202)
  assert.equal(miss.headers.get('cache-control'), 'private, no-store')
  assert.equal(miss.headers.get('retry-after'), null)
  assert.equal(state.reads, 0, 'ready-only miss does not fetch source media')
  assert.equal(state.heads, 0, 'ready-only miss does not contact the provider')
  assert.equal(cropRenders, 0, 'ready-only miss does not render a crop')

  const cold = await get(`${base}/${FACE_ID_A}/thumbnail`)
  assert.equal(cold.status, 200)
  const bytes = Buffer.from(await cold.arrayBuffer())
  assert.equal(cropRenders, 1)
  const reads = state.reads
  const heads = state.heads
  const warm = await get(url)
  assert.equal(warm.status, 200)
  assert.equal(warm.headers.get('cache-control'), 'private, no-store')
  assert.deepEqual(Buffer.from(await warm.arrayBuffer()), bytes)
  assert.equal(state.reads, reads, 'ready hit does not read source media')
  assert.equal(state.heads, heads, 'ready hit does not contact the provider')
  assert.equal(cropRenders, 1, 'ready hit does not render again')

  state.peopleEnabled = false
  assert.equal((await get(url)).status, 404, 'warm probe rechecks current People authorization')
  state.peopleEnabled = true

  const transientProbe = await get(`${base}/${FACE_ID_A}/thumbnail?frame=0&ready=1`)
  assert.equal(transientProbe.status, 400, 'transient frame requests cannot use the cover probe')
})

test('disconnect during initial auth or already-destroyed response aborts before provider work and cleans listener', async () => {
  const source = await quadrantPng()
  const state = await makeState(source)
  installStubs(state)
  stubS3(state, { delayMs: 30 })
  const token = signAccessToken({ sub: OWNER_ID, sid: 'session-1' })

  // 1) Already-destroyed response before handler runs: no People tx and no provider reads.
  const destroyedServer = await startPeopleServer(peopleConfig(), (_req, res, next) => {
    res.destroy()
    next()
  })
  const lookupsBefore = state.userLookups
  const preDestroyed = await fetch(`${destroyedServer.base}/${FACE_ID_A}/thumbnail`, {
    headers: { Authorization: `Bearer ${token}` },
  }).catch((error: unknown) => error)
  assert.ok(preDestroyed instanceof Error || (preDestroyed as Response).status >= 400)
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(state.userLookups, lookupsBefore, 'destroyed response skipped initial auth')
  assert.equal(state.reads, 0)

  // 2) Disconnect mid initial authorization: controller registered before first async auth catches it.
  const midAuth = await startPeopleServer(peopleConfig())
  let routeRes: express.Response | undefined
  midAuth.server.on('request', (_req: express.Request, res: express.Response) => {
    routeRes = res
  })
  const clientAbort = new AbortController()
  state.onUserLookup = async () => {
    routeRes?.socket?.destroy()
    clientAbort.abort()
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  await fetch(`${midAuth.base}/${FACE_ID_A}/thumbnail`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: clientAbort.signal,
  }).catch(() => undefined)
  await new Promise((resolve) => setTimeout(resolve, 60))
  state.onUserLookup = undefined
  assert.equal(state.reads, 0, 'client disconnect during initial auth never reached provider')
  assert.ok(routeRes !== undefined)
  assert.equal(routeRes.listenerCount('close'), 0, 'close listener removed after disconnect')
})


test('cold crop uses the exact retained canvas even with a different WebP encoder', async () => {
  const source = await quadrantPng()
  const state = await makeState(source)
  installStubs(state)
  stubS3(state)
  const bytes = await sharp(source).webp({ lossless: true }).toBuffer()
  const digest = frameDigest(bytes)
  assert.notEqual(digest, stateDigest)
  state.frameDigests = [{ digest, timestampMs: 0 }]
  let version: string | undefined
  Reflect.set(prisma.aiCanonicalPreview, 'findFirst', async ({ where }: any) => {
    version ??= where.sourceVersion
    return where.sourceVersion === version && where.digest === digest ? { bytes, sizeBytes: bytes.length } : null
  })
  const key = { userId: OWNER_ID, fileId: FILE_ID, faceId: FACE_ID_A }
  const cache = createPeopleThumbnailCache()
  const options = { box: GREEN_BOX, digest, version: 1 }
  const cold = await cache.get(key, options)
  assert.equal(await dominantColor(cold), 'green')
  assert.deepEqual(await cache.get(key, options), cold)
  assert.equal(state.reads, 0)
  state.etag = '"changed"'
  assert.deepEqual(await cache.get(key, options), cold)
  assert.deepEqual(await cache.get(key, { ...options, version: 2 }), cold)
  await assert.rejects(cache.get(key, { ...options, box: BLUE_BOX, version: 2 }))
  assert.equal(state.reads, 1, 'a new provider revision cannot reuse the previous canvas')
})

test('the published canvas survives cache expiry and renders once without reaching the source provider', async () => {
  const source = await quadrantPng()
  const state = await makeState(source)
  installStubs(state)
  stubS3(state)
  const bytes = await sharp(source).webp({ lossless: true }).toBuffer()
  const digest = frameDigest(bytes)
  state.frameDigests = [{ digest, timestampMs: 0 }]
  Reflect.set(prisma.aiCanonicalPreview, 'findFirst', async ({ where }: any) => {
    assert.equal(where.userId, OWNER_ID)
    assert.equal(where.fileId, FILE_ID)
    assert.equal(where.digest, digest)
    assert.equal(where.expiresAt, undefined)
    return { digest, bytes, sizeBytes: bytes.length, expiresAt: new Date(0) }
  })
  const args = { userId: OWNER_ID, faceId: FACE_ID_A }
  const crop = await productionCache().getForFace({ ...args, background: true })
  assert.equal(await dominantColor(crop), 'green')
  assert.deepEqual(await productionCache().getReadyForFace(args), crop)
  assert.deepEqual(await productionCache().getForFace(args), crop)
  assert.equal(state.reads + state.heads, 0)
  assert.equal(cropRenders, 1)
})

test('carried crop identity is served without a source decode and stale readers cannot mutate it', async () => {
  const source = await quadrantPng()
  const state = await makeState(source)
  installStubs(state)
  stubS3(state)
  const key = { userId: OWNER_ID, fileId: FILE_ID, faceId: FACE_ID_A }
  const input = { box: GREEN_BOX, digest: stateDigest, version: 1 }
  const oldSourceVersion = fixtureSourceVersion
  const cache = createPeopleThumbnailCache()
  const first = await cache.get(key, input)
  assert.equal(await dominantColor(first), 'green')
  assert.equal(state.reads, 1)
  const base = { ...state.file!, providerFileId: 'compressed' }
  const compressed = { ...base, compressedVersion: sourceVersion(base) }
  const newSourceVersion = resultSourceVersion(compressed)
  state.file = compressed
  state.sourceVersion = newSourceVersion
  const identity = {
    faceId: FACE_ID_A, userId: OWNER_ID, fileId: FILE_ID, profileId: faceProfileId,
    resultId: RESULT_ID, scopeEpoch: 0, version: 1, digest: stateDigest, box: GREEN_BOX,
  }
  const oldIdentity = cropIdentityKey({ ...identity, sourceVersion: oldSourceVersion, contentVersion: oldSourceVersion })
  const newIdentity = cropIdentityKey({ ...identity, sourceVersion: newSourceVersion, contentVersion: newSourceVersion })
  // Exactly what the locked publication does: relabel the identity, keep pixels and proof.
  await prisma.aiPeopleThumbnail.updateMany({
    where: { userId: OWNER_ID, profileId: faceProfileId, faceId: FACE_ID_A, identity: oldIdentity },
    data: { identity: newIdentity },
  })

  const reads = state.reads
  const heads = state.heads
  const renders = cropRenders
  const carried = await cache.get(key, { ...input, sourceVersion: newSourceVersion })
  assert.equal(await dominantColor(carried), 'green')
  assert.equal(state.reads, reads, 'carried crop is served without a provider read')
  assert.equal(state.heads, heads, 'carried crop is served without provider metadata')
  assert.equal(cropRenders, renders, 'carried crop is served without re-rendering')

  // A reader that observed the old identity must not delete or overwrite the carried row.
  state.faces = [
    { box: BLUE_BOX, frameIndex: 0 },
    { box: BLUE_BOX, frameIndex: 0 },
  ]
  let started: () => void = () => {}
  const downloading = new Promise<void>(resolve => { started = resolve })
  state.onGet = started
  const inFlight = cache.get(key, { box: BLUE_BOX, digest: stateDigest, version: 1, sourceVersion: newSourceVersion })
  await downloading
  state.onGet = undefined
  await prisma.aiPeopleThumbnail.updateMany({
    where: { userId: OWNER_ID, profileId: faceProfileId, faceId: FACE_ID_A, identity: newIdentity },
    data: { identity: 'carried-again' },
  })
  assert.equal(await dominantColor(await inFlight), 'blue')
  const stored = await prisma.aiPeopleThumbnail.findUnique({ where: { userId_profileId_faceId: { userId: OWNER_ID, profileId: faceProfileId, faceId: FACE_ID_A } } })
  assert.equal(stored.identity, 'carried-again', 'stale reader never deletes or overwrites the carried row')
  assert.equal(await dominantColor(Buffer.from(stored.image)), 'green', 'stored pixels are preserved')
})

test('absent-row render cannot insert a stale crop after replacement commits before write', async () => {
  const source = await quadrantPng()
  const state = await makeState(source)
  installStubs(state)
  stubS3(state)
  const cache = createPeopleThumbnailCache()
  const key = { userId: OWNER_ID, fileId: FILE_ID, faceId: FACE_ID_A }
  const input = { box: GREEN_BOX, digest: stateDigest, version: 1 }
  const originalTransaction = prisma.$transaction
  const originalFind = prisma.file.findFirst
  let replacePending = false
  const replaceCommitted = () => {
    replacePending = false
    state.file = { ...state.file!, providerFileId: 'replacement' }
  }
  Reflect.set(prisma, '$transaction', async (run: any, args?: any) => {
    if (replacePending) replaceCommitted()
    return await originalTransaction(run, args)
  })
  Reflect.set(prisma.file, 'findFirst', async (args: any) => {
    const file = await originalFind(args)
    if (replacePending) replaceCommitted()
    return file
  })
  state.onHead = () => {
    if (state.heads === 2) replacePending = true
  }
  try {
    await assert.rejects(cache.get(key, input), (error: any) => error.status === 404)
    assert.equal(state.reads, 1, 'old render reached persistence after the source read')
    const stored = await prisma.aiPeopleThumbnail.findUnique({
      where: { userId_profileId_faceId: { userId: OWNER_ID, profileId: faceProfileId, faceId: FACE_ID_A } },
    })
    assert.equal(stored, null, 'old render never inserts a stale crop after replacement')
  } finally {
    state.onHead = undefined
    Reflect.set(prisma, '$transaction', originalTransaction)
    Reflect.set(prisma.file, 'findFirst', originalFind)
  }
})

for (const changed of ['version', 'digest', 'box'] as const) test(`changed detection ${changed} rejects locked crop write despite matching identifiers`, async () => {
  const source = await quadrantPng()
  const state = await makeState(source)
  installStubs(state)
  stubS3(state, { delayMs: 10 })
  const cache = createPeopleThumbnailCache()
  const key = { userId: OWNER_ID, fileId: FILE_ID, faceId: FACE_ID_A }
  let mutated = false
  state.onGet = () => {
    if (mutated) return
    mutated = true
    if (changed === 'version') {
      state.jobUpdatedAt = new Date(state.jobUpdatedAt.getTime() + 1_000)
      state.peopleSourceVersion = state.jobUpdatedAt
    } else if (changed === 'digest') {
      state.frameDigests = [{ digest: 'f'.repeat(64), timestampMs: 0 }]
    } else {
      state.faces = [
        { box: [0.15, 0.15, 0.35, 0.35], frameIndex: 0 },
        { box: BLUE_BOX, frameIndex: 0 },
      ]
    }
  }
  await assert.rejects(
    cache.get(key, { box: GREEN_BOX, digest: stateDigest, version: 1 }),
    (error: any) => error.status === 404,
  )
  assert.ok(mutated)
  assert.equal(state.reads, 1, 'render reached locked persistence after detection metadata changed')
  const stored = await prisma.aiPeopleThumbnail.findUnique({
    where: { userId_profileId_faceId: { userId: OWNER_ID, profileId: faceProfileId, faceId: FACE_ID_A } },
  })
  assert.equal(stored, null, `changed ${changed} never persists a stale crop`)
})

afterEach(() => { mock.restore() })
