import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readFile, mkdtemp, writeFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import sharp from 'sharp'
import { validate } from '../src/modules/compression/validate.js'
import { videoSettings } from '../src/modules/compressor/normalize-video.js'
import { bestEffort } from '../src/modules/compressor/normalize.js'
const exec = promisify(execFile)
async function asset(path: string, mimeType: string) {
  return { size: (await stat(path, { bigint: true })).size, mimeType,
    open: async (start: bigint, end: bigint) => createReadStream(path, { start: Number(start), end: Number(end) }) }
}
async function checkConversion(input: string, mime: string, target = 'video/webm', encoder = 'libaom-av1') {
  const output = `${input}.candidate`
  const signal = AbortSignal.timeout(60_000)
  const image = mime.startsWith('image/')
  const convert = bestEffort(image ? 'image' : 'video', videoSettings({ VIDEO_ENCODER: encoder, VIDEO_THREADS: encoder === 'libx264' ? '3' : undefined }))
  const details: string[] = []
  const original = await readFile(input)
  assert.deepEqual(await convert(input, { output, signal, onSkip: detail => details.push(detail) }), { normalized: target }, details.join(','))
  assert.ok((await readFile(input)).equals(original))
  const source = await asset(input, mime)
  const candidate = await asset(output, target)
  const bytes = await readFile(output)
  const digest = () => createHash('sha256').update(bytes).digest('hex')
  const verify = () => validate({ source, output: candidate, signal, normalized: true, expectedHash: digest() })
  await verify()
  bytes[0] ^= 1
  await writeFile(output, bytes)
  await assert.rejects(verify())
}

test('an external encoder can submit WebP for an opaque still; the server checks content, not its preset', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'external-image-'))
  try {
    const input = join(dir, 'input')
    const output = join(dir, 'output')
    await sharp({ create: { width: 320, height: 200, channels: 3, background: 'teal' } }).png({ compressionLevel: 0 }).toFile(input)
    const source = await asset(input, 'image/png')
    const verify = async (bytes: Buffer, mime = 'image/webp') => {
      await writeFile(output, bytes)
      await validate({ source, output: await asset(output, mime), normalized: true,
        expectedHash: createHash('sha256').update(bytes).digest('hex'), signal: AbortSignal.timeout(5000) })
    }
    const inputBytes = await readFile(input)
    // WHY: Another test file in this process may load the media renderer, whose sharp allowlist blocks path-based loaders.
    const webp = await sharp(inputBytes).webp({ lossless: true }).toBuffer()
    await verify(webp)
    await assert.rejects(verify(webp, 'image/avif'))
    await assert.rejects(verify(await sharp(inputBytes).negate().webp({ lossless: true }).toBuffer()))
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('normalizes a TIFF and rejects a changed AVIF even with the matching new digest', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'normalize-photo-'))
  try {
    const input = join(dir, 'input')
    await sharp({ create: { width: 640, height: 480, channels: 3, background: 'teal' } }).tiff({ compression: 'none' }).toFile(input)
    await checkConversion(input, 'image/tiff', 'image/avif')
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('selects WebP for a transparent TIFF and preserves every alpha value', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'normalize-alpha-'))
  try {
    const input = join(dir, 'input')
    const pixels = Buffer.alloc(256 * 256 * 4, 110)
    for (let i = 3; i < pixels.length; i += 4) pixels[i] = Math.floor(i / 4) % 256
    await sharp(pixels, { raw: { width: 256, height: 256, channels: 4 } }).tiff({ compression: 'none' }).toFile(input)
    await checkConversion(input, 'image/tiff', 'image/webp')
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('a tiny PNG is skipped rather than trying a second format', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'normalize-small-'))
  try {
    const input = join(dir, 'input')
    await sharp({ create: { width: 4, height: 4, channels: 3, background: 'teal' } }).png().toFile(input)
    const output = join(dir, 'output')
    assert.equal(await bestEffort('image')(input, { output, signal: AbortSignal.timeout(5000) }), 'insufficient')
    await assert.rejects(stat(output), { code: 'ENOENT' })
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('selects animated WebP and keeps frame timing', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'normalize-animation-'))
  try {
    const input = join(dir, 'input')
    const pixels = Buffer.concat([Buffer.alloc(30000, 20), Buffer.alloc(30000, 180)])
    await sharp(pixels, { raw: { width: 100, height: 200, pageHeight: 100, channels: 3 } })
      .gif({ delay: [100, 200], loop: 3 }).toFile(input)
    await checkConversion(input, 'image/gif', 'image/webp')
  } finally { await rm(dir, { recursive: true, force: true }) }
})

const cases = [
  ['standard 24fps MP4', 'video/mp4', ['-c:v', 'libx264', '-crf', '0', '-movflags', '+faststart', '-f', 'mp4']],
  ['fragmented MP4', 'video/mp4', ['-c:v', 'libx264', '-crf', '0', '-movflags', '+frag_keyframe+empty_moov+default_base_moof', '-f', 'mp4']],
  ['tail moov MP4 with custom metadata', 'video/mp4', ['-c:v', 'libx264', '-crf', '0', '-metadata', 'test_key=demo', '-movflags', 'use_metadata_tags', '-f', 'mp4']],
  ['WebM', 'video/webm', ['-c:v', 'libvpx-vp9', '-lossless', '1', '-speed', '6', '-c:a', 'libopus', '-f', 'webm']],
  ['AVI', 'video/x-msvideo', ['-c:v', 'mpeg4', '-q:v', '1', '-c:a', 'pcm_s16le', '-f', 'avi']],
] as const
const encoders = await exec('ffmpeg', ['-hide_banner', '-encoders']).catch(() => null)
test.skipIf(!encoders?.stdout.includes('libx264'))('a size-limited video encode skips for savings without accepting a truncated source', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'normalize-size-limit-'))
  try {
    const input = join(dir, 'source.mp4')
    await exec('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=320x240:r=24:d=30',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-threads:v', '1', '-b:v', '110k', '-maxrate', '110k', '-bufsize', '110k',
      '-movflags', '+faststart', input])
    const engine = bestEffort('video', videoSettings({ VIDEO_ENCODER: 'libx264', VIDEO_PRESET: 'veryfast', VIDEO_CRF: '10' }))
    const signal = AbortSignal.timeout(20_000)
    const skips: string[] = []
    const output = join(dir, 'capped.mp4')
    assert.equal(await engine(input, { output, signal, onSkip: reason => skips.push(reason) }), 'insufficient')
    assert.equal(skips.length, 0)
    const original = await readFile(input)
    const truncated = join(dir, 'truncated.mp4')
    await writeFile(truncated, original.subarray(0, 128))
    assert.equal(await engine(truncated, { output: join(dir, 'unsafe.mp4'), signal }), 'unsupported')
  } finally { await rm(dir, { recursive: true, force: true }) }
}, 30_000)

for (const [name, mime, options] of cases) {
  test.skipIf(!encoders?.stdout.includes(options[1]) || !encoders.stdout.includes('libx264'))(`normalizes and independently verifies ${name}`, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'normalize-movie-'))
    try {
      const input = join(dir, 'input')
      await exec('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', `testsrc2=s=192x144:r=${name.startsWith('standard') ? 24 : 60}:d=2`, '-f', 'lavfi', '-i', 'sine=duration=2',
        '-threads:v', '1', ...options, input])
      const encoder = name.includes('MP4') ? 'libsvtav1' : 'libaom-av1'
      await checkConversion(input, mime, 'video/webm', encoder)
    } finally { await rm(dir, { recursive: true, force: true }) }
  }, 120_000)
}

for (const [codec, tag] of [['libx264', 'avc1'], ['libx265', 'hvc1']] as const) {
  test.skipIf(!encoders?.stdout.includes(codec))(`normalized MP4 accepts independently generated ${tag}/AAC independent of visual similarity while checking timing and audio`, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'normalized-mp4-'))
    try {
      const input = join(dir, 'source.avi'), output = join(dir, 'candidate.mp4')
      await exec('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=320x240:r=24:d=2', '-f', 'lavfi', '-i', 'sine=duration=2',
        '-c:v', 'rawvideo', '-threads:v', '1', '-c:a', 'pcm_s16le', input])
      if (codec === 'libx264') await checkConversion(input, 'video/x-msvideo', 'video/mp4', codec)
      const source = await asset(input, 'video/x-msvideo')
      const encode = async (filter: string, extra: string[] = []) => exec('ffmpeg', ['-y', '-v', 'error', '-i', input, '-vf', filter,
        '-c:v', codec, '-threads:v', '1', '-crf', '18', '-bsf:v', tag === 'hvc1' ? 'filter_units=remove_types=39|40' : 'filter_units=remove_types=6', '-tag:v', tag, '-movflags', '+faststart',
        ...(codec === 'libx265' ? ['-x265-params', 'pools=1:frame-threads=1'] : []),
        '-c:a', 'aac', '-ar', '48000', '-ac', '2', '-b:a', '160k', ...extra, output])
      const verify = async (mime = 'video/mp4') => validate({ source, output: await asset(output, mime),
        signal: AbortSignal.timeout(30_000), normalized: true, expectedHash: createHash('sha256').update(await readFile(output)).digest('hex') })
      await encode('format=yuv420p')
      await verify()
      await assert.rejects(verify('video/webm'))
      await encode('negate')
      await verify()
      await encode('negate', ['-t', '1'])
      await assert.rejects(verify())
      await encode('negate', ['-af', 'volume=0'])
      await assert.rejects(verify())
    } finally { await rm(dir, { recursive: true, force: true }) }
  }, 60_000)
}
