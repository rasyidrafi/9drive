import { afterAll, test } from 'bun:test'
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import sharp from 'sharp'
import { sampleVideo } from '../src/modules/media-frames/sample.js'
import { selectFrames } from '../src/modules/ai/frame-selection.js'
import {
  assertCostCapture,
  EVENT_MODE_POLICY_ID,
  FROZEN_BASELINE_POLICY_ID,
  localFixtureScenarios,
  type LocalFixtureScenario,
  type Metric,
  runScenarioObservation,
} from './ai/adaptive-face-local-fixtures.js'

const execFileAsync = promisify(execFile)
const assetRoot = await mkdtemp(join(tmpdir(), 'native-video-events-fixtures-'))
const toolsDir = await mkdtemp(join(tmpdir(), 'native-video-events-helper-'))
const previousPath = process.env.PATH
let helperBuilt = false
let ffmpegPath: string | undefined

afterAll(async () => {
  if (previousPath === undefined) delete process.env.PATH
  else process.env.PATH = previousPath
  await rm(assetRoot, { recursive: true, force: true })
  await rm(toolsDir, { recursive: true, force: true })
})

async function commandAvailable(command: string): Promise<boolean> {
  try {
    await execFileAsync('which', [command])
    return true
  } catch {
    return false
  }
}

async function probeVideoBuildPrerequisites(): Promise<
  { ffmpegPath: string; buildEnv: NodeJS.ProcessEnv } | undefined
> {
  const source = await readFile(new URL('../native/video.c', import.meta.url), 'utf8')
  if (!source.includes('face-events-v1')) return undefined
  if (!(await commandAvailable('ffmpeg'))) return undefined
  const resolvedFfmpeg = (await execFileAsync('which', ['ffmpeg'])).stdout.trim()
  const encoders = (await execFileAsync(resolvedFfmpeg, ['-hide_banner', '-encoders'], {
    maxBuffer: 1024 * 1024,
  })).stdout
  if (!encoders.includes('libx264')) return undefined
  if (!(await commandAvailable(process.env.CC ?? 'cc'))) return undefined
  if (!(await commandAvailable('pkg-config'))) return undefined
  const prefix = dirname(dirname(resolvedFfmpeg))
  const pkgConfigPath = join(prefix, 'lib/pkgconfig/libavformat.pc')
  const buildEnv: NodeJS.ProcessEnv = { ...process.env }
  if (existsSync(pkgConfigPath)) {
    buildEnv.PKG_CONFIG_PATH = [join(prefix, 'lib/pkgconfig'), buildEnv.PKG_CONFIG_PATH]
      .filter((entry): entry is string => entry !== undefined)
      .join(':')
  }
  try {
    await execFileAsync(
      'pkg-config',
      ['--exists', 'libavformat', 'libavcodec', 'libavutil', 'libswscale'],
      { env: buildEnv },
    )
  } catch {
    return undefined
  }
  return { ffmpegPath: resolvedFfmpeg, buildEnv }
}

const prerequisites = await probeVideoBuildPrerequisites()
if (prerequisites) {
  ffmpegPath = prerequisites.ffmpegPath
  const libdir = (await execFileAsync('pkg-config', ['--variable=libdir', 'libavformat'], {
    env: prerequisites.buildEnv,
  })).stdout.trim()
  prerequisites.buildEnv.LD_RUN_PATH = libdir
  // WHY: Compile the checked-out C directly so a globally installed older helper cannot mask it.
  await execFileAsync(
    'sh',
    [
      fileURLToPath(new URL('../native/build.sh', import.meta.url)),
      join(toolsDir, '9drive-video'),
    ],
    { env: prerequisites.buildEnv },
  )
  process.env.PATH = `${toolsDir}:${previousPath ?? ''}`
  helperBuilt = true
}

function stateFrame(width: number, height: number, state: 'alpha' | 'beta'): Buffer {
  const first = state === 'alpha' ? [210, 85, 45] : [20, 150, 190]
  const second = state === 'alpha' ? [235, 205, 35] : [40, 208, 90]
  const frame = Buffer.alloc(width * height * 3)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const color = (Math.floor(x / 4) + Math.floor(y / 4)) % 2 === 0 ? first : second
      const offset = (y * width + x) * 3
      frame[offset] = color[0] ?? 0
      frame[offset + 1] = color[1] ?? 0
      frame[offset + 2] = color[2] ?? 0
    }
  }
  return frame
}

async function encodeRawVideo({
  path,
  width,
  height,
  fps,
  gop,
  frameCount,
  frame,
}: {
  path: string
  width: number
  height: number
  fps: number
  gop: number
  frameCount: number
  frame: (index: number) => Buffer
}): Promise<void> {
  if (!ffmpegPath) throw new Error('FFmpeg is unavailable')
  const child = spawn(ffmpegPath, [
    '-hide_banner', '-nostdin', '-v', 'error', '-y',
    '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s:v', `${width}x${height}`,
    '-r', String(fps), '-i', 'pipe:0',
    '-an', '-c:v', 'libx264', '-threads:v', '1', '-preset', 'ultrafast', '-crf', '30',
    '-g', String(gop), '-keyint_min', String(gop), '-sc_threshold', '0', '-bf', '0',
    '-pix_fmt', 'yuv420p', '-map_metadata', '-1', '-movflags', '+faststart',
    '-fflags', '+bitexact', path,
  ], { stdio: ['pipe', 'ignore', 'ignore'] })
  let spawnFailure: Error | undefined
  child.on('error', (error) => {
    spawnFailure = error
  })
  child.stdin.on('error', () => undefined)
  for (let index = 0; index < frameCount; index++) {
    if (!child.stdin.write(frame(index))) await once(child.stdin, 'drain')
  }
  child.stdin.end()
  const [exitCode] = (await once(child, 'close')) as [number | null, NodeJS.Signals | null]
  if (spawnFailure) throw spawnFailure
  if (exitCode !== 0) throw new Error(`ffmpeg raw encode failed with exit code ${String(exitCode)}`)
}

function meanRgb(bytes: Buffer, channels: 3 | 4): [number, number, number] {
  let red = 0
  let green = 0
  let blue = 0
  const pixels = bytes.length / channels
  for (let offset = 0; offset + channels <= bytes.length; offset += channels) {
    red += bytes[offset] ?? 0
    green += bytes[offset + 1] ?? 0
    blue += bytes[offset + 2] ?? 0
  }
  return [red / pixels, green / pixels, blue / pixels]
}

function classifyMean(rgb: [number, number, number]): 'alpha' | 'beta' {
  const distance = (prototype: [number, number, number]) =>
    Math.hypot(rgb[0] - prototype[0], rgb[1] - prototype[1], rgb[2] - prototype[2])
  return distance(ALPHA_MEAN) <= distance(BETA_MEAN) ? 'alpha' : 'beta'
}

async function classifyEncoded(encoded: Buffer): Promise<'alpha' | 'beta'> {
  const { data, info } = await sharp(encoded)
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true })
  assert.equal(info.channels, 4)
  return classifyMean(meanRgb(data, 4))
}

const ALPHA_MEAN = meanRgb(stateFrame(96, 54, 'alpha'), 3)
const BETA_MEAN = meanRgb(stateFrame(96, 54, 'beta'), 3)

function classifyRgba(rgba: Buffer): 'alpha' | 'beta' {
  return classifyMean(meanRgb(rgba, 4))
}

function videoScenario(id: string): LocalFixtureScenario {
  const found = localFixtureScenarios.find((entry) => entry.id === id)
  if (!found) throw new Error(`Unknown fixture scenario: ${id}`)
  return found
}

function measured(metric: Metric<number>): number {
  if (metric.status !== 'measured') throw new Error(`Expected a measured metric, got ${metric.status}`)
  return metric.value
}

test.skipIf(!helperBuilt)(
  'native events retain short and intermediate fixture events without extra range traffic',
  async () => {
    for (const id of ['video-short-brief-event', 'video-intermediate-brief-event']) {
      const entry = videoScenario(id)
      const baseline = await runScenarioObservation(entry, assetRoot, FROZEN_BASELINE_POLICY_ID)
      const eventMode = await runScenarioObservation(entry, assetRoot, EVENT_MODE_POLICY_ID)
      assertCostCapture(eventMode)
      const event = eventMode.events['brief-subject']
      assert.ok(event)
      assert.equal(event.sampled, 'observed')
      assert.equal(event.delivered, 'observed')
      assert.ok(eventMode.selection.deliveredStates.includes('beta'))
      assert.ok(eventMode.selection.deliveredTimestampsMs.length <= 12)
      assert.ok(
        eventMode.selection.deliveredTimestampsMs.every(
          (timestamp, index, all) => index === 0 || timestamp >= (all[index - 1] ?? 0),
        ),
      )
      assert.ok(
        measured(eventMode.metrics.localRangeRequests) <=
          measured(baseline.metrics.localRangeRequests),
      )
      assert.ok(
        measured(eventMode.metrics.localRangeBytes) <= measured(baseline.metrics.localRangeBytes),
      )
      assert.ok(
        measured(eventMode.metrics.maxLocalRangeBytes) <=
          measured(baseline.metrics.maxLocalRangeBytes),
      )
    }
  },
  120_000,
)

test.skipIf(!helperBuilt)(
  'native events reduce redundant static video views without extra range traffic',
  async () => {
    const entry = videoScenario('video-static-redundant-brief-event')
    const baseline = await runScenarioObservation(entry, assetRoot, FROZEN_BASELINE_POLICY_ID)
    const eventMode = await runScenarioObservation(entry, assetRoot, EVENT_MODE_POLICY_ID)
    assertCostCapture(eventMode)
    const event = eventMode.events['brief-subject']
    assert.ok(event)
    assert.equal(event.sampled, 'observed')
    assert.equal(event.delivered, 'observed')
    assert.ok(eventMode.selection.deliveredStates.includes('beta'))
    assert.ok(eventMode.selection.deliveredTimestampsMs.length <= 12)
    assert.ok(
      eventMode.selection.deliveredTimestampsMs.length <
        baseline.selection.deliveredTimestampsMs.length,
    )
    assert.ok(eventMode.redundantSameViewFrames < baseline.redundantSameViewFrames)
    assert.ok(
      measured(eventMode.metrics.localRangeRequests) <=
        measured(baseline.metrics.localRangeRequests),
    )
    assert.ok(
      measured(eventMode.metrics.localRangeBytes) <= measured(baseline.metrics.localRangeBytes),
    )
    assert.ok(
      measured(eventMode.metrics.maxLocalRangeBytes) <=
        measured(baseline.metrics.maxLocalRangeBytes),
    )
  },
  120_000,
)

test.skipIf(!helperBuilt)(
  'native events cover a known-duration span with actual timestamps and regions',
  async () => {
    if (!ffmpegPath) throw new Error('FFmpeg is unavailable')
    const dir = await mkdtemp(join(tmpdir(), 'native-video-events-span-'))
    try {
      const path = join(dir, 'span.mp4')
      await execFileAsync(ffmpegPath, [
        '-nostdin', '-v', 'error', '-y', '-f', 'lavfi', '-i',
        'testsrc2=s=160x120:r=1:d=10',
        '-c:v', 'libx264', '-threads:v', '1', '-preset', 'ultrafast', '-crf', '38',
        '-g', '10', '-keyint_min', '10', '-sc_threshold', '0', '-movflags', '+faststart', path,
      ], { timeout: 90_000, maxBuffer: 1024 * 1024 })
      const source = await readFile(path)
      const dimensions: Array<{ width: number; height: number }> = []
      const frames = await sampleVideo({
        total: source.length,
        signal: new AbortController().signal,
        edge: 1536,
        adaptiveFace: true,
        faceSampling: 'events-v1',
        onDimensions: (value) => dimensions.push(value),
        read: async ({ start, end }) => source.subarray(start, end + 1),
      })
      assert.deepEqual(dimensions, [{ width: 160, height: 120 }])
      assert.ok(frames.length >= 1 && frames.length <= 12)
      const timestamps = frames.map((frame) => frame.timestampMs)
      assert.ok(timestamps.every((timestamp, index) => index === 0 || timestamp > (timestamps[index - 1] ?? 0)))
      assert.ok(Math.max(...timestamps) >= 8000)
      for (const frame of frames) {
        assert.equal(frame.faceSampling?.mode, 'events-v1')
        assert.equal(frame.faceSampling?.timestampMs, frame.timestampMs)
        assert.ok(frame.faceSampling?.regionId !== undefined)
        assert.ok(/^[0-9]+$/.test(frame.faceSampling?.regionId ?? ''))
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  },
  120_000,
)

test.skipIf(!helperBuilt)(
  'native events deliver long-GOP A/B/A with genuine ABA after opening IDR replay',
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'native-video-events-aba-'))
    try {
      const width = 96
      const height = 54
      const alpha = stateFrame(width, height, 'alpha')
      const beta = stateFrame(width, height, 'beta')
      const path = join(dir, 'aba.mp4')
      await encodeRawVideo({
        path,
        width,
        height,
        fps: 10,
        gop: 100,
        frameCount: 100,
        frame: (index) => (index === 0 || index >= 70 ? alpha : beta),
      })
      const source = await readFile(path)
      const signal = new AbortController().signal
      const sampled = await sampleVideo({
        total: source.length,
        signal,
        edge: 1536,
        adaptiveFace: true,
        faceSampling: 'events-v1',
        read: async ({ start, end }) => source.subarray(start, end + 1),
      })
      assert.ok(sampled.length >= 1 && sampled.length <= 12)
      assert.equal(classifyRgba(sampled[0]?.rgba ?? Buffer.alloc(0)), 'alpha')
      const returning = sampled.find((frame) => frame.timestampMs >= 7000)
      assert.ok(returning, 'expected the returning late alpha frame')
      assert.equal(classifyRgba(returning.rgba), 'alpha')
      assert.equal(returning.faceSampling?.eventKind, 'reappearance')
      assert.equal(returning.faceSampling?.aba, true)
      assert.equal(returning.faceSampling?.matchedEventId, 1)
      assert.equal(returning.faceSampling?.matchedStateId, 1)
      assert.ok((returning.faceSampling?.ordinal ?? 512) <= 511)
      const delivered = await selectFrames(sampled, {
        task: 'face.analysis',
        video: true,
        adaptiveFace: true,
        faceSampling: 'events-v1',
        signal,
      })
      assert.equal(delivered.length, 3)
      assert.equal(delivered[0]?.timestampMs, 0)
      const middleTimestamp = delivered[1]?.timestampMs ?? 0
      assert.ok(middleTimestamp > 0 && middleTimestamp < 7000)
      assert.ok((delivered[2]?.timestampMs ?? 0) >= 7000)
      const deliveredStates: Array<'alpha' | 'beta'> = []
      for (const { encoded } of delivered) deliveredStates.push(await classifyEncoded(encoded))
      assert.deepEqual(deliveredStates, ['alpha', 'beta', 'alpha'])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  },
  120_000,
)

test.skipIf(!helperBuilt)(
  'native events preserve a late single-GOP event under 512 observations without range growth',
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'native-video-events-long-'))
    try {
      const width = 96
      const height = 54
      const alpha = stateFrame(width, height, 'alpha')
      const beta = stateFrame(width, height, 'beta')
      const betaTimestampMs = 98_200
      const path = join(dir, 'long.mp4')
      await encodeRawVideo({
        path,
        width,
        height,
        fps: 10,
        gop: 1200,
        frameCount: 1200,
        frame: (index) => (index === 982 ? beta : alpha),
      })
      const source = await readFile(path)
      const sample = async (faceSampling?: 'events-v1') => {
        let requests = 0
        let bytes = 0
        let maxBytes = 0
        const frames = await sampleVideo({
          total: source.length,
          signal: new AbortController().signal,
          edge: 1536,
          adaptiveFace: true,
          ...(faceSampling === undefined ? {} : { faceSampling }),
          read: async ({ start, end }) => {
            requests += 1
            const length = end - start + 1
            bytes += length
            maxBytes = Math.max(maxBytes, length)
            return source.subarray(start, end + 1)
          },
        })
        return { frames, requests, bytes, maxBytes }
      }
      const legacy = await sample()
      const events = await sample('events-v1')
      assert.ok(legacy.frames.some((frame) => frame.timestampMs === betaTimestampMs))
      assert.ok(events.frames.length >= 1 && events.frames.length <= 12)
      assert.ok(events.frames.every((frame) => frame.faceSampling?.mode === 'events-v1'))
      assert.ok(events.frames.every((frame) => (frame.faceSampling?.ordinal ?? 512) <= 511))
      const late = events.frames.find((frame) => frame.timestampMs === betaTimestampMs)
      assert.ok(late, 'expected the late beta frame at the legacy target')
      assert.equal(classifyRgba(late.rgba), 'beta')
      assert.ok(events.requests >= 1 && events.requests <= 12)
      assert.ok(events.bytes > 0 && events.bytes <= 8 * 1024 * 1024)
      assert.ok(events.requests <= legacy.requests)
      assert.ok(events.bytes <= legacy.bytes)
      assert.ok(events.maxBytes <= legacy.maxBytes)
      const delivered = await selectFrames(events.frames, {
        task: 'face.analysis',
        video: true,
        adaptiveFace: true,
        faceSampling: 'events-v1',
        signal: new AbortController().signal,
      })
      const lateDelivered = delivered.find((frame) => frame.timestampMs === betaTimestampMs)
      assert.ok(lateDelivered, 'expected the late beta event in delivered frames')
      assert.equal(await classifyEncoded(lateDelivered.encoded), 'beta')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  },
  120_000,
)
