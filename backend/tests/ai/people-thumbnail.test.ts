import { afterEach, beforeEach, mock, onTestFinished, spyOn, test } from 'bun:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import type { ConnectedAccount } from '@prisma/client'
import { HeadObjectCommand, S3Client } from '@aws-sdk/client-s3'
import sharp from 'sharp'
import type { FileWithAccount } from '../../src/modules/ai/still-preview-source.js'
import { installPeopleEngineDispatch } from './people-engine-dispatch-fixture.js'

// Isolated fixtures only: env is set before any app module is required and
// Prisma/S3 are stubbed. Remote engines use private temporary scratch files.

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})

beforeEach(async () => { await installPeopleEngineDispatch() })
const { prisma } = require('../../src/config/prisma.js')
Reflect.set(prisma.workerPolicy, 'findUnique', async () => null)
const { encryptText } = require('../../src/utils/crypto.js')
const { faceThumbnail: renderFace }: typeof import('../../src/modules/ai/people-thumbnail.js') =
  require('../../src/modules/ai/people-thumbnail.js')
const { frameDigest }: typeof import('../../src/modules/ai/input-rendition.js') = require('../../src/modules/ai/input-rendition.js')
let fixtureSource: Buffer
async function faceThumbnail(owner: string, id: string, box: readonly number[]) {
  const digest = await sharp(fixtureSource).autoOrient().resize(1536, 1536, { fit: 'inside', withoutEnlargement: true })
    .webp({ quality: 75 }).toBuffer().then(frameDigest, () => 'invalid')
  return renderFace({ userId: owner, fileId: id }, { box, digest })
}

const encrypted = encryptText('fixture')
const OWNER_ID = '11111111-1111-4111-8111-111111111111'
const FILE_ID = '33333333-3333-4333-8333-333333333333'
const ACCOUNT_ID = '55555555-5555-4555-8555-555555555555'

function makeConnectedAccount(overrides: Partial<ConnectedAccount> = {}): ConnectedAccount {
  return {
    id: ACCOUNT_ID, userId: OWNER_ID, providerConfigId: 'config', provider: 's3',
    providerAccountId: 'provider-account', email: 'owner@example.test', displayName: null,
    avatarUrl: null, accessTokenEncrypted: encrypted, refreshTokenEncrypted: encrypted,
    tokenExpiresAt: new Date(Date.now() + 3_600_000), scopes: [], status: 'connected',
    lastError: null, createdAt: new Date(), updatedAt: new Date(), ...overrides,
  }
}

function makeFile(overrides: Partial<FileWithAccount> = {}): FileWithAccount {
  return {
    id: FILE_ID, userId: OWNER_ID, connectedAccountId: ACCOUNT_ID, folderId: null,
    provider: 's3', providerFileId: 'provider-file-1', name: 'fixture-secret-name.png',
    mimeType: 'image/png', sizeBytes: 10n, checksum: null, status: 'active',
    starred: false, capturedAt: null, galleryAt: new Date(), animationDelaysMs: null, mediaIndexedAt: null,
    mediaWidth: null, mediaHeight: null,
    uploadedAt: null, aiAutomationProcessedAt: null, localPlacement: false, providerMissing: false,
    originalSha256: null, originalSizeBytes: null, contentSha256: null,
    pendingSha256: null, verifyAfter: null,
    compressedVersion: null, thumbnailPositionX: 0.5, thumbnailPositionY: 0.5,
    thumbnailOverrideVersion: null, thumbnailOverrideSource: null,
    createdAt: new Date(), updatedAt: new Date('2025-01-01T00:00:00.000Z'), deletedAt: null,
    connectedAccount: makeConnectedAccount(), ...overrides,
  }
}

// Solid-color quadrants: top-left red, top-right green, bottom-left blue,
// bottom-right yellow. Lets crop tests assert which region was selected.
async function quadrantPng(width = 800, height = 400) {
  const halfW = width / 2
  const halfH = height / 2
  const tile = (background: string, w: number, h: number) =>
    sharp({ create: { width: w, height: h, channels: 3, background } }).png().toBuffer()
  const [tl, tr, bl, br] = await Promise.all([
    tile('red', halfW, halfH), tile('green', width - halfW, halfH),
    tile('blue', halfW, height - halfH), tile('yellow', width - halfW, height - halfH),
  ])
  return sharp({ create: { width, height, channels: 3, background: 'black' } })
    .composite([
      { input: tl, left: 0, top: 0 },
      { input: tr, left: halfW, top: 0 },
      { input: bl, left: 0, top: halfH },
      { input: br, left: halfW, top: halfH },
    ])
    .png().toBuffer()
}

async function solidPng(width: number, height: number, background = 'red') {
  return sharp({ create: { width, height, channels: 3, background } })
    .withExif({ IFD2: { DateTimeOriginal: '2024:01:01 00:00:00' } })
    .png().toBuffer()
}

function stubFileSequence(rows: any[]) {
  Reflect.set(prisma.aiCanonicalPreview, 'findFirst', async () => null)
  let load = 0
  let ownedLoads = 0
  Reflect.set(prisma.file, 'findFirst', async ({ where }: any) => {
    load += 1
    // Ownership/active filtering is part of the query, never caller-trusted.
    assert.equal(where.userId, OWNER_ID)
    assert.equal(where.status, 'active')
    if (where.id !== FILE_ID) return null
    // Preview checks and dispatch checks see the original; the final owned-file
    // revalidation observes the replacement after processing completes.
    if ('deletedAt' in where) return rows[0]
    ownedLoads += 1
    return rows[rows.length > 1 && ownedLoads >= 4 ? 1 : 0]
  })
  Reflect.set(prisma.s3StorageConfig, 'findFirstOrThrow', async () => ({
    accessKeyIdEncrypted: encrypted, secretAccessKeyEncrypted: encrypted, region: 'us-east-1', bucket: 'fixture',
  }))
  return () => load
}

function stubS3(source: Buffer | (() => Buffer)) {
  fixtureSource = typeof source === 'function' ? source() : source
  return spyOn(S3Client.prototype, 'send').mockImplementation(async (command: unknown) => {
    const bytes = typeof source === 'function' ? source() : source
    if (command instanceof HeadObjectCommand) return {
      $metadata: { httpStatusCode: 200 }, ETag: '"fixture-etag"', ContentLength: bytes.length,
    }
    return { $metadata: { httpStatusCode: 200 }, Body: Uint8Array.from(bytes) }
  })
}

async function dominantColor(buffer: Buffer): Promise<string> {
  const { data, info } = await sharp(buffer).resize(1, 1).raw().toBuffer({ resolveWithObject: true })
  const [r, g, b] = [data[0], data[1], data[2]]
  if (r > 150 && g < 110 && b < 110) return 'red'
  if (g > 120 && r < 110 && b < 110) return 'green'
  if (b > 120 && r < 110 && g < 110) return 'blue'
  if (r > 150 && g > 150 && b < 110) return 'yellow'
  return `rgb(${r},${g},${b})`
}

const BOX = [0.4, 0.4, 0.6, 0.6] as const

test('crops the boxed face with headroom as a bounded metadata-free WebP, no disk cache', async () => {
  const source = await solidPng(800, 400)
  const file = makeFile({ sizeBytes: BigInt(source.length) })
  const loads = stubFileSequence([file])
  stubS3(source)
  const out = await faceThumbnail(OWNER_ID, FILE_ID, [...BOX])
  assert.ok(Buffer.isBuffer(out))
  const metadata = await sharp(out).metadata()
  assert.equal(metadata.format, 'webp')
  assert.ok(metadata.width! <= 192 && metadata.height! <= 192, `${metadata.width}x${metadata.height}`)
  assert.ok(metadata.width! > 100 && metadata.height! > 100, 'face crop should not shrink to a sliver')
  assert.deepEqual([metadata.exif, metadata.xmp, metadata.icc], [undefined, undefined, undefined])
  assert.ok(!String(out).includes('fixture-secret-name'))
  assert.ok(!String(out).includes('provider-file-1'))
  assert.ok(loads() >= 2, 'file re-validated after rendering')
})

test('selects the face region, not the whole frame', async () => {
  const source = await quadrantPng()
  stubFileSequence([makeFile({ sizeBytes: BigInt(source.length) })])
  stubS3(source)
  // A small face entirely inside the green (top-right) quadrant.
  const green = await faceThumbnail(OWNER_ID, FILE_ID, [0.6, 0.1, 0.8, 0.45])
  assert.equal(await dominantColor(green), 'green')
  // A small face entirely inside the blue (bottom-left) quadrant.
  const blue = await faceThumbnail(OWNER_ID, FILE_ID, [0.1, 0.6, 0.3, 0.95])
  assert.equal(await dominantColor(blue), 'blue')
})

test('faces at the frame edges are clamped inside the frame, never outside', async () => {
  const source = await quadrantPng()
  stubFileSequence([makeFile({ sizeBytes: BigInt(source.length) })])
  stubS3(source)
  // Face near the top-left corner (red) and near the bottom-right corner
  // (yellow), each fully inside its quadrant so the headroom stays there.
  assert.equal(await dominantColor(await faceThumbnail(OWNER_ID, FILE_ID, [0.02, 0.02, 0.2, 0.4])), 'red')
  assert.equal(await dominantColor(await faceThumbnail(OWNER_ID, FILE_ID, [0.8, 0.6, 0.98, 0.98])), 'yellow')
})

test('a face larger than the frame short edge falls back to the expanded box, still clamped', async () => {
  const source = await quadrantPng(400, 800)
  stubFileSequence([makeFile({ sizeBytes: BigInt(source.length) })])
  stubS3(source)
  // Full-width, tall face: square-with-headroom cannot fit the 400px width.
  const out = await faceThumbnail(OWNER_ID, FILE_ID, [0, 0.4, 1, 0.6])
  const metadata = await sharp(out).metadata()
  assert.equal(metadata.format, 'webp')
  assert.ok(metadata.width! <= 192 && metadata.height! <= 192)
  assert.ok(!String(out).includes('fixture-secret-name'))
})

test('invalid boxes are rejected before any database or provider access', async () => {
  const source = await solidPng(800, 400)
  const file = makeFile({ sizeBytes: BigInt(source.length) })
  const loads = stubFileSequence([file])
  const send = stubS3(source)
  const invalid: unknown[] = [
    [0.6, 0.4, 0.4, 0.6], // left >= right
    [0.4, 0.6, 0.6, 0.4], // top >= bottom
    [0.5, 0.5, 0.5, 0.9], // zero width
    [-0.1, 0.4, 0.6, 0.6], // below range
    [0.4, 0.4, 1.1, 0.6], // above range
    [0.4, 0.4, 0.6], // too short
    [0.4, 0.4, 0.6, 0.6, 0.9], // too long
    [Number.NaN, 0.4, 0.6, 0.6],
    [0.4, Number.POSITIVE_INFINITY, 0.6, 0.6],
    ['0.4', 0.4, 0.6, 0.6],
    null,
    undefined,
    '0.4,0.4,0.6,0.6',
  ]
  for (const box of invalid) {
    await assert.rejects(
      faceThumbnail(OWNER_ID, FILE_ID, box as readonly number[]),
      (error: any) => error.status === 400 && error.code === 'VALIDATION_ERROR',
      JSON.stringify(box),
    )
  }
  assert.equal(loads(), 0, 'validation happens before the database')
  assert.equal(send.mock.calls.length, 0, 'validation happens before the provider')
})

test('another owner\'s, missing, inactive or disconnected-account file fails closed without provider access', async () => {
  const source = await solidPng(800, 400)
  const send = stubS3(source)
  const cases: any[] = [
    makeFile({ userId: '77777777-7777-4777-8777-777777777777', sizeBytes: BigInt(source.length) }),
    makeFile({ status: 'deleted', sizeBytes: BigInt(source.length) }),
    makeFile({ deletedAt: new Date(), sizeBytes: BigInt(source.length) }),
    makeFile({ connectedAccount: makeConnectedAccount({ userId: '77777777-7777-4777-8777-777777777777' }), sizeBytes: BigInt(source.length) }),
    makeFile({ connectedAccount: makeConnectedAccount({ status: 'disconnected' }), sizeBytes: BigInt(source.length) }),
  ]
  for (const row of cases) {
    stubFileSequence([row])
    await assert.rejects(
      faceThumbnail(OWNER_ID, FILE_ID, [...BOX]),
      (error: any) => error.status === 404,
    )
  }
  stubFileSequence([null])
  await assert.rejects(faceThumbnail(OWNER_ID, FILE_ID, [...BOX]), (error: any) => error.status === 404)
  assert.equal(send.mock.calls.length, 0, 'provider must not be touched before ownership passes')
})

test('a file replaced or deleted during rendering fails closed and is never served', async () => {
  const source = await solidPng(800, 400)
  const file = makeFile({ sizeBytes: BigInt(source.length) })
  stubS3(source)
  const replaced = [
    makeFile({ providerFileId: 'provider-file-2', sizeBytes: BigInt(source.length) }),
    makeFile({ checksum: 'replacement', sizeBytes: BigInt(source.length) }),
    makeFile({ mimeType: 'image/jpeg', sizeBytes: BigInt(source.length) }),
    makeFile({ sizeBytes: BigInt(source.length + 1) }),
  ]
  for (const after of replaced) {
    stubFileSequence([file, after])
    await assert.rejects(faceThumbnail(OWNER_ID, FILE_ID, [...BOX]), (error: any) => error.status === 404)
  }
  stubFileSequence([file, null])
  await assert.rejects(faceThumbnail(OWNER_ID, FILE_ID, [...BOX]), (error: any) => error.status === 404)
  stubFileSequence([file, makeFile({ status: 'deleted', sizeBytes: BigInt(source.length) })])
  await assert.rejects(faceThumbnail(OWNER_ID, FILE_ID, [...BOX]), (error: any) => error.status === 404)
})

test('unsupported media and undecodable bytes map to generic errors without leaking source details', async () => {
  const source = await solidPng(800, 400)
  stubS3(source)
  stubFileSequence([makeFile({ mimeType: 'video/mp4', sizeBytes: BigInt(source.length) })])
  await assert.rejects(faceThumbnail(OWNER_ID, FILE_ID, [...BOX]), (error: any) => error.status === 404)
  stubFileSequence([makeFile({ mimeType: 'application/pdf', sizeBytes: BigInt(source.length) })])
  await assert.rejects(faceThumbnail(OWNER_ID, FILE_ID, [...BOX]), (error: any) => error.status === 404)

  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>')
  stubS3(svg)
  stubFileSequence([makeFile({ mimeType: 'image/png', sizeBytes: BigInt(svg.length) })])
  await assert.rejects(
    faceThumbnail(OWNER_ID, FILE_ID, [...BOX]),
    (error: any) => error.status === 502 && error.code === 'THUMBNAIL_UNAVAILABLE' && !String(error.message).includes('svg'),
  )
})

test('a face cannot be cropped from an unrelated frame', async () => {
  const source = await solidPng(800, 400)
  stubFileSequence([makeFile({ sizeBytes: BigInt(source.length) })])
  stubS3(source)
  await assert.rejects(renderFace({ userId: OWNER_ID, fileId: FILE_ID }, { box: BOX, digest: '0'.repeat(64) }), (error: any) => error.status === 404)
})

test('People reconstructs the exact non-opening WebP frame selected by the worker', async () => {
  const { createVisualFrames } = await import('../../src/modules/ai/still-preview.js')
  const raw = Buffer.concat(['red', 'blue'].map(color => Buffer.alloc(64 * 64 * 3,
    color === 'red' ? Buffer.from([255, 0, 0]) : Buffer.from([0, 0, 255]))))
  const source = await sharp(raw, { raw: { width: 64, height: 128, pageHeight: 64, channels: 3 } })
    .webp({ lossless: true, delay: [100, 100] }).toBuffer()
  const file = makeFile({ sizeBytes: BigInt(source.length), mimeType: 'image/webp' })
  stubFileSequence([file])
  stubS3(source)
  const frames = await createVisualFrames({
    file,
    task: 'face.analysis',
    edge: 1536,
    signal: new AbortController().signal,
  })
  assert.equal(frames.length, 2)
  const crop = await renderFace({ userId: OWNER_ID, fileId: FILE_ID }, { box: BOX, digest: frameDigest(frames[1].encoded) })
  assert.equal(await dominantColor(crop), 'blue')
})

test('People renders a selected video canvas, not the black opening or a stale digest', async () => {
  const previous = process.env.VIDEO_FACE_ANALYSIS_ENABLED
  process.env.VIDEO_FACE_ANALYSIS_ENABLED = 'true'
  onTestFinished(() => {
    if (previous === undefined) delete process.env.VIDEO_FACE_ANALYSIS_ENABLED
    else process.env.VIDEO_FACE_ANALYSIS_ENABLED = previous
  })
  const source = execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'color=red:s=96x64:r=8:d=3',
    '-vf', "drawbox=c=black:t=fill:enable='lt(t,0.5)'", '-c:v', 'mpeg4', '-g', '4',
    '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4', 'pipe:1'])
  const file = makeFile({ sizeBytes: BigInt(source.length), mimeType: 'video/mp4' })
  stubFileSequence([file])
  stubS3(source)
  const { createVisualFrames } = await import('../../src/modules/ai/still-preview.js')
  const [frame] = await createVisualFrames({ file, task: 'face.analysis', edge: 1536, signal: new AbortController().signal })
  assert.ok(frame.timestampMs >= 500)
  const key = { userId: OWNER_ID, fileId: FILE_ID }
  assert.equal(await dominantColor(await renderFace(key, { box: BOX, digest: frameDigest(frame.encoded) })), 'red')
  await assert.rejects(renderFace(key, { box: BOX, digest: '0'.repeat(64) }), { status: 404 })
})

test('does not enrich capture dates or write file metadata', async () => {
  const source = await solidPng(800, 400)
  stubFileSequence([makeFile({ sizeBytes: BigInt(source.length), mediaIndexedAt: null })])
  stubS3(source)
  const writeFile = mock(async () => ({ count: 1 }))
  const original = prisma.file.updateMany
  Reflect.set(prisma.file, 'updateMany', writeFile)
  onTestFinished(() => Reflect.set(prisma.file, 'updateMany', original))
  const out = await faceThumbnail(OWNER_ID, FILE_ID, [...BOX])
  assert.equal((await sharp(out).metadata()).format, 'webp')
  assert.equal(writeFile.mock.calls.length, 0)
})

afterEach(() => { mock.restore() })
