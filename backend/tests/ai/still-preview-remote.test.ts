import { afterEach, mock, onTestFinished, spyOn, test } from 'bun:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { Readable } from 'node:stream'
import { sourceVersion } from '../../src/modules/media/version.js'
import { lstat, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { S3Client } from '@aws-sdk/client-s3'
import type { ConnectedAccount } from '@prisma/client'
import sharp from 'sharp'
import type { FileWithAccount } from '../../src/modules/ai/still-preview-source.js'
import type {
  PreviewDispatch,
  PreviewDispatchOptions,
} from '../../src/modules/ai/still-preview-remote.js'

// Isolated fixtures only: env is set before any app module is required and
// Prisma/S3 are stubbed. Remote workspaces are private temp directories.

Object.assign(process.env, {
  VIDEO_FACE_ANALYSIS_ENABLED: 'true',
  DATABASE_URL: 'mysql://test:test@localhost/test',
  FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4),
  TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})
delete process.env.RENDITION_ROOT

const { prisma } = require('../../src/config/prisma.js')
const { encryptText } = require('../../src/utils/crypto.js')
const { createVisualFrames }: typeof import('../../src/modules/ai/still-preview.js') =
  require('../../src/modules/ai/still-preview.js')
const { execute }: typeof import('../../src/modules/ai/preview-remote-engine.js') =
  require('../../src/modules/ai/preview-remote-engine.js')

const encrypted = encryptText('fixture')
const OWNER_ID = '11111111-1111-4111-8111-111111111111'
const FILE_ID = '33333333-3333-4333-8333-333333333333'
const ACCOUNT_ID = '55555555-5555-4555-8555-555555555555'
const MAX_PREVIEW_BYTES = 2 * 1024 * 1024

type FileOverrides = Partial<FileWithAccount>

async function tempDir() {
  const dir = await mkdtemp(path.join(tmpdir(), 'preview-remote-'))
  onTestFinished(async () => { await rm(dir, { recursive: true, force: true }) })
  return dir
}

async function pngFixture(width = 64, height = 32, background = '#336699') {
  return await sharp({ create: { width, height, channels: 3, background } }).png().toBuffer()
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

function makeFile(source: Buffer, overrides: FileOverrides = {}): FileWithAccount {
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
    originalSha256: null,
    originalSizeBytes: null,
    contentSha256: null,
    pendingSha256: null,
    verifyAfter: null,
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

function stubFileLookup(read: () => FileWithAccount | null) {
  const original = Reflect.get(prisma.file, 'findFirst')
  Reflect.set(prisma.file, 'findFirst', async ({ where }: any) => {
    assert.equal(where.id, FILE_ID)
    assert.equal(where.userId, OWNER_ID)
    assert.equal(where.status, 'active')
    return read()
  })
  onTestFinished(() => Reflect.set(prisma.file, 'findFirst', original))
}

function stubS3Config() {
  const original = Reflect.get(prisma.s3StorageConfig, 'findFirstOrThrow')
  Reflect.set(prisma.s3StorageConfig, 'findFirstOrThrow', async () => ({
    accessKeyIdEncrypted: encrypted,
    secretAccessKeyEncrypted: encrypted,
    region: 'us-east-1',
    bucket: 'fixture',
  }))
  onTestFinished(() => Reflect.set(prisma.s3StorageConfig, 'findFirstOrThrow', original))
}

function stubS3Body(source: Buffer) {
  return spyOn(S3Client.prototype, 'send').mockImplementation(async () => ({
    Body: { transformToWebStream: () => new Response(Uint8Array.from(source)).body },
  }))
}

function localStage(source: Buffer) {
  return async (
    _file: FileWithAccount,
    options: { destination: string; signal: AbortSignal },
  ): Promise<void> => {
    await writeFile(options.destination, source, { signal: options.signal, mode: 0o600 })
  }
}

test('remote ai.preview sends originals only to the dedicated processing task and verifies outputs', async () => {
  const source = await pngFixture()
  const file = makeFile(source)
  stubFileLookup(() => file)
  const calls: PreviewDispatchOptions[] = []
  const dispatch: PreviewDispatch = async (options) => {
    calls.push(options)
    assert.equal(options.task, 'ai.preview')
    assert.ok(path.isAbsolute(options.input))
    assert.ok(path.isAbsolute(options.outputDir))
    assert.equal((await lstat(options.input)).size, source.length)
    assert.equal((await lstat(options.outputDir)).mode & 0o077, 0)
    return await execute({
      task: options.task,
      input: options.input,
      outputDir: options.outputDir,
      params: options.params,
      signal: options.signal,
    })
  }
  const frames = await createVisualFrames({
    file,
    task: 'image.ocr',
    edge: 1536,
    signal: new AbortController().signal,
    dispatch,
    stage: localStage(source),
  })
  assert.equal(frames.length, 1)
  const metadata = await sharp(frames[0].encoded).metadata()
  assert.equal(metadata.format, 'webp')
  assert.equal(metadata.width, 64)
  assert.equal(metadata.height, 32)
  assert.equal(calls.length, 1)
  const call = calls[0]
  assert.ok(call !== undefined)
  assert.equal(call.task, 'ai.preview')
  assert.notEqual(call.task, 'image.ocr')
  assert.equal(call.params.mediaTask, 'image.ocr')
  assert.equal(call.params.mimeType, 'image/png')
  assert.equal(call.params.edge, 1536)
  assert.equal(call.params.singleFrame, false)
  const priority = call.priority
  assert.ok(typeof priority === 'number' && priority >= 0 && priority <= 4)
  const check = call.check
  assert.ok(check !== undefined)
  assert.equal(await check(), true)
  await assert.rejects(lstat(call.input), { code: 'ENOENT' })
})

test('metadata changes during preview dispatch do not invalidate the authorized content', async () => {
  const source = await pngFixture()
  const file = makeFile(source)
  let current = file
  stubFileLookup(() => current)
  const frames = await createVisualFrames({
    file,
    task: 'image.ocr',
    edge: 1536,
    signal: new AbortController().signal,
    stage: localStage(source),
    dispatch: async options => {
      current = { ...file, name: 'renamed.png', updatedAt: new Date(file.updatedAt.getTime() + 5_000) }
      assert.equal(await options.check?.(), true, 'same content remains authorized through dispatch')
      const result = await execute({ task: options.task, input: options.input, outputDir: options.outputDir,
        params: options.params, signal: options.signal })
      current = { ...current, updatedAt: new Date(current.updatedAt.getTime() + 5_000) }
      return result
    },
  })
  assert.equal(frames.length, 1)
})

test('dispatch failure does not fall back to local preview generation', async () => {
  const source = await pngFixture()
  const file = makeFile(source)
  stubFileLookup(() => file)
  let dispatches = 0
  await assert.rejects(createVisualFrames({
    file,
    task: 'image.ocr',
    edge: 1536,
    signal: new AbortController().signal,
    dispatch: async () => { dispatches += 1; throw new Error('worker unavailable') },
    stage: localStage(source),
  }))
  assert.equal(dispatches, 1)
})

test('rejects videos above the preview size limit before staging', async () => {
  const file = makeFile(Buffer.from('fixture'), {
    mimeType: 'video/mp4',
    sizeBytes: 10n * 1024n * 1024n * 1024n + 1n,
  })
  let staged = false
  await assert.rejects(createVisualFrames({
    file,
    task: 'face.analysis',
    edge: 384,
    signal: new AbortController().signal,
    stage: async () => { staged = true },
  }))
  assert.equal(staged, false)
})

test('range inputs reject oversized video before reading', async () => {
  let reads = 0
  const rangeInput = {
    size: 10 * 1024 * 1024 * 1024 + 1,
    read: async () => { reads++; return Buffer.alloc(0) },
  }
  await assert.rejects(execute({
    task: 'ai.preview', input: '', outputDir: tmpdir(),
    params: { mediaTask: 'face.analysis', mimeType: 'video/mp4', edge: 384 },
    signal: new AbortController().signal, rangeInput,
  }))
  assert.equal(reads, 0)
})

test('fails closed when access is stale before dispatch or revoked after output', async () => {
  const source = await pngFixture()
  const file = makeFile(source)
  const state = { row: null as FileWithAccount | null }
  stubFileLookup(() => state.row)
  let dispatches = 0
  let stages = 0
  const dispatch: PreviewDispatch = async (options) => {
    dispatches += 1
    return await execute({
      task: options.task,
      input: options.input,
      outputDir: options.outputDir,
      params: options.params,
      signal: options.signal,
    })
  }
  const stage = async (target: FileWithAccount, options: { destination: string; signal: AbortSignal }) => {
    stages += 1
    await localStage(source)(target, options)
  }
  await assert.rejects(
    createVisualFrames({
      file,
      task: 'image.ocr',
      edge: 1536,
      signal: new AbortController().signal,
      dispatch,
      stage,
    }),
    (error: any) => error.status === 502 && error.code === 'THUMBNAIL_UNAVAILABLE',
  )
  assert.equal(dispatches, 0)
  assert.equal(stages, 0)

  state.row = file
  const changed = makeFile(source, { checksum: 'replacement' })
  dispatches = 0
  stages = 0
  const dispatchThenRevoke: PreviewDispatch = async (options) => {
    dispatches += 1
    const result = await execute({
      task: options.task,
      input: options.input,
      outputDir: options.outputDir,
      params: options.params,
      signal: options.signal,
    })
    state.row = changed
    return result
  }
  await assert.rejects(
    createVisualFrames({
      file,
      task: 'image.ocr',
      edge: 1536,
      signal: new AbortController().signal,
      dispatch: dispatchThenRevoke,
      stage,
    }),
    (error: any) => error.status === 502 && error.code === 'THUMBNAIL_UNAVAILABLE',
  )
  assert.equal(dispatches, 1)
  assert.equal(stages, 1)
})

test('external-only failure does not fall back to built-in decoding', async () => {
  const source = await pngFixture()
  const file = makeFile(source)
  stubFileLookup(() => file)
  stubS3Config()
  const send = stubS3Body(source)
  const dispatch: PreviewDispatch = async () => {
    throw new Error('External worker unavailable')
  }
  await assert.rejects(
    createVisualFrames({
      file,
      task: 'image.ocr',
      edge: 1536,
      signal: new AbortController().signal,
      dispatch,
      stage: localStage(source),
    }),
    (error: any) => error.status === 502 && error.code === 'THUMBNAIL_UNAVAILABLE',
  )
  assert.equal(send.mock.calls.length, 0)
})

test('rejects malformed, unsafe, oversized, excessive and unordered remote artifacts', async () => {
  const source = await pngFixture()
  const valid = await sharp(source)
    .resize(384, 384, { fit: 'inside', withoutEnlargement: true })
    .webp({ quality: 75 })
    .toBuffer()
  let current = makeFile(source)
  stubFileLookup(() => current)
  const cases: Array<{
    file?: Partial<FileWithAccount>
    result: Record<string, unknown>
    write?: (outputDir: string) => Promise<void>
  }> = [
    {
      result: { frames: [{ file: 'bad.webp', timestampMs: 0 }] },
      write: async (outputDir) => { await writeFile(path.join(outputDir, 'bad.webp'), Buffer.from('not-webp')) },
    },
    {
      result: { frames: [{ file: '../escape.webp', timestampMs: 0 }] },
    },
    {
      result: { frames: [{ file: 'large.webp', timestampMs: 0 }] },
      write: async (outputDir) => {
        const large = Buffer.alloc(MAX_PREVIEW_BYTES + 1)
        await writeFile(path.join(outputDir, 'large.webp'), large)
      },
    },
    {
      result: {
        frames: [
          { file: 'frame-0.webp', timestampMs: 0 },
          { file: 'frame-1.webp', timestampMs: 1 },
        ],
      },
    },
    {
      result: {
        frames: [
          { file: 'first.webp', timestampMs: 100 },
          { file: 'second.webp', timestampMs: 50 },
        ],
      },
      file: { mimeType: 'image/webp' },
      write: async (outputDir) => {
        await writeFile(path.join(outputDir, 'first.webp'), valid)
        await writeFile(path.join(outputDir, 'second.webp'), valid)
      },
    },
  ]
  for (const entry of cases) {
    current = makeFile(source, entry.file ?? {})
    await assert.rejects(
      createVisualFrames({
        file: current,
        task: 'image.ocr',
        edge: 1536,
        signal: new AbortController().signal,
        dispatch: async (options) => {
          if (entry.write !== undefined) await entry.write(options.outputDir)
          return entry.result
        },
        stage: localStage(source),
      }),
      (error: any) => error.status === 502 && error.code === 'THUMBNAIL_UNAVAILABLE',
    )
  }
})


test('compressed face previews stage only bytes matching the published SHA-256', async () => {
  const source = Buffer.from('synthetic compressed video')
  const file = makeFile(source, { mimeType: 'video/webm', contentSha256: createHash('sha256').update(source).digest('hex') })
  file.compressedVersion = sourceVersion(file)
  stubFileLookup(() => file)
  stubS3Config()
  let body = source
  spyOn(S3Client.prototype, 'send').mockImplementation(async () => ({
    Body: Readable.from([body]), ContentLength: body.length, $metadata: { httpStatusCode: 200 },
  }))
  let dispatched = 0
  const preview = () => createVisualFrames({ file, task: 'face.analysis', edge: 1536,
    signal: new AbortController().signal, dispatch: async options => {
      assert.equal(options.sourceRef, undefined)
      assert.deepEqual(await readFile(options.input), source)
      dispatched++
      throw new Error('stop after inspecting verified input')
    } })
  await assert.rejects(preview())
  assert.equal(dispatched, 1)
  body = Buffer.alloc(source.length)
  await assert.rejects(preview())
  assert.equal(dispatched, 1)
})

test('large video dispatch proxies only requested provider bytes and removes scratch', async () => {
  const size = 10 * 1024 ** 3
  const file = makeFile(Buffer.from('video'), { mimeType: 'video/mp4', sizeBytes: BigInt(size) })
  stubFileLookup(() => file)
  stubS3Config()
  let fetched = 0
  spyOn(S3Client.prototype, 'send').mockImplementation(async (command: any) => {
    assert.equal(command.input.Range, 'bytes=2-5')
    fetched++
    return {
      $metadata: { httpStatusCode: 206 }, ContentLength: 4, ContentRange: `bytes 2-5/${size}`, ETag: '"first"',
      Body: { transformToWebStream: () => new Response('part').body },
    }
  })
  let scratch = ''
  const output = await sharp(await pngFixture()).webp().toBuffer()
  const frames = await createVisualFrames({
    file, task: 'face.analysis', edge: 1536, signal: new AbortController().signal,
    stage: async () => assert.fail('whole video must not be staged'),
    dispatch: async options => {
      scratch = options.outputDir
      assert.equal(options.params.inputMode, 'range')
      assert.ok(options.rangeSource)
      await assert.rejects(lstat(options.input), { code: 'ENOENT' })
      const bytes = await options.rangeSource.read({ start: 2, end: 5, total: size, signal: options.signal })
      assert.equal(bytes.toString(), 'part')
      await writeFile(path.join(scratch, 'frame.webp'), output)
      return { adaptiveFace: true, frames: [{ file: 'frame.webp', timestampMs: 0 }] }
    },
  })
  assert.equal(fetched, 1)
  assert.deepEqual(frames[0].encoded, output)
  await assert.rejects(lstat(scratch), { code: 'ENOENT' })
})

test('adaptive face preview opts into the versioned engine contract and rejects an older engine', async () => {
  const source = await pngFixture()
  const file = makeFile(source)
  stubFileLookup(() => file)
  let dispatches = 0
  const frames = await createVisualFrames({
    file,
    task: 'face.analysis',
    edge: 1536,
    adaptiveFace: true,
    signal: new AbortController().signal,
    stage: localStage(source),
    dispatch: async options => {
      dispatches++
      assert.equal(options.params.adaptiveFace, true)
      return await execute({
        task: options.task,
        input: options.input,
        outputDir: options.outputDir,
        params: options.params,
        signal: options.signal,
      })
    },
  })
  assert.equal(frames.length, 1, 'a still image keeps the single-frame path')
  assert.equal(dispatches, 1)

  await assert.rejects(createVisualFrames({
    file,
    task: 'face.analysis',
    edge: 1536,
    adaptiveFace: true,
    signal: new AbortController().signal,
    stage: localStage(source),
    dispatch: async options => {
      const params = { ...options.params }
      delete params.adaptiveFace
      return await execute({
        task: options.task,
        input: options.input,
        outputDir: options.outputDir,
        params,
        signal: options.signal,
      })
    },
  }), (error: any) => error.status === 502 && error.code === 'THUMBNAIL_UNAVAILABLE')

  await assert.rejects(createVisualFrames({
    file,
    task: 'image.ocr',
    edge: 1536,
    adaptiveFace: true,
    signal: new AbortController().signal,
    stage: localStage(source),
  }), (error: any) => error.code === 'THUMBNAIL_UNSUPPORTED')
})

test('adaptive face result validation permits more than the v1 four-frame ceiling', async () => {
  const source = await pngFixture()
  const file = makeFile(source, { mimeType: 'image/webp' })
  const encoded = await sharp(source).webp().toBuffer()
  stubFileLookup(() => file)
  const frames = await createVisualFrames({
    file,
    task: 'face.analysis',
    edge: 1536,
    adaptiveFace: true,
    signal: new AbortController().signal,
    stage: localStage(source),
    dispatch: async options => {
      const selected = Array.from({ length: 5 }, (_unused, index) => ({
        file: `face-${index}.webp`, timestampMs: index,
      }))
      for (const entry of selected) await writeFile(path.join(options.outputDir, entry.file), encoded)
      return { adaptiveFace: true, reachableDisplays: 5, frames: selected }
    },
  })
  assert.equal(frames.length, 5)

  await assert.rejects(createVisualFrames({
    file,
    task: 'face.analysis',
    edge: 1536,
    adaptiveFace: true,
    signal: new AbortController().signal,
    stage: localStage(source),
    dispatch: async options => {
      const selected = Array.from({ length: 6 }, (_unused, index) => ({
        file: `short-overcount-${index}.webp`, timestampMs: index,
      }))
      for (const entry of selected) await writeFile(path.join(options.outputDir, entry.file), encoded)
      return { adaptiveFace: true, reachableDisplays: 5, frames: selected }
    },
  }), (error: any) => error.status === 502 && error.code === 'THUMBNAIL_UNAVAILABLE')

  await assert.rejects(createVisualFrames({
    file,
    task: 'face.analysis',
    edge: 1536,
    adaptiveFace: true,
    signal: new AbortController().signal,
    stage: localStage(source),
    dispatch: async options => {
      const selected = Array.from({ length: 9 }, (_unused, index) => ({
        file: `long-${index}.webp`, timestampMs: index,
      }))
      for (const entry of selected) await writeFile(path.join(options.outputDir, entry.file), encoded)
      return { adaptiveFace: true, reachableDisplays: 13, frames: selected }
    },
  }), (error: any) => error.status === 502 && error.code === 'THUMBNAIL_UNAVAILABLE')
})

afterEach(() => { mock.restore() })
