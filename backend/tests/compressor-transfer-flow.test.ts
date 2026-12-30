import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import sharp from 'sharp'
import type { CompressionJob, CompressionOutputDeclaration } from '../src/modules/compressor/client.js'
import { processCompressionJob, type CompressionWorkerClientLike } from '../src/modules/compressor/runner.js'
import { bestEffort } from '../src/modules/compressor/normalize.js'
import type { CompressionEngine } from '../src/modules/compressor/engine.js'
import type { SkipDetail } from '../src/modules/compression/skip.js'

const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

async function run(source: Buffer, mimeType: string, engine?: CompressionEngine) {
  const root = await mkdtemp(join(tmpdir(), 'compression-transfer-flow-'))
  const original = Buffer.from(source)
  const job: CompressionJob = { id: 'test', task: mimeType.startsWith('video/') ? 'video.compress' : 'image.compress', mimeType, sizeBytes: String(source.length), leaseToken: 'test' }
  const calls: { upload?: Buffer; declaration?: CompressionOutputDeclaration; proof?: CompressionJob & { normalized: boolean; sourceDigest: string; outputDigest: string; repaired: boolean; partialFrames?: number }; skip?: string; detail?: SkipDetail; failed: boolean; staged?: Buffer } = { failed: false }
  let inputPath = ''
  const client: CompressionWorkerClientLike = {
    heartbeat: async () => {}, claim: async () => null, renew: async () => {},
    downloadInput: async ({ destination }) => { inputPath = destination; await writeFile(destination, source) },
    skip: async ({ reason, detail }) => { calls.skip = reason; calls.detail = detail },
    fail: async () => { calls.failed = true },
    openOutput: async () => { throw new Error('unexpected openOutput') },
    putOutput: async () => { throw new Error('unexpected putOutput') },
    uploadOutput: async ({ filePath, declaration }) => {
      const scratch = await readdir(dirname(inputPath))
      if (scratch.includes('recovered')) {
        assert.ok(!scratch.includes('input'))
        assert.equal(scratch.length, 2)
      } else calls.staged = await readFile(inputPath)
      calls.upload = await readFile(filePath)
      calls.declaration = declaration
    },
    complete: async proof => { calls.proof = proof },
  }
  try {
    await processCompressionJob(client, { job, signal: new AbortController().signal, options: { workRoot: root,
      ...(engine ? { engines: { image: engine } } : {}) } })
    assert.deepEqual(source, original)
    assert.deepEqual(await readdir(root), [])
    return calls
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

async function image(format: 'png' | 'jpeg') {
  const input = sharp({ create: { width: 256, height: 256, channels: 3, background: '#b06432' } })
  return format === 'png' ? await input.png({ compressionLevel: 0 }).toBuffer() : await input.jpeg({ quality: 100 }).toBuffer()
}

function assertPublished(calls: Awaited<ReturnType<typeof run>>, source: Buffer, repaired: boolean) {
  assert.equal(calls.failed, false)
  assert.equal(calls.skip, undefined)
  assert.ok(calls.upload)
  assert.ok(calls.proof)
  assert.ok(calls.declaration)
  if (calls.staged || !repaired) assert.deepEqual(calls.staged, source)
  assert.equal(calls.proof.sourceDigest, digest(source))
  assert.equal(calls.proof.outputDigest, digest(calls.upload))
  assert.equal(calls.declaration.sha256, digest(calls.upload))
  assert.equal(calls.declaration.sizeBytes, String(calls.upload.length))
  assert.equal(calls.proof.repaired, repaired)
  assert.equal(calls.proof.normalized, true)
}

test('healthy PNG uses the original and attests actual source and output', async () => {
  const source = await image('png')
  const calls = await run(source, 'image/png')
  assertPublished(calls, source, false)
  assert.equal((await sharp(calls.upload).metadata()).width, 256)
})

test('image bytes are decoded despite an incorrect image MIME subtype', async () => {
  const source = await image('png')
  const calls = await run(source, 'image/jpeg')
  assertPublished(calls, source, false)
})

test('missing PNG terminator preserves complete pixels and authenticates the original bytes', async () => {
  const source = (await image('png')).subarray(0, -12)
  assertPublished(await run(source, 'image/png'), source, true)
})

test('truncation inside a PNG chunk never generates a replacement', async () => {
  const calls = await run((await image('png')).subarray(0, -13), 'image/png')
  assert.equal(calls.skip, 'unsupported')
  assert.equal(calls.upload, undefined)
  assert.equal(calls.proof, undefined)
})
test('insufficient savings remain a skip when the input cannot be safely recovered', async () => {
  let attempts = 0
  const calls = await run(Buffer.from('not an image'), 'image/png', async () => {
    attempts++
    return 'insufficient'
  })
  assert.equal(attempts, 1)
  assert.equal(calls.skip, 'insufficient')
  assert.equal(calls.upload, undefined)
  assert.equal(calls.proof, undefined)
})

test('unrecoverable image is not uploaded or attested', async () => {
  const calls = await run(Buffer.from('not an image'), 'image/png')
  assert.equal(calls.failed, false)
  assert.equal(calls.skip, 'unsupported')
  assert.equal(calls.upload, undefined)
  assert.equal(calls.proof, undefined)
})

test('healthy video is compressed and attests the original and uploaded output', async () => {
  const root = await mkdtemp(join(tmpdir(), 'compression-video-fixture-'))
  try {
    const path = join(root, 'source.mp4')
    await promisify(execFile)('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=24:d=2',
      '-c:v', 'libx264', '-crf', '10', '-threads', '2', '-movflags', '+faststart', path])
    const source = await readFile(path)
    const calls = await run(source, 'video/mp4')
    assertPublished(calls, source, false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('worker repairs only a proven WebP envelope, without relying on MIME subtype', async () => {
  const source = await sharp(await image('png')).webp({ lossless: true }).toBuffer()
  const metadata = await sharp(await image('png')).withMetadata().webp().toBuffer()
  const damaged = Buffer.from(metadata)
  damaged.writeUInt32LE(123, 4)
  assertPublished(await run(damaged, 'image/x-unknown'), damaged, true)
  source.writeUInt32LE(123, 4)
  const truncated = await run(source.subarray(0, -3), 'image/webp')
  assert.equal(truncated.upload, undefined)
})

test('worker verifies a complete indexed AVI with a broken outer length', async () => {
  const root = await mkdtemp(join(tmpdir(), 'compression-avi-'))
  try {
    const path = join(root, 'fixture.avi')
    await promisify(execFile)('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=24:d=2',
      '-c:v', 'mjpeg', '-threads', '1', path])
    const source = await readFile(path)
    source.writeUInt32LE(1, 4)
    assertPublished(await run(source, 'video/x-unknown'), source, true)
    assert.equal((await run(source.subarray(0, -8), 'video/avi')).upload, undefined)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
