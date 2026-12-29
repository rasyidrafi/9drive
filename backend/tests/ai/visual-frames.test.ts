import { afterEach, mock, spyOn, test } from 'bun:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { writeFile } from 'node:fs/promises'
import { type GetObjectCommand, S3Client } from '@aws-sdk/client-s3'
import sharp from 'sharp'

Object.assign(process.env, {
  VIDEO_FACE_ANALYSIS_ENABLED: 'true',
  DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})
const { prisma } = require('../../src/config/prisma.js')
Reflect.set(prisma.workerPolicy, 'findUnique', async () => null)
const { encryptText } = require('../../src/utils/crypto.js')
const { createVisualFrames: createRemoteFrames } = require('../../src/modules/ai/still-preview.js') as typeof import('../../src/modules/ai/still-preview.js')
const { execute } = require('../../src/modules/ai/preview-remote-engine.js') as typeof import('../../src/modules/ai/preview-remote-engine.js')
const { sourceReader } = require('../../src/modules/ai/still-preview-source.js') as typeof import('../../src/modules/ai/still-preview-source.js')
const encrypted = encryptText('fixture')
Reflect.set(prisma.s3StorageConfig, 'findFirstOrThrow', async () => ({
  accessKeyIdEncrypted: encrypted, secretAccessKeyEncrypted: encrypted, region: 'us-east-1', bucket: 'fixture',
}))
const signal = new AbortController().signal
const sources = new WeakMap<object, Buffer>()
let currentFile: Parameters<typeof createRemoteFrames>[0]['file']
Reflect.set(prisma.file, 'findFirst', async () => currentFile)
function file(source: Buffer, mimeType: string) {
  const account = { id: 'account', userId: 'owner', status: 'connected' }
  const result = { id: 'file', userId: 'owner', connectedAccountId: account.id, connectedAccount: account,
    provider: 's3', providerFileId: 'fixture', status: 'active', deletedAt: null,
    updatedAt: new Date(0), sizeBytes: BigInt(source.length), mimeType, checksum: null, compressedVersion: null,
  } as Parameters<typeof createRemoteFrames>[0]['file']
  sources.set(result, source)
  return result
}
async function createVisualFrames(options: Parameters<typeof createRemoteFrames>[0]) {
  currentFile = options.file
  return await createRemoteFrames({ ...options,
    stage: async (_file, { destination }) => { await writeFile(destination, sources.get(options.file) ?? Buffer.alloc(0)) },
    dispatch: async ({ task, input, outputDir, params, signal }) => await execute({ task, input, outputDir, params, signal }),
  })
}
const body = (source: Buffer) => ({ transformToWebStream: () => new Response(Uint8Array.from(source)).body })

for (const format of ['gif', 'webp'] as const) {
  test(`${format}: deterministic chronological detailed frames, smart captions and cloud stills`, async () => {
    const width = 600, pageHeight = 64
    const levels = [0, 50, 120, 200, 50]
    const raw = Buffer.concat(levels.map(value => Buffer.alloc(width * pageHeight * 3, value)))
    const source = await sharp(raw, { raw: { width, height: pageHeight * levels.length, pageHeight, channels: 3 } })
      .toFormat(format, { delay: levels.map(() => 100), lossless: true }).toBuffer()
    spyOn(S3Client.prototype, 'send').mockImplementation(async () => ({ Body: body(source) }))
    const input = file(source, `image/${format}`)
    const faces = await createVisualFrames({ file: input, task: 'face.analysis', edge: 1536, signal })
    assert.deepEqual(faces, await createVisualFrames({ file: input, task: 'face.analysis', edge: 1536, signal }))
    const ocr = await createVisualFrames({ file: input, task: 'image.ocr', edge: 1536, signal })
    assert.deepEqual(ocr.map(frame => frame.timestampMs), [100, 200, 300])
    assert.equal(faces.length, 4)
    assert.deepEqual(faces.map(frame => frame.timestampMs), [0, 100, 200, 300])
    for (const [i, bytes] of faces.map(frame => frame.encoded).entries()) {
      const meta = await sharp(bytes).metadata()
      assert.equal(meta.width, width)
      assert.equal(meta.format, 'webp')
      assert.equal(meta.pages ?? 1, 1)
      const level = (await sharp(bytes).raw().toBuffer())[0]
      assert.ok(Math.abs(level - levels[i]) <= 3, `slot ${i}: ${level}`)
    }
    const caption = await createVisualFrames({ file: input, task: 'image.caption', edge: 384, signal })
    assert.equal(caption.length, 1)
    assert.deepEqual(caption, await createVisualFrames({ file: input, task: 'image.classification', edge: 384, signal, singleFrame: true }))
    assert.equal((await sharp(caption[0].encoded).metadata()).width, 384)
    assert.ok((await sharp(caption[0].encoded).raw().toBuffer())[0] > 30)
    assert.ok(caption[0].timestampMs >= 0 && caption[0].timestampMs < 500, `caption seeks to ${caption[0].timestampMs}ms`)
    for (const task of ['image.classification', 'image.embedding', 'image.object_detection']) {
      assert.equal((await createVisualFrames({ file: input, task, edge: 384, signal })).length, 3)
    }
  })
}

test('static WebP stays single; reject incorrect metadata, cancellation and non-face video before decoding', async () => {
  const source = await sharp({ create: { width: 10, height: 8, channels: 3, background: 'red' } }).webp().toBuffer()
  const send = spyOn(S3Client.prototype, 'send').mockImplementation(async () => ({ Body: body(source) }))
  const input = file(source, 'image/webp')
  await assert.rejects(createVisualFrames({ file: input, task: 'image.ocr', edge: 1536, signal: AbortSignal.abort() }))
  await assert.rejects(createVisualFrames({ file: file(source, 'video/mp4'), task: 'image.embedding', edge: 384, signal }))
  assert.equal(send.mock.calls.length, 0)
  await assert.rejects(createVisualFrames({ file: file(source, 'image/png'), task: 'image.ocr', edge: 1536, signal }))
  const wrongSize = { ...input, sizeBytes: 1n }
  sources.set(wrongSize, source)
  await assert.rejects(createVisualFrames({ file: wrongSize, task: 'image.ocr', edge: 1536, signal }))
  const output = await createVisualFrames({ file: input, task: 'image.ocr', edge: 1536, signal })
  assert.equal(output.length, 1)
  assert.deepEqual(output.map(frame => frame.timestampMs), [0])
  assert.equal((await sharp(output[0].encoded).metadata()).width, 10)
})

test('processing failure does not fall back to a local decoder', async () => {
  const source = await sharp({ create: { width: 10, height: 8, channels: 3, background: 'red' } }).webp().toBuffer()
  const input = file(source, 'image/webp')
  currentFile = input
  let dispatched = 0
  await assert.rejects(createRemoteFrames({
    file: input, task: 'image.ocr', edge: 1536, signal,
    stage: async (_file, { destination }) => { await writeFile(destination, source) },
    dispatch: async () => { dispatched++; throw new Error('worker unavailable') },
  }), { status: 502 })
  assert.equal(dispatched, 1)
})

test('video: bounded inclusive ranges, no ignored range fallback, reproducible face slots', async () => {
  const source = execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=512x288:r=8:d=4',
    '-c:v', 'mpeg4', '-q:v', '10', '-g', '4', '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4', 'pipe:1'])
  let status = 200
  const send = spyOn(S3Client.prototype, 'send').mockImplementation(async (command: GetObjectCommand) => {
    assert.equal(command.input.Range, `bytes=0-${source.length - 1}`)
    // An ignored range has no Content-Range. Some S3 providers use 200 even for an accurate range.
    return { Body: body(source), $metadata: { httpStatusCode: status },
      ...(status === 206 && { ContentRange: `bytes 0-${source.length - 1}/${source.length}` }) }
  })
  const render = () => createVisualFrames({ file: file(source, 'video/mp4'), task: 'face.analysis', edge: 1536, signal })
  const read = sourceReader({ file: file(source, 'video/mp4'), video: true })
  await assert.rejects(read({ start: 0, end: source.length - 1, total: source.length, signal }))
  assert.equal(send.mock.calls.length, 1)
  status = 206
  const frames = await render()
  assert.equal(frames.length, 8)
  assert.deepEqual(frames, await render())
  assert.ok(frames.every((frame, i) => frame.timestampMs >= 0 && (i === 0 || frame.timestampMs >= frames[i - 1].timestampMs)),
    `chronological: ${frames.map(frame => frame.timestampMs)}`)
  assert.equal((await sharp(frames[0].encoded).metadata()).width, 512, 'face sampling must not use the 384px poster limit')
})

test('live WebM samples beyond the black opening without decoding the unbounded timeline', async () => {
  const source = execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=192x128:r=24:d=8',
    '-vf', "drawbox=c=black:t=fill:enable='lt(t,1)'", '-c:v', 'libvpx-vp9', '-g', '24',
    '-live', '1', '-f', 'webm', 'pipe:1'])
  assert.equal(execFileSync('ffprobe', ['-v', 'error', '-count_packets', '-show_entries', 'format=duration',
    '-of', 'default=nw=1:nk=1', 'pipe:0'], { input: source }).toString().trim(), 'N/A')
  spyOn(S3Client.prototype, 'send').mockImplementation(async () => ({
    Body: body(source), $metadata: { httpStatusCode: 206 }, ContentRange: `bytes 0-${source.length - 1}/${source.length}`,
  }))
  const frames = await createVisualFrames({ file: file(source, 'video/webm'), task: 'face.analysis', edge: 1536, signal })
  assert.ok(frames.length > 1 && frames.length <= 8)
  assert.ok(frames.every(({ timestampMs }) => timestampMs >= 1000 && timestampMs < 5000))
  assert.ok(frames.some(({ timestampMs }) => timestampMs >= 2100), 'reach past the former 49-frame scan')
})

test('video rejects a source revision change across seeks', async () => {
  const source = execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=640x480:r=12:d=6',
    '-c:v', 'mpeg4', '-q:v', '2', '-g', '4', '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4', 'pipe:1'],
  { maxBuffer: 8 * 1024 * 1024 })
  let reads = 0
  spyOn(S3Client.prototype, 'send').mockImplementation(async (command: GetObjectCommand) => {
    const range = /^bytes=(\d+)-(\d+)$/.exec(command.input.Range ?? '')
    assert.ok(range)
    const [, start, end] = range
    return { Body: body(source.subarray(Number(start), Number(end) + 1)), $metadata: { httpStatusCode: 206 },
      ContentRange: `bytes ${start}-${end}/${source.length}`, ETag: `"version-${++reads}"` }
  })
  const read = sourceReader({ file: file(source, 'video/mp4'), video: true })
  await read({ start: 0, end: 1023, total: source.length, signal })
  await assert.rejects(read({ start: 1024, end: 2047, total: source.length, signal }), { status: 502 })
  assert.equal(reads, 2)
})

afterEach(() => { mock.restore() })
