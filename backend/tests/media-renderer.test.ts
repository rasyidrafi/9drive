import { onTestFinished, test } from 'bun:test'
import { maxImageBytes } from '../src/modules/media-frames/timeline.js'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import sharp from 'sharp'
import { renderThumbnail } from '../src/modules/media-renderer/renderer.js'
import { MediaWorkerError, type MediaClaim } from '../src/modules/media-renderer/types.js'

const run = promisify(execFile)
const signal = () => new AbortController().signal
const job = (mimeType: string, source: Buffer, task: MediaClaim['task'] = 'image.thumbnail'): MediaClaim => ({
  id: 'job-1', lease: 'test-lease', task, mimeType, sizeBytes: String(source.length),
  profileVersion: 1, expiresAt: new Date(Date.now() + 60_000).toISOString(),
})

function reader(source: Buffer, ranges: Array<[number, number]> = []) {
  return async ({ start, end, total }: { start: number; end: number; total: number }) => {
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
await (async () => {
  try { await run('ffmpeg', ['-version']); ffmpeg = true } catch { /* optional on local hosts */ }
})()

test('profile 1 renders bounded raster stills and applies EXIF orientation', async () => {
  for (const format of ['jpeg', 'png', 'webp', 'gif', 'avif'] as const) {
    const input = await sharp({ create: { width: 800, height: 400, channels: 3, background: '#f64211' } })
      .toFormat(format).toBuffer()
    const ranges: Array<[number, number]> = []
    const output = await renderThumbnail(job(`image/${format}`, input), { read: reader(input, ranges), signal: signal() })
    const meta = await sharp(output).metadata()
    assert.deepEqual([meta.format, meta.width, meta.height], ['webp', 384, 192])
    assert.deepEqual(ranges, [[0, input.length - 1]])
    assert.equal(meta.exif, undefined)
  }

  const rotated = await sharp({ create: { width: 300, height: 100, channels: 3, background: 'red' } })
    .jpeg().withMetadata({ orientation: 6 }).toBuffer()
  const dimensions: unknown[] = []
  const output = await renderThumbnail(job('image/jpeg', rotated), {
    read: reader(rotated), signal: signal(), onDimensions: value => { dimensions.push(value) },
  })
  const meta = await sharp(output).metadata()
  assert.deepEqual(dimensions, [{ width: 100, height: 300 }])
  assert.deepEqual([meta.width, meta.height], [100, 300])
  assert.equal(meta.orientation, undefined)
})

test('image limits, invalid profiles and SVG disguised as PNG fail closed', async () => {
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>')
  await assert.rejects(renderThumbnail(job('image/png', svg), { read: reader(svg), signal: signal() }), { code: 'RENDER_FAILED' })
  const input = Buffer.from('x')
  let requested = false
  const read = async () => { requested = true; return input }
  await assert.rejects(renderThumbnail({ ...job('image/png', input), sizeBytes: String(maxImageBytes + 1) }, { read, signal: signal() }), { code: 'INPUT_TOO_LARGE' })
  await assert.rejects(renderThumbnail({ ...job('image/png', input), profileVersion: 2 }, { read, signal: signal() }), { code: 'UNSUPPORTED_PROFILE' })
  await assert.rejects(renderThumbnail(job('image/svg+xml', input), { read, signal: signal() }), { code: 'UNSUPPORTED_MEDIA' })
  await assert.rejects(renderThumbnail(job('image/png', input, 'video.thumbnail'), { read, signal: signal() }), { code: 'UNSUPPORTED_MEDIA' })
  await assert.rejects(renderThumbnail({ ...job('image/png', input), sizeBytes: '9007199254740992' }, { read, signal: signal() }), { code: 'INVALID_JOB' })
  assert.equal(requested, false)
  await assert.rejects(renderThumbnail(job('image/png', input), { read: async () => Buffer.alloc(0), signal: signal() }), { code: 'INPUT_UNAVAILABLE' })
  assert.ok(new MediaWorkerError('RENDER_FAILED').message === 'RENDER_FAILED')
})

test.skipIf(!ffmpeg)('video chooses a representative frame instead of a black opening frame', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'media-representative-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const source = await video(dir, 'intro.mp4', [
    '-vf', "drawbox=x=0:y=0:w=iw:h=ih:color=black:t=fill:enable='eq(n,0)'",
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
  ], 'color=c=red:s=320x240:d=3:r=10')
  const output = await renderThumbnail(job('video/mp4', source, 'video.thumbnail'), { read: reader(source), signal: signal() })
  const stats = await sharp(output).stats()
  assert.ok(stats.channels[0].mean > 180, 'selected frame should be red, not the black opener')
  assert.ok(stats.channels[1].mean < 25 && stats.channels[2].mean < 25)
}, 120_000)

test.skipIf(!ffmpeg)('fragmented MP4 using the MPEG-4 Part 2 decoder is supported', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'media-mpeg4-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const source = await video(dir, 'fragmented.mp4', [
    '-c:v', 'mpeg4', '-movflags', 'frag_keyframe+empty_moov',
  ], 'color=green:s=320x240:d=1:r=10')
  const output = await renderThumbnail(job('video/mp4', source, 'video.thumbnail'), { read: reader(source), signal: signal() })
  assert.equal((await sharp(output).metadata()).format, 'webp')
}, 120_000)

for (const spec of [
  { ext: 'mp4', mime: 'video/mp4', args: ['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-b:v', '8M'] },
  { ext: 'mov', mime: 'video/quicktime', args: ['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-b:v', '8M'] },
  { ext: 'webm', mime: 'video/webm', args: ['-c:v', 'libvpx', '-threads', '1', '-deadline', 'realtime', '-cpu-used', '8', '-pix_fmt', 'yuv420p', '-b:v', '3M'] },
] as const) {
  test.skipIf(!ffmpeg)(`renders ${spec.ext} from bounded windows`, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'media-video-'))
    onTestFinished(() => rm(dir, { recursive: true, force: true }))
    const source = await video(dir, `sample.${spec.ext}`, [...spec.args])
    assert.ok(source.length > 512 * 1024, 'fixture must exceed one window')
    const ranges: Array<[number, number]> = []
    const dimensions: unknown[] = []
    const output = await renderThumbnail(job(spec.mime, source, 'video.thumbnail'), {
      read: reader(source, ranges), signal: signal(), onDimensions: value => { dimensions.push(value) },
    })
    const meta = await sharp(output).metadata()
    assert.deepEqual(dimensions, [{ width: 640, height: 480 }])
    assert.deepEqual([meta.format, meta.width, meta.height], ['webp', 384, 288])
    assert.deepEqual(ranges[0], [0, 512 * 1024 - 1])
    assert.ok(ranges.length <= 12)
    let bytes = 0
    for (const [i, [start, end]] of ranges.entries()) {
      assert.ok(start >= 0 && end >= start && end < source.length && end - start < 1024 * 1024)
      assert.ok(ranges.slice(0, i).every(([a, b]) => b < start || a > end), 'no duplicate reads')
      bytes += end - start + 1
    }
    assert.ok(bytes <= 8 * 1024 * 1024)
    if (spec.ext !== 'webm') assert.ok(ranges.some(([, end]) => end === source.length - 1))
  }, 120_000)
}

test.skipIf(!ffmpeg)('video display rotation is applied before the thumbnail is sized', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'media-video-rotation-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  await video(dir, 'original.mp4', ['-c:v', 'libx264', '-pix_fmt', 'yuv420p'], 'color=red:s=640x360:d=2:r=10')
  const rotated = join(dir, 'rotated.mp4')
  try {
    await run('ffmpeg', ['-y', '-v', 'error', '-display_rotation', '90', '-i', join(dir, 'original.mp4'), '-c', 'copy', rotated])
  } catch {
    // Older ffmpeg versions encode display matrices from stream metadata.
    await run('ffmpeg', ['-y', '-v', 'error', '-i', join(dir, 'original.mp4'), '-c', 'copy', '-metadata:s:v:0', 'rotate=90', rotated])
  }
  const source = await readFile(rotated)
  const output = await renderThumbnail(job('video/mp4', source, 'video.thumbnail'), { read: reader(source), signal: signal() })
  const meta = await sharp(output).metadata()
  assert.deepEqual([meta.width, meta.height], [216, 384])
}, 120_000)

test.skipIf(!ffmpeg)('HEIC-shaped HEVC still uses the restricted ffmpeg decoder', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'media-heic-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const source = await video(dir, 'still.heic', [
    '-frames:v', '1', '-c:v', 'libx265', '-x265-params', 'pools=1:frame-threads=1:log-level=error',
    '-pix_fmt', 'yuv420p', '-tag:v', 'hvc1', '-f', 'mp4',
  ], 'color=c=yellow:s=600x300:d=1')
  const output = await renderThumbnail(job('image/heic', source), { read: reader(source), signal: signal() })
  const meta = await sharp(output).metadata()
  assert.deepEqual([meta.format, meta.width, meta.height], ['webp', 384, 192])
}, 120_000)

for (const format of ['gif', 'webp'] as const) {
  test(`built-in ${format} selects visible content after a transparent opening, once per source`, async () => {
    const width = 80, height = 40
    const raw = Buffer.alloc(width * height * 3 * 4)
    for (let at = width * height * 4; at < raw.length; at += 4) {
      raw[at] = 220
      raw[at + 1] = (at / 4) % width
      raw[at + 2] = at < width * height * 8 ? 0 : 80
      raw[at + 3] = 255
    }
    const source = await sharp(raw, { raw: { width, height: height * 3, channels: 4, pageHeight: height } })
      [format]({ delay: [400, 300, 300] }).toBuffer()
    const calls: Array<[number, number]> = []
    const result = await renderThumbnail(job(`image/${format}`, source), { read: reader(source, calls), signal: signal() })
    assert.deepEqual(calls, [[0, source.length - 1]])
    const { data, info } = await sharp(result).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
    assert.deepEqual([info.width, info.height], [width, height])
    assert.ok(data[0] > 150 && data[3] === 255, 'opaque red content, not the transparent opening')
    const meta = await sharp(result).metadata()
    assert.equal(meta.format, 'webp')
    assert.equal(meta.pages ?? 1, 1)
    assert.ok(!meta.exif && !meta.xmp && !meta.icc)
  })
}

for (const transfer of ['smpte2084', 'arib-std-b67']) {
  test.skipIf(!ffmpeg)(`built-in video makes an SDR poster from ${transfer} footage`, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'media-hdr-'))
    onTestFinished(() => rm(dir, { recursive: true, force: true }))
    const source = await video(dir, 'hdr.mp4', ['-c:v', 'libx264', '-threads', '1', '-pix_fmt', 'yuv420p'],
      `color=gray:s=96x64:d=1:r=5,setparams=color_primaries=bt2020:color_trc=${transfer}:colorspace=bt2020nc`)
    const result = await renderThumbnail(job('video/mp4', source, 'video.thumbnail'), { read: reader(source), signal: signal() })
    const { data, info } = await sharp(result).raw().toBuffer({ resolveWithObject: true })
    assert.deepEqual([info.width, info.height], [96, 64])
    assert.ok(data[0] > 150 && data[0] < 230, `expected tone-mapped grey, got ${data[0]}`)
  }, 120_000)
}
