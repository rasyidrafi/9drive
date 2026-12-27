import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { promisify } from 'node:util'
import sharp from 'sharp'
import { compressImage } from '../src/modules/compressor/image.js'
import { compressVideo } from '../src/modules/compressor/video.js'
import { validate, type Asset } from '../src/modules/compression/validate.js'

const exec = promisify(execFile)
const hash = (value: Buffer) => createHash('sha256').update(value).digest('hex')
const asset = (value: Buffer, mimeType: string): Asset => ({
  size: BigInt(value.length), mimeType,
  open: async (start, end) => Readable.from([value.subarray(Number(start), Number(end) + 1)]),
})

test('a 48 MP phone-sized JPEG passes both compression and independent validation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'compression-large-image-'))
  try {
    const input = join(dir, 'original.jpg'), output = join(dir, 'candidate.webp')
    const original = await sharp({ create: { width: 8000, height: 6000, channels: 3, background: '#675544' } }).jpeg().toBuffer()
    await writeFile(input, original)
    const signal = AbortSignal.timeout(90_000)
    assert.equal(await compressImage(input, { output, signal }), 'encoded')
    const candidate = await readFile(output)
    await validate({ source: asset(original, 'image/jpeg'), output: asset(candidate, 'image/webp'), expectedHash: hash(candidate), signal })
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('real compressor PNG and JPEG results survive independent validation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'compression-roundtrip-'))
  try {
    const pixels = Buffer.alloc(960 * 540 * 3)
    for (let i = 0; i < pixels.length; i++) pixels[i] = (i * 43 + Math.floor(i / 244)) % 256
    const image = sharp(pixels, { raw: { width: 960, height: 540, channels: 3 } })
    for (const kind of ['png', 'jpeg'] as const) {
      const input = join(dir, `original.${kind}`), output = join(dir, `${kind}.webp`)
      const original = await image.clone()[kind]({ quality: 100, compressionLevel: 0 }).toBuffer()
      await writeFile(input, original)
      assert.equal(await compressImage(input, { output, signal: AbortSignal.timeout(60_000) }), 'encoded')
      const candidate = await readFile(output)
      await validate({ source: asset(original, `image/${kind}`), output: asset(candidate, 'image/webp'), expectedHash: hash(candidate), signal: AbortSignal.timeout(60_000) })
      if (kind === 'png') {
        // 1000 pixels/metre = 127000/5000 DPI. A forged generated EXIF
        // resolution must fail even with a matching declared hash.
        const bad = Buffer.from(candidate), rational = Buffer.alloc(8)
        rational.writeUInt32LE(127000, 0); rational.writeUInt32LE(5000, 4)
        const at = bad.indexOf(rational)
        assert.ok(at > 0)
        bad[at] ^= 1
        await assert.rejects(validate({ source: asset(original, 'image/png'), output: asset(bad, 'image/webp'), expectedHash: hash(bad), signal: AbortSignal.timeout(60_000) }))
      }
    }
  } finally { await rm(dir, { recursive: true, force: true }) }
})

const hasVideoTools = await (async () => {
  try { await exec('ffmpeg', ['-version']); await exec('ffprobe', ['-version']); return true }
  catch { return false }
})()

test.skipIf(!hasVideoTools)('real video compressor output passes streamed independent validation', async () => {

  const dir = await mkdtemp(join(tmpdir(), 'compression-video-roundtrip-'))
  try {
    const input = join(dir, 'original.mp4'), output = join(dir, 'candidate.mp4')
    await exec('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=24:d=3',
      '-c:v', 'libx264', '-crf', '10', '-threads', '2', '-movflags', '+faststart', '-y', input])
    assert.equal(await compressVideo(input, { output, signal: AbortSignal.timeout(60_000) }), 'encoded')
    const original = await readFile(input), candidate = await readFile(output)
    await validate({ source: asset(original, 'video/mp4'), output: asset(candidate, 'video/mp4'), expectedHash: hash(candidate), signal: AbortSignal.timeout(60_000) })
    // The original can have metadata after mdat. The review output cannot.
    const tail = join(dir, 'tail.mp4')
    await exec('ffmpeg', ['-v', 'error', '-i', input, '-c', 'copy', tail])
    const tailBytes = await readFile(tail)
    assert.ok(tailBytes.indexOf('moov') > tailBytes.indexOf('mdat'))
    await validate({ source: asset(tailBytes, 'video/mp4'), output: asset(candidate, 'video/mp4'), expectedHash: hash(candidate), signal: AbortSignal.timeout(60_000) })
    // Keep an apparently valid x264 SEI but alter the source payload. Its
    // generic ffprobe side-data label still matches, its bytes do not.
    const alteredSei = Buffer.from(original)
    const seiAt = alteredSei.indexOf('x264 - core ')
    assert.ok(seiAt >= 0)
    alteredSei[seiAt + 'x264 - core '.length] ^= 1
    await assert.rejects(validate({ source: asset(alteredSei, 'video/mp4'), output: asset(candidate, 'video/mp4'), expectedHash: hash(candidate), signal: AbortSignal.timeout(60_000) }))
    // Unknown nested user metadata cannot be silently discarded by ffprobe.
    const unknown = Buffer.from(original), metadataAt = unknown.indexOf(Buffer.from([0xa9, 0x74, 0x6f, 0x6f]))
    assert.ok(metadataAt >= 0)
    unknown.write('zzzz', metadataAt, 4, 'ascii')
    await assert.rejects(validate({ source: asset(unknown, 'video/mp4'), output: asset(candidate, 'video/mp4'), expectedHash: hash(candidate), signal: AbortSignal.timeout(60_000) }))
  } finally { await rm(dir, { recursive: true, force: true }) }
}, 120_000)
