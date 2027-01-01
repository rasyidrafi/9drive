import { onTestFinished, test } from 'bun:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { sampleVideo } from '../src/modules/media-frames/sample.js'
import { videoFrames } from '../src/modules/media-frames/video-reader.js'

const run = promisify(execFile)
let ffmpegPath: string | undefined
let nativeVideoAvailable = false
await (async () => {
  try {
    const ffmpeg = await run('which', ['ffmpeg'])
    ffmpegPath = ffmpeg.stdout.trim()
    await run('which', ['9drive-video'])
    const encoders = await run(ffmpegPath, ['-hide_banner', '-encoders'])
    nativeVideoAvailable = encoders.stdout.includes('libx264')
  } catch {
    // Native coverage is optional outside the wrapped backend test command.
  }
})()

async function createVideo(path: string, duration: number, width: number, height: number, rate: number, gop: number) {
  if (!ffmpegPath) throw new Error('FFmpeg is unavailable')
  await run(ffmpegPath, [
    '-nostdin', '-v', 'error', '-y', '-f', 'lavfi', '-i',
    `testsrc2=s=${width}x${height}:r=${rate}:d=${duration}`,
    '-c:v', 'libx264', '-threads:v', '1', '-preset', 'ultrafast', '-crf', width > 1000 ? '43' : '38',
    '-g', String(gop), '-keyint_min', String(gop), '-sc_threshold', '0', '-movflags', '+faststart', path,
  ], { timeout: 90_000, maxBuffer: 1024 * 1024 })
}

async function sample(
  source: Buffer,
  adaptiveFace: boolean,
  onDimensions?: (dimensions: { width: number; height: number }) => void,
) {
  const ranges: Array<[number, number]> = []
  const frames = await sampleVideo({
    total: source.length,
    signal: new AbortController().signal,
    adaptiveFace,
    onDimensions,
    read: async ({ start, end }) => {
      ranges.push([start, end])
      return source.subarray(start, end + 1)
    },
  })
  assert.ok(ranges.length <= 10)
  assert.ok(ranges.every(([start, end]) =>
    start >= 0 && end >= start && end < source.length && end - start + 1 <= 1024 * 1024))
  assert.ok(ranges.reduce((sum, [start, end]) => sum + end - start + 1, 0) <= 8 * 1024 * 1024)
  assert.ok(frames.length > 0 && frames.length <= (adaptiveFace ? 12 : 8))
  return frames
}

test.skipIf(!nativeVideoAvailable)('native v2 spaces adaptive targets across the full duration at 10 s, 60 s, and 10 min', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'native-video-v2-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  for (const duration of [10, 60, 600]) {
    const path = join(dir, `${duration}.mp4`)
    await createVideo(path, duration, 160, 120, 1, 10)
    const source = await readFile(path)
    const adaptive = await sample(source, true)
    const timestamps = adaptive.map(frame => frame.timestampMs)
    assert.ok(timestamps.every((timestamp, index) => index === 0 || timestamp - timestamps[index - 1] >= 2000))
    assert.ok(Math.max(...timestamps) >= duration * 1000 - 2000)
    const quartiles = new Set(timestamps.map(timestamp => Math.min(3, Math.floor(timestamp / (duration * 250)))))
    assert.ok(quartiles.size >= 3)
  }
}, 120_000)

test.skipIf(!nativeVideoAvailable)('native v2 rolls the remaining decode budget into one 100-frame GOP', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'native-video-long-gop-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'single.mp4')
  await createVideo(path, 10, 160, 120, 10, 100)
  const frames = await sample(await readFile(path), true)
  assert.deepEqual(frames.map(frame => frame.timestampMs), [0, 2000, 4000, 6000, 8000])
})

test.skipIf(!nativeVideoAvailable)('native v2 packs unaligned RGBA rows at the face preview edge', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'native-video-stride-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  for (const [width, height] of [[426, 240], [540, 960]] as const) {
    const path = join(dir, `${width}.mp4`)
    await createVideo(path, 6, width, height, 12, 24)
    const source = await readFile(path)
    const frames = await videoFrames({ total: source.length, signal: new AbortController().signal,
      adaptiveFace: true, edge: 1536, read: async ({ start, end }) => source.subarray(start, end + 1) })
    assert.deepEqual(frames.map(frame => frame.timestampMs).sort((left, right) => left - right), [0, 2000, 4000])
    assert.ok(frames.every(frame => frame.width === width && frame.height === height))
  }
})

test.skipIf(!nativeVideoAvailable)('aligned 1080p decoder surfaces stop at the pixel budget without discarding valid frames', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'native-video-aligned-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'aligned.mp4')
  await createVideo(path, 8, 1080, 1920, 30, 240)
  const frames = await sample(await readFile(path), true)
  assert.ok(frames.length >= 2)
  assert.ok(frames.every((frame, index) => !index || frame.timestampMs >= frames[index - 1].timestampMs))
}, 30_000)

test.skipIf(!nativeVideoAvailable)('native v2 keeps short 4K decoding inside the partial coverage budgets', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'native-video-4k-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, '4k.mp4')
  await createVideo(path, 6, 3840, 2160, 4, 8)
  const source = await readFile(path)
  const frames = await sample(source, true)
  assert.ok(frames.length <= 12)
})

test.skipIf(!nativeVideoAvailable)('native v2 handles VFR timestamps and display rotation', async () => {
  if (!ffmpegPath) throw new Error('FFmpeg is unavailable')
  const dir = await mkdtemp(join(tmpdir(), 'native-video-metadata-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const variableRate = join(dir, 'vfr.mkv')
  await run(ffmpegPath, [
    '-nostdin', '-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=160x120:r=10:d=4',
    '-vf', "setpts='if(lt(N,10),N,2*N-11)'", '-fps_mode', 'passthrough', '-c:v', 'libx264',
    '-threads:v', '1', '-preset', 'ultrafast', '-g', '10', '-sc_threshold', '0', '-f', 'matroska', variableRate,
  ], { timeout: 90_000, maxBuffer: 1024 * 1024 })
  const vfrFrames = await sample(await readFile(variableRate), true)
  assert.ok(vfrFrames.every((frame, index) => index === 0 || frame.timestampMs >= vfrFrames[index - 1].timestampMs))
  assert.equal(new Set(vfrFrames.map(frame => frame.timestampMs)).size, vfrFrames.length)

  const original = join(dir, 'original.mp4')
  const rotated = join(dir, 'rotated.mp4')
  await createVideo(original, 2, 320, 160, 10, 10)
  try {
    await run(ffmpegPath, ['-nostdin', '-v', 'error', '-y', '-display_rotation', '90', '-i', original, '-c', 'copy', rotated], {
      timeout: 90_000,
      maxBuffer: 1024 * 1024,
    })
  } catch {
    await run(ffmpegPath, ['-nostdin', '-v', 'error', '-y', '-i', original, '-c', 'copy', '-metadata:s:v:0', 'rotate=90', rotated], {
      timeout: 90_000,
      maxBuffer: 1024 * 1024,
    })
  }
  const dimensions: Array<{ width: number; height: number }> = []
  const rotatedFrames = await sample(await readFile(rotated), true, value => dimensions.push(value))
  assert.ok(rotatedFrames.length > 0)
  assert.deepEqual(dimensions, [{ width: 160, height: 320 }])
})

test.skipIf(!nativeVideoAvailable)('native v2 keeps missing-duration streams on the forward-only batches', async () => {
  if (!ffmpegPath) throw new Error('FFmpeg is unavailable')
  const dir = await mkdtemp(join(tmpdir(), 'native-video-live-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'live.mkv')
  await run(ffmpegPath, [
    '-nostdin', '-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=160x120:r=4:d=20',
    '-c:v', 'libx264', '-threads:v', '1', '-preset', 'ultrafast', '-g', '8', '-sc_threshold', '0',
    '-f', 'matroska', '-live', '1', path,
  ], { timeout: 90_000, maxBuffer: 1024 * 1024 })
  const frames = await sample(await readFile(path), true)
  assert.ok(frames.length > 0 && frames.length <= 8)
})

test.skipIf(!nativeVideoAvailable)('native v2 keeps partial samples when truncated input ends sampling early', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'native-video-truncated-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'truncated.mp4')
  await createVideo(path, 20, 160, 120, 2, 8)
  const complete = await readFile(path)
  const truncated = complete.subarray(0, Math.floor(complete.length * 0.6))
  // WHY: The helper flags the truncation (non-zero exit); the reader keeps the
  // usable partial samples instead of failing the whole job (see video-reader.ts).
  const frames = await sample(truncated, true)
  assert.ok(frames.length > 0)
  assert.ok(Math.max(...frames.map(frame => frame.timestampMs)) < 20_000)
})

test.skipIf(!nativeVideoAvailable)('native helper cancellation reaps its blocked provider read', async () => {
  const controller = new AbortController()
  const reason = new Error('native video cancelled')
  let didStart!: () => void
  const started = new Promise<void>(resolve => { didStart = resolve })
  const result = videoFrames({
    total: 512 * 1024,
    read: async () => {
      didStart()
      return await new Promise<Buffer>(() => {})
    },
    signal: controller.signal,
    adaptiveFace: true,
  })
  await started
  controller.abort(reason)
  await assert.rejects(result, error => error === reason)
})
