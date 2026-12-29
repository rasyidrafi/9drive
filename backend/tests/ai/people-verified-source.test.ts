import { afterEach, mock, onTestFinished, spyOn, test } from 'bun:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3'
import type { ConnectedAccount } from '@prisma/client'
import sharp from 'sharp'
import type { OwnedFile } from '../../src/modules/ai/people-thumbnail.js'
import type { PreviewDispatchOptions } from '../../src/modules/ai/still-preview-remote.js'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test',
  FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4),
  TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})

const { prisma } = require('../../src/config/prisma.js')
const { encryptText } = require('../../src/utils/crypto.js')
const {
  canVerifyPeopleSource,
  loadVerifiedPeopleSourceFrames,
}: typeof import('../../src/modules/ai/people-thumbnail.js') = require('../../src/modules/ai/people-thumbnail.js')
const { stageVerifiedPeopleSource }: typeof import('../../src/modules/ai/verified-people-source.js') =
  require('../../src/modules/ai/verified-people-source.js')
const { loadProfileCatalog, profiles }: typeof import('../../src/modules/ai/profile-catalog.js') =
  require('../../src/modules/ai/profile-catalog.js')

const encrypted = encryptText('fixture')
const OWNER_ID = '11111111-1111-4111-8111-111111111111'
const FILE_ID = '33333333-3333-4333-8333-333333333333'
const ACCOUNT_ID = '55555555-5555-4555-8555-555555555555'

function account(overrides: Partial<ConnectedAccount> = {}): ConnectedAccount {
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

function file(source: Buffer, overrides: Partial<OwnedFile> = {}): OwnedFile {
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
    galleryAt: new Date(),
    animationDelaysMs: null,
    mediaIndexedAt: null,
    mediaWidth: null,
    mediaHeight: null,
    uploadedAt: null,
    aiAutomationProcessedAt: null,
    localPlacement: false,
    providerMissing: false,
    originalSha256: null,
    originalSizeBytes: null,
    contentSha256: createHash('sha256').update(source).digest('hex'),
    pendingSha256: null,
    verifyAfter: null,
    compressedVersion: null,
    thumbnailPositionX: 0.5,
    thumbnailPositionY: 0.5,
    thumbnailOverrideVersion: null,
    thumbnailOverrideSource: null,
    createdAt: new Date(),
    updatedAt: new Date('2025-01-01T00:00:00.000Z'),
    deletedAt: null,
    connectedAccount: account(),
    ...overrides,
  }
}

function stubDatabase(sourceFile: OwnedFile) {
  const originalFileFind = Reflect.get(prisma.file, 'findFirst')
  const originalConfigFind = Reflect.get(prisma.s3StorageConfig, 'findFirstOrThrow')
  Reflect.set(prisma.file, 'findFirst', async ({ where }: { where: Record<string, unknown> }) => {
    assert.equal(where.id, FILE_ID)
    assert.equal(where.userId, OWNER_ID)
    assert.equal(where.status, 'active')
    return sourceFile
  })
  Reflect.set(prisma.s3StorageConfig, 'findFirstOrThrow', async ({ where }: { where: Record<string, unknown> }) => {
    assert.equal(where.connectedAccountId, ACCOUNT_ID)
    assert.equal(where.userId, OWNER_ID)
    return {
      accessKeyIdEncrypted: encrypted,
      secretAccessKeyEncrypted: encrypted,
      region: 'us-east-1',
      bucket: 'fixture',
    }
  })
  onTestFinished(() => {
    Reflect.set(prisma.file, 'findFirst', originalFileFind)
    Reflect.set(prisma.s3StorageConfig, 'findFirstOrThrow', originalConfigFind)
  })
}

function stubS3(source: Buffer, { etag, body, contentRange }: {
  etag?: string; body?: unknown; contentRange?: string
} = {}) {
  const commands: GetObjectCommand[] = []
  const send = spyOn(S3Client.prototype, 'send').mockImplementation(async (command: unknown) => {
    assert.ok(command instanceof GetObjectCommand)
    commands.push(command)
    return {
      $metadata: { httpStatusCode: 200 },
      ContentLength: source.length,
      ...(etag === undefined ? {} : { ETag: etag }),
      ...(contentRange === undefined ? {} : { ContentRange: contentRange }),
      Body: body ?? { transformToWebStream: () => new Response(Uint8Array.from(source)).body },
    } as never
  })
  return { commands, send }
}

async function pngFixture() {
  return await sharp({ create: { width: 80, height: 48, channels: 3, background: '#336699' } }).png().toBuffer()
}

function outputFrame() {
  return sharp({ create: { width: 32, height: 24, channels: 3, background: '#336699' } }).webp().toBuffer()
}

async function dispatchFrame(options: PreviewDispatchOptions, encoded: Buffer) {
  await writeFile(path.join(options.outputDir, 'frame.webp'), encoded, { mode: 0o600 })
  return { frames: [{ file: 'frame.webp', timestampMs: 0 }] }
}

async function stubDispatch(run: (options: PreviewDispatchOptions) => Promise<Record<string, unknown>>) {
  const platform = await import('../../src/modules/workers/dispatch.js')
  return spyOn(platform, 'dispatch').mockImplementation(async options => await run(options as PreviewDispatchOptions))
}

test('eligibility requires bounded S3 stills and a verified SHA-256', async () => {
  const source = await pngFixture()
  const eligible = file(source)
  assert.equal(canVerifyPeopleSource(eligible), true)
  assert.equal(canVerifyPeopleSource(file(source, { provider: 'google_drive' })), false)
  assert.equal(canVerifyPeopleSource(file(source, { contentSha256: 'bad' })), false)
  assert.equal(canVerifyPeopleSource(file(source, { sizeBytes: 16_777_217n })), false)
  assert.equal(canVerifyPeopleSource(file(source, { mimeType: 'video/mp4' })), false)
  assert.equal(canVerifyPeopleSource(file(source, { connectedAccount: account({ status: 'revoked' }) })), false)
})

test('a digest mismatch is rejected before the processing worker sees the source', async () => {
  const source = await pngFixture()
  await loadProfileCatalog()
  const profile = profiles().find(candidate => candidate.sampling === 'face-adaptive-v2')
  assert.ok(profile)
  const changed = Buffer.from(source)
  changed[changed.length - 1] = changed[changed.length - 1]! ^ 0xff
  const sourceFile = file(source)
  stubDatabase(sourceFile)
  const { commands } = stubS3(changed)
  let dispatches = 0
  const dispatch = await stubDispatch(async () => {
    dispatches++
    return { frames: [] }
  })
  await assert.rejects(
    loadVerifiedPeopleSourceFrames(sourceFile, { signal: new AbortController().signal, profileId: profile.id }),
    (error: any) => error.status === 502 && error.code === 'THUMBNAIL_UNAVAILABLE',
  )
  assert.equal(commands.length, 1)
  assert.equal(commands[0]?.input.Range, undefined)
  assert.equal(dispatches, 0)
  assert.equal(dispatch.mock.calls.length, 0)
})

test('missing ETag still stages only the complete digest-verified source', async () => {
  const source = await pngFixture()
  const sourceFile = file(source)
  stubDatabase(sourceFile)
  const { commands } = stubS3(source)
  const directory = await mkdtemp(path.join(tmpdir(), 'verified-people-source-'))
  onTestFinished(async () => { await rm(directory, { recursive: true, force: true }) })
  const destination = path.join(directory, 'input')
  await stageVerifiedPeopleSource(sourceFile, { destination, signal: new AbortController().signal })
  assert.deepEqual(await readFile(destination), source)
  assert.equal((await stat(destination)).mode & 0o777, 0o600)
  assert.equal(commands.length, 1)
  assert.equal(commands[0]?.input.Range, undefined)
})

test('verified S3 bytes are staged once for the exact profile and bypass worker sourceRef', async () => {
  await loadProfileCatalog()
  const source = await pngFixture()
  const sourceFile = file(source)
  stubDatabase(sourceFile)
  const { commands } = stubS3(source, { etag: '""', contentRange: '' })
  const encoded = await outputFrame()
  const profile = profiles().find(candidate => candidate.modelId === 'opencv-zoo/yunet-sface')
  assert.ok(profile)
  let authorized = 0
  const calls: PreviewDispatchOptions[] = []
  await stubDispatch(async options => {
    calls.push(options)
    assert.deepEqual(await readFile(options.input), source)
    assert.equal(options.sourceRef, undefined)
    assert.equal(options.rangeSource, undefined)
    assert.equal(options.params.inputMode, 'full')
    assert.equal(options.params.edge, 1536)
    assert.equal(options.params.singleFrame, true)
    assert.equal(await options.check?.(), true)
    return await dispatchFrame(options, encoded)
  })
  const frames = await loadVerifiedPeopleSourceFrames(sourceFile, {
    signal: new AbortController().signal,
    profileId: profile.id,
    authorize: async () => {
      authorized++
      return true
    },
  })
  assert.equal(frames.length, 1)
  assert.equal(commands.length, 1)
  assert.equal(commands[0]?.input.Range, undefined)
  assert.equal(calls.length, 1)
  assert.ok(authorized >= 3)
})

test('authorization failure prevents source access', async () => {
  const source = await pngFixture()
  const sourceFile = file(source)
  stubDatabase(sourceFile)
  const { commands } = stubS3(source)
  await stubDispatch(async () => ({ frames: [] }))
  await assert.rejects(
    loadVerifiedPeopleSourceFrames(sourceFile, {
      signal: new AbortController().signal,
      authorize: async () => false,
    }),
    (error: any) => error.status === 404,
  )
  assert.equal(commands.length, 0)
})

test('an exclusive-open failure does not remove a pre-existing destination', async () => {
  const source = await pngFixture()
  const sourceFile = file(source)
  stubDatabase(sourceFile)
  stubS3(source)
  const directory = await mkdtemp(path.join(tmpdir(), 'verified-people-source-'))
  onTestFinished(async () => { await rm(directory, { recursive: true, force: true }) })
  const destination = path.join(directory, 'input')
  const sentinel = Buffer.from('existing private stage')
  await writeFile(destination, sentinel, { mode: 0o600 })
  await assert.rejects(
    stageVerifiedPeopleSource(sourceFile, { destination, signal: new AbortController().signal }),
    (error: any) => error.status === 502,
  )
  assert.deepEqual(await readFile(destination), sentinel)
})

test('abort destroys a stalled source body and removes only its partial destination', async () => {
  const source = await pngFixture()
  const sourceFile = file(source)
  stubDatabase(sourceFile)
  let markReadStarted: () => void = () => undefined
  const readStarted = new Promise<void>(resolve => { markReadStarted = resolve })
  const body = new Readable({ read: markReadStarted })
  stubS3(source, { body })
  const directory = await mkdtemp(path.join(tmpdir(), 'verified-people-source-'))
  onTestFinished(async () => { await rm(directory, { recursive: true, force: true }) })
  const destination = path.join(directory, 'input')
  const controller = new AbortController()
  const pending = stageVerifiedPeopleSource(sourceFile, { destination, signal: controller.signal })
  await readStarted
  controller.abort()
  await assert.rejects(pending, (error: any) => error.status === 502)
  assert.equal(body.destroyed, true)
  await assert.rejects(stat(destination), { code: 'ENOENT' })
})

afterEach(() => { mock.restore() })
