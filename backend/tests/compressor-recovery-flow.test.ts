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
  const root = await mkdtemp(join(tmpdir(), 'compression-recovery-flow-'))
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

test('damaged PNG is repaired before encoding while attesting the untouched original', async () => {
  const source = (await image('png')).subarray(0, -12)
  const calls = await run(source, 'image/png')
  assertPublished(calls, source, true)
  assert.equal((await sharp(calls.upload).metadata()).width, 256)
})

test('damaged JPEG is repaired before encoding while attesting the untouched original', async () => {
  const source = (await image('jpeg')).subarray(0, -2)
  const calls = await run(source, 'image/jpeg')
  assertPublished(calls, source, true)
  assert.equal((await sharp(calls.upload).metadata()).width, 256)
})

test('an insufficient first encode tries verified recovery before skipping', async () => {
  const source = await image('png')
  const encode = bestEffort('image')
  let attempts = 0
  const calls = await run(source, 'image/png', async (input, options) => {
    attempts++
    return attempts === 1 ? 'insufficient' : await encode(input, options)
  })
  assert.equal(attempts, 2)
  assertPublished(calls, source, true)
})

test('an oversized first output also tries verified recovery', async () => {
  const source = await image('png')
  const encode = bestEffort('image')
  let attempts = 0
  const calls = await run(source, 'image/png', async (input, options) => {
    attempts++
    if (attempts !== 1) return await encode(input, options)
    await writeFile(options.output, source)
    return 'encoded'
  })
  assert.equal(attempts, 2)
  assertPublished(calls, source, true)
})

test('invalid encoded bytes cause one verified recovery and re-encode', async () => {
  const source = await image('png')
  const encode = bestEffort('image')
  let attempts = 0
  const calls = await run(source, 'image/png', async (input, options) => {
    attempts++
    if (attempts > 1) return await encode(input, options)
    await writeFile(options.output, Buffer.from('not an image'))
    return 'encoded'
  })
  assert.equal(attempts, 2)
  assertPublished(calls, source, true)
})

test('a second invalid output fails without publishing or another recovery', async () => {
  const source = await image('png')
  let attempts = 0
  const calls = await run(source, 'image/png', async (_input, options) => {
    attempts++
    await writeFile(options.output, Buffer.from('not an image'))
    return 'encoded'
  })
  assert.equal(attempts, 2)
  assert.equal(calls.failed, true)
  assert.equal(calls.upload, undefined)
  assert.equal(calls.proof, undefined)
})

test('capacity exhaustion during a validation recovery attempt remains deferred', async () => {
  const source = await image('png')
  let attempts = 0
  const calls = await run(source, 'image/png', async (_input, options) => {
    attempts++
    if (attempts > 1) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' })
    await writeFile(options.output, Buffer.from('not an image'))
    return 'encoded'
  })
  assert.equal(attempts, 2)
  assert.equal(calls.failed, false)
  assert.equal(calls.skip, 'unsupported')
  assert.equal(calls.detail, 'INSUFFICIENT_DISK_SPACE')
  assert.equal(calls.upload, undefined)
  assert.equal(calls.proof, undefined)
})

test('partial recovery keeps verified frame coverage through completion', async () => {
  const prefix = Buffer.from('47494638396101000100800000000000ffffff21f904050a0000002c000000000100010000020244010021f90409140000002c00000000010001000002024c0100', 'hex')
  const header = Buffer.from(prefix.subarray(0, 13))
  header[10] = 0x87
  const source = Buffer.concat([header, prefix.subarray(13, 19), Buffer.alloc(762), prefix.subarray(19),
    Buffer.from('21f9040d1e0000002c0000000001000100000202', 'hex')])
  const calls = await run(source, 'image/gif')
  assert.equal(calls.skip, undefined, JSON.stringify(calls))
  assertPublished(calls, source, true)
  assert.equal(calls.proof?.partialFrames, 2)
})

test('partial coverage is preserved when a truncated GIF tail ends in a trailer byte', async () => {
  const prefix = Buffer.from('47494638396101000100800000000000ffffff21f904050a0000002c000000000100010000020244010021f90409140000002c00000000010001000002024c0100', 'hex')
  const header = Buffer.from(prefix.subarray(0, 13))
  header[10] = 0x87
  const source = Buffer.concat([header, prefix.subarray(13, 19), Buffer.alloc(762), prefix.subarray(19),
    Buffer.from('21f9040d1e0000002c00000000010001000002023b', 'hex')])
  const calls = await run(source, 'image/gif')
  assertPublished(calls, source, true)
  assert.equal(calls.proof?.partialFrames, 2)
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

test('recognizable irreparable media reports exhausted recovery, not generic unsupported', async () => {
  for (const [mime, bytes] of [
    ['image/png', Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')],
    ['video/mp4', Buffer.from('000000186674797069736f6d0000020069736f6d69736f32', 'hex')],
  ] as const) {
    const calls = await run(bytes, mime)
    assert.equal(calls.skip, 'unsupported')
    assert.equal(calls.detail, 'RECOVERY_EXHAUSTED')
    assert.equal(calls.failed, false)
    assert.equal(calls.upload, undefined)
  }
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

function wrapMovie(original: Buffer): Buffer {
  const movie = Buffer.from(original)
  const stts = movie.indexOf('stts') + 4
  assert.equal(movie.readUInt32BE(stts + 4), 1)
  assert.equal(movie.readUInt32BE(stts + 8), 932)
  const total = 51_829_551_774n
  const step = Number(total / 932n), remainder = Number(total % 932n)
  const extra = Buffer.alloc(8)
  extra.writeUInt32BE(remainder, 0); extra.writeUInt32BE(step + 1, 4)
  movie.writeUInt32BE(2, stts + 4); movie.writeUInt32BE(932 - remainder, stts + 8); movie.writeUInt32BE(step, stts + 12)
  const mdhd = movie.indexOf('mdhd') + 4
  movie.writeUInt32BE(1_000_000_000, mdhd + 12); movie.writeUInt32BE(Number(total % (1n << 32n)), mdhd + 16)
  for (const [box, duration] of [['mvhd', 16], ['tkhd', 20], ['elst', 8]] as const) movie.writeUInt32BE(290, movie.indexOf(box) + 4 + duration)
  for (const box of ['trak', 'mdia', 'minf', 'stbl', 'stts']) {
    const pos = movie.indexOf(box) - 4
    movie.writeUInt32BE(movie.readUInt32BE(pos) + extra.length, pos)
  }
  movie.writeUInt32BE(2_458_974_315, movie.indexOf('moov') - 4)
  return Buffer.concat([movie.subarray(0, stts + 16), extra, movie.subarray(stts + 16)])
}

test('wrapped damaged video is repaired, verified, and compressed', async () => {
  const root = await mkdtemp(join(tmpdir(), 'compression-damaged-video-'))
  try {
    const path = join(root, 'source.mp4')
    await promisify(execFile)('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=64x64:rate=18', '-frames:v', '932',
      '-c:v', 'libx264', '-crf', '10', '-threads', '1', '-bf', '0', '-pix_fmt', 'yuv420p', '-video_track_timescale', '18000', path])
    const source = wrapMovie(await readFile(path))
    const calls = await run(source, 'video/mp4')
    assertPublished(calls, source, true)
  } finally { await rm(root, { recursive: true, force: true }) }
})
