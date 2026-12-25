import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import sharp from 'sharp'
import { hasMoovBox, synthesizeFaststart } from '../src/modules/files/thumbnail-media.js'
import { MAX_STILL_BYTES, renderThumbnail, VIDEO_WINDOW_BYTES } from '../src/modules/media-renderer/renderer.js'
import { MediaWorkerError, type MediaClaim } from '../src/modules/media-renderer/types.js'

const run = promisify(execFile)
const signal = () => new AbortController().signal
const job = (mimeType: string, source: Buffer, task: MediaClaim['task'] = 'image.thumbnail'): MediaClaim => ({
  id: 'job-1', lease: 'test-lease', task, mimeType, sizeBytes: String(source.length),
  profileVersion: 1, expiresAt: new Date(Date.now() + 60_000).toISOString(),
})

function reader(source: Buffer, ranges: Array<[number, number]> = []) {
  return async (start: number, end: number, total: number) => {
    assert.equal(total, source.length)
    ranges.push([start, end])
    return source.subarray(start, end + 1)
  }
}

async function video(dir: string, name: string, args: string[], filter = 'testsrc2=s=640x480:d=6:r=20') {
  const path = join(dir, name)
  await run('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', filter, ...args, path], { maxBuffer: 1024 * 1024 })
  return readFile(path)
}

let ffmpeg = false
test.before(async () => {
  try { await run('ffmpeg', ['-version']); ffmpeg = true } catch { /* optional on local hosts */ }
})

test('profile 1 renders bounded raster stills and applies EXIF orientation', async () => {
  for (const format of ['jpeg', 'png', 'webp', 'gif', 'avif'] as const) {
    const input = await sharp({ create: { width: 800, height: 400, channels: 3, background: '#f64211' } })
      .toFormat(format).toBuffer()
    const ranges: Array<[number, number]> = []
    const output = await renderThumbnail(job(`image/${format}`, input), reader(input, ranges), signal())
    const meta = await sharp(output).metadata()
    assert.deepEqual([meta.format, meta.width, meta.height], ['webp', 384, 192])
    assert.deepEqual(ranges, [[0, input.length - 1]])
    assert.equal(meta.exif, undefined)
  }

  const rotated = await sharp({ create: { width: 300, height: 100, channels: 3, background: 'red' } })
    .jpeg().withMetadata({ orientation: 6 }).toBuffer()
  const output = await renderThumbnail(job('image/jpeg', rotated), reader(rotated), signal())
  const meta = await sharp(output).metadata()
  assert.deepEqual([meta.width, meta.height], [100, 300])
  assert.equal(meta.orientation, undefined)
})

test('image limits, invalid profiles and SVG disguised as PNG fail closed', async () => {
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>')
  await assert.rejects(renderThumbnail(job('image/png', svg), reader(svg), signal()), { code: 'RENDER_FAILED' })
  const input = Buffer.from('x')
  let requested = false
  const read = async () => { requested = true; return input }
  await assert.rejects(renderThumbnail({ ...job('image/png', input), sizeBytes: String(MAX_STILL_BYTES + 1) }, read, signal()), { code: 'INPUT_TOO_LARGE' })
  await assert.rejects(renderThumbnail({ ...job('image/png', input), profileVersion: 2 }, read, signal()), { code: 'UNSUPPORTED_PROFILE' })
  await assert.rejects(renderThumbnail(job('image/svg+xml', input), read, signal()), { code: 'UNSUPPORTED_MEDIA' })
  await assert.rejects(renderThumbnail(job('image/png', input, 'video.thumbnail'), read, signal()), { code: 'UNSUPPORTED_MEDIA' })
  await assert.rejects(renderThumbnail({ ...job('image/png', input), sizeBytes: '9007199254740992' }, read, signal()), { code: 'INVALID_JOB' })
  assert.equal(requested, false)
  await assert.rejects(renderThumbnail(job('image/png', input), async () => Buffer.alloc(0), signal()), { code: 'INPUT_UNAVAILABLE' })
  assert.ok(new MediaWorkerError('RENDER_FAILED').message === 'RENDER_FAILED')
})

test('video chooses a representative frame instead of a black opening frame', async t => {
  if (!ffmpeg) return t.skip('ffmpeg unavailable')
  const dir = await mkdtemp(join(tmpdir(), 'media-representative-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const source = await video(dir, 'intro.mp4', [
    '-vf', "drawbox=x=0:y=0:w=iw:h=ih:color=black:t=fill:enable='eq(n,0)'",
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
  ], 'color=c=red:s=320x240:d=3:r=10')
  const output = await renderThumbnail(job('video/mp4', source, 'video.thumbnail'), reader(source), signal())
  const stats = await sharp(output).stats()
  assert.ok(stats.channels[0].mean > 180, 'selected frame should be red, not the black opener')
  assert.ok(stats.channels[1].mean < 25 && stats.channels[2].mean < 25)
})

test('fragmented MP4 using the MPEG-4 Part 2 decoder is supported', async t => {
  if (!ffmpeg) return t.skip('ffmpeg unavailable')
  const dir = await mkdtemp(join(tmpdir(), 'media-mpeg4-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const source = await video(dir, 'fragmented.mp4', [
    '-c:v', 'mpeg4', '-movflags', 'frag_keyframe+empty_moov',
  ], 'color=green:s=320x240:d=1:r=10')
  const output = await renderThumbnail(job('video/mp4', source, 'video.thumbnail'), reader(source), signal())
  assert.equal((await sharp(output).metadata()).format, 'webp')
})

for (const spec of [
  { ext: 'mp4', mime: 'video/mp4', args: ['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-b:v', '8M'] },
  { ext: 'mov', mime: 'video/quicktime', args: ['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-b:v', '8M'] },
  { ext: 'webm', mime: 'video/webm', args: ['-c:v', 'libvpx', '-threads', '1', '-deadline', 'realtime', '-cpu-used', '8', '-pix_fmt', 'yuv420p', '-b:v', '3M'] },
] as const) {
  test(`renders ${spec.ext} from bounded windows`, async t => {
    if (!ffmpeg) return t.skip('ffmpeg unavailable')
    const dir = await mkdtemp(join(tmpdir(), 'media-video-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const source = await video(dir, `sample.${spec.ext}`, [...spec.args])
    assert.ok(source.length > VIDEO_WINDOW_BYTES, 'fixture must exceed one window')
    const ranges: Array<[number, number]> = []
    const output = await renderThumbnail(job(spec.mime, source, 'video.thumbnail'), reader(source, ranges), signal())
    const meta = await sharp(output).metadata()
    assert.deepEqual([meta.format, meta.width, meta.height], ['webp', 384, 288])
    assert.deepEqual(ranges[0], [0, VIDEO_WINDOW_BYTES - 1])
    if (spec.ext !== 'webm') {
      assert.equal(hasMoovBox(source.subarray(0, VIDEO_WINDOW_BYTES)), false)
      assert.deepEqual(ranges[1], [source.length - VIDEO_WINDOW_BYTES, source.length - 1])
      assert.equal(ranges.length, 2)
    } else assert.equal(ranges.length, 1)
  })
}

test('a partial moov header is not mistaken for complete metadata', () => {
  const head = Buffer.alloc(16)
  head.writeUInt32BE(1024, 0)
  head.write('moov', 4)
  assert.equal(hasMoovBox(head), false)
})

test('faststart relocation handles extended mdat headers and precise 64-bit offsets', () => {
  const head = Buffer.alloc(32)
  head.writeUInt32BE(8, 0); head.write('ftyp', 4)
  head.writeUInt32BE(1, 8); head.write('mdat', 12); head.writeBigUInt64BE(24n, 16)
  const moov = Buffer.alloc(52)
  moov.writeUInt32BE(52, 0); moov.write('moov', 4)
  moov.writeUInt32BE(20, 8); moov.write('stco', 12); moov.writeUInt32BE(1, 20); moov.writeUInt32BE(24, 24)
  moov.writeUInt32BE(24, 28); moov.write('co64', 32); moov.writeUInt32BE(1, 40)
  moov.writeBigUInt64BE(9_007_199_254_740_995n, 44)
  const relocated = synthesizeFaststart(head, moov, head.length + moov.length)
  assert.ok(relocated)
  const delta = 52 - 8
  assert.equal(relocated.readUInt32BE(8 + 24), 24 + delta)
  assert.equal(relocated.readBigUInt64BE(8 + 44), 9_007_199_254_740_995n + BigInt(delta))
})

test('video display rotation is applied before the thumbnail is sized', async t => {
  if (!ffmpeg) return t.skip('ffmpeg unavailable')
  const dir = await mkdtemp(join(tmpdir(), 'media-video-rotation-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await video(dir, 'original.mp4', ['-c:v', 'libx264', '-pix_fmt', 'yuv420p'], 'color=red:s=640x360:d=2:r=10')
  const rotated = join(dir, 'rotated.mp4')
  try {
    await run('ffmpeg', ['-y', '-v', 'error', '-display_rotation', '90', '-i', join(dir, 'original.mp4'), '-c', 'copy', rotated])
  } catch {
    // Older ffmpeg versions encode display matrices from stream metadata.
    await run('ffmpeg', ['-y', '-v', 'error', '-i', join(dir, 'original.mp4'), '-c', 'copy', '-metadata:s:v:0', 'rotate=90', rotated])
  }
  const source = await readFile(rotated)
  const output = await renderThumbnail(job('video/mp4', source, 'video.thumbnail'), reader(source), signal())
  const meta = await sharp(output).metadata()
  assert.deepEqual([meta.width, meta.height], [216, 384])
})

test('HEIC-shaped HEVC still uses the restricted ffmpeg decoder', async t => {
  if (!ffmpeg) return t.skip('ffmpeg unavailable')
  const dir = await mkdtemp(join(tmpdir(), 'media-heic-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const source = await video(dir, 'still.heic', [
    '-frames:v', '1', '-c:v', 'libx265', '-x265-params', 'pools=1:frame-threads=1:log-level=error',
    '-pix_fmt', 'yuv420p', '-tag:v', 'hvc1', '-f', 'mp4',
  ], 'color=c=yellow:s=600x300:d=1')
  const output = await renderThumbnail(job('image/heic', source), reader(source), signal())
  const meta = await sharp(output).metadata()
  assert.deepEqual([meta.format, meta.width, meta.height], ['webp', 384, 192])
})
