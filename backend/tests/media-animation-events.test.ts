import { afterAll, test } from 'bun:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { animationFrames, type FaceSamplingReport } from '../src/modules/media-frames/animation.js'
import { sampleAnimation, type Frame } from '../src/modules/media-frames/sample.js'
import {
  adaptiveFaceMaxDecodedPixels,
  planFaceSamplingBudget,
} from '../src/modules/media-frames/timeline.js'
import {
  localFixtureScenarios,
  prepareScenarioFixture,
  type LocalFixtureScenario,
  type PreparedFixture,
} from './ai/adaptive-face-local-fixtures.js'

type Rgb = readonly [number, number, number]

const assetRoot = await mkdtemp(join(tmpdir(), 'adaptive-face-events-'))
afterAll(async () => {
  await rm(assetRoot, { recursive: true, force: true })
})

const preparedFixtures = new Map<string, Promise<PreparedFixture>>()

function scenario(id: string): LocalFixtureScenario {
  const found = localFixtureScenarios.find((entry) => entry.id === id)
  if (!found) throw new Error(`Unknown local fixture scenario: ${id}`)
  return found
}

function prepareFixture(id: string): Promise<PreparedFixture> {
  const existing = preparedFixtures.get(id)
  if (existing) return existing
  const running = prepareScenarioFixture(scenario(id), assetRoot)
  preparedFixtures.set(id, running)
  return running
}

type RunResult = {
  frames: Frame[]
  report: FaceSamplingReport | undefined
  reachable: number | undefined
  reachableCalls: number[]
}

async function runEventAnimation(
  input: Buffer,
  mime: string,
  options: {
    edge?: 384 | 1536
    requireComplete?: boolean
    signal?: AbortSignal
  } = {},
): Promise<RunResult> {
  let report: FaceSamplingReport | undefined
  let reachable: number | undefined
  const reachableCalls: number[] = []
  const frames = await animationFrames(input, {
    mime,
    signal: options.signal ?? new AbortController().signal,
    options: {
      edge: options.edge ?? 384,
      requireComplete: options.requireComplete ?? true,
      adaptiveFace: true,
      faceSampling: 'events-v1',
      onReachableDisplays: (count) => {
        reachable = count
        reachableCalls.push(count)
      },
      onFaceSamplingReport: (value) => {
        report = value
      },
    },
  })
  return { frames, report, reachable, reachableCalls }
}

function pixelAt(frame: Frame, x: number, y: number): number[] {
  const offset = (y * frame.width + x) * 4
  return [...frame.rgba.subarray(offset, offset + 4)]
}

type GifPart = {
  x: number
  y: number
  width: number
  height: number
  pixels: number[]
  delay: number
  disposal?: number
  transparent?: number
  localPalette?: number[]
  interlaced?: boolean
}

// A tiny deterministic GIF writer. A clear code before each pixel keeps all
// codes three bits wide, independent of LZW dictionary growth.
function gif(
  width: number,
  height: number,
  parts: GifPart[],
  background = 3,
): Buffer {
  const palette = [0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255]
  const header = Buffer.from([
    ...Buffer.from('GIF89a'),
    width & 255,
    width >> 8,
    height & 255,
    height >> 8,
    0x81,
    background,
    0,
    ...palette,
  ])
  const frames = parts.map((part) => {
    const descriptor = Buffer.alloc(10)
    descriptor[0] = 0x2c
    descriptor.writeUInt16LE(part.x, 1)
    descriptor.writeUInt16LE(part.y, 3)
    descriptor.writeUInt16LE(part.width, 5)
    descriptor.writeUInt16LE(part.height, 7)
    descriptor[9] = (part.localPalette ? 0x81 : 0) | (part.interlaced ? 0x40 : 0)
    const control = Buffer.from([
      0x21,
      0xf9,
      4,
      ((part.disposal ?? 0) << 2) | (part.transparent === undefined ? 0 : 1),
      (part.delay / 10) & 255,
      (part.delay / 10) >> 8,
      part.transparent ?? 0,
      0,
    ])
    let pixels = part.pixels
    if (part.interlaced) {
      const rows: number[] = []
      for (const [start, step] of [
        [0, 8],
        [4, 8],
        [2, 4],
        [1, 2],
      ] as const) {
        for (let y = start; y < part.height; y += step)
          rows.push(...part.pixels.slice(y * part.width, (y + 1) * part.width))
      }
      pixels = rows
    }
    let bits = 0
    let pending = 0
    const bytes: number[] = []
    for (const code of [...pixels.flatMap((pixel) => [4, pixel]), 5]) {
      bits |= code << pending
      pending += 3
      while (pending >= 8) {
        bytes.push(bits & 255)
        bits >>= 8
        pending -= 8
      }
    }
    if (pending) bytes.push(bits)
    const blocks: number[] = [2]
    for (let index = 0; index < bytes.length; index += 255) {
      const data = bytes.slice(index, index + 255)
      blocks.push(data.length, ...data)
    }
    blocks.push(0)
    return Buffer.concat([
      control,
      descriptor,
      Buffer.from(part.localPalette ?? []),
      Buffer.from(blocks),
    ])
  })
  return Buffer.concat([header, ...frames, Buffer.from([0x3b])])
}

const u24 = (value: number) => {
  const result = Buffer.alloc(3)
  result.writeUIntLE(value, 0, 3)
  return result
}

function webpChunk(tag: string, payload: Buffer): Buffer {
  const result = Buffer.alloc(8 + payload.length + (payload.length & 1))
  result.write(tag, 0, 4, 'ascii')
  result.writeUInt32LE(payload.length, 4)
  payload.copy(result, 8)
  return result
}

function riff(chunks: Buffer[]): Buffer {
  const body = Buffer.concat([Buffer.from('WEBP'), ...chunks])
  const header = Buffer.alloc(8)
  header.write('RIFF', 0, 4, 'ascii')
  header.writeUInt32LE(body.length, 4)
  return Buffer.concat([header, body])
}

function riffChunks(input: Buffer): Buffer[] {
  const result: Buffer[] = []
  for (let at = 12; at < input.length; ) {
    const length = input.readUInt32LE(at + 4)
    const next = at + 8 + length + (length & 1)
    result.push(input.subarray(at, next))
    at = next
  }
  return result
}

type WebpPart = {
  x: number
  y: number
  width: number
  height: number
  rgba: number[] | Buffer
  delay: number
  noBlend?: boolean
  dispose?: boolean
}

async function webp(width: number, height: number, parts: WebpPart[]): Promise<Buffer> {
  const vp8x = Buffer.alloc(10)
  vp8x[0] = 0x12
  u24(width - 1).copy(vp8x, 4)
  u24(height - 1).copy(vp8x, 7)
  const anim = Buffer.from([13, 29, 47, 191, 0, 0])
  const frames = await Promise.all(
    parts.map(async (part) => {
      assert.equal(part.rgba.length, part.width * part.height * 4)
      const source = await sharp(Buffer.from(part.rgba), {
        raw: { width: part.width, height: part.height, channels: 4 },
      })
        .webp({ lossless: true })
        .toBuffer()
      const header = Buffer.concat([
        u24(part.x / 2),
        u24(part.y / 2),
        u24(part.width - 1),
        u24(part.height - 1),
        u24(part.delay),
        Buffer.from([(part.noBlend ? 2 : 0) | (part.dispose ? 1 : 0)]),
      ])
      const image = riffChunks(source).filter((chunk) =>
        ['ALPH', 'VP8 ', 'VP8L'].includes(chunk.toString('ascii', 0, 4)),
      )
      return webpChunk('ANMF', Buffer.concat([header, ...image]))
    }),
  )
  return riff([webpChunk('VP8X', vp8x), webpChunk('ANIM', anim), ...frames])
}

async function withP3Profile(input: Buffer): Promise<Buffer> {
  const profileSource = await sharp({
    create: { width: 2, height: 2, channels: 4, background: 'red' },
  })
    .withIccProfile('p3')
    .webp({ lossless: true })
    .toBuffer()
  const profile = riffChunks(profileSource).find(
    (chunk) => chunk.toString('ascii', 0, 4) === 'ICCP',
  )
  assert.ok(profile)
  const chunks = riffChunks(input)
  const first = Buffer.from(chunks[0] ?? [])
  first[8] |= 0x20
  return riff([first, profile, ...chunks.slice(1)])
}

function solid(width: number, height: number, rgba: number[]): number[] {
  return Array.from({ length: width * height }, () => rgba).flat()
}

function checkerRgba(
  width: number,
  height: number,
  colorA: Rgb,
  colorB: Rgb,
  size = 4,
  phase = 0,
): Buffer {
  const rgba = Buffer.alloc(width * height * 4)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const even =
        ((Math.floor((x + phase) / size) + Math.floor((y + phase) / size)) & 1) === 0
      const color = even ? colorA : colorB
      const offset = (y * width + x) * 4
      rgba[offset] = color[0]
      rgba[offset + 1] = color[1]
      rgba[offset + 2] = color[2]
      rgba[offset + 3] = 255
    }
  }
  return rgba
}

function patternRgba(width: number, height: number, pixel: (x: number, y: number) => Rgb): Buffer {
  const rgba = Buffer.alloc(width * height * 4)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const color = pixel(x, y)
      const offset = (y * width + x) * 4
      rgba[offset] = color[0]
      rgba[offset + 1] = color[1]
      rgba[offset + 2] = color[2]
      rgba[offset + 3] = 255
    }
  }
  return rgba
}

const FACE_STRESS_PATTERN_COUNT = 256
const FACE_STRESS_DISPLAY_COUNT = 4096
const FACE_STRESS_WIDTH = 96
const FACE_STRESS_HEIGHT = 54
const FACE_STRESS_LEVELS = [108, 128, 148] as const

function faceStressRandom(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let value = state
    value = Math.imul(value ^ (value >>> 15), value | 1)
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61)
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296
  }
}

function faceStressPattern(pattern: number): Buffer {
  const random = faceStressRandom(pattern + 1)
  const base = new Uint8Array(96)
  for (let row = 0; row < 8; row++) {
    const values = [0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2]
    for (let index = values.length - 1; index > 0; index--) {
      const swap = Math.floor(random() * (index + 1))
      const current = values[index]
      values[index] = values[swap] ?? 0
      values[swap] = current ?? 0
    }
    for (let column = 0; column < 12; column++) {
      base[row * 12 + column] = values[column] ?? 0
    }
  }
  const rgba = Buffer.alloc(FACE_STRESS_WIDTH * FACE_STRESS_HEIGHT * 4)
  for (let y = 0; y < FACE_STRESS_HEIGHT; y++) {
    for (let x = 0; x < FACE_STRESS_WIDTH; x++) {
      const column = Math.min(
        11,
        Math.floor((x * 12) / FACE_STRESS_WIDTH),
      )
      const row = Math.min(7, Math.floor((y * 8) / FACE_STRESS_HEIGHT))
      const tile = row * 12 + column
      const level = base[tile] ?? 0
      const lumaBase = FACE_STRESS_LEVELS[level] ?? 128
      const checker = ((x + y + level) & 1) === 0 ? -10 : 10
      const luma = lumaBase + checker
      const offset = (y * FACE_STRESS_WIDTH + x) * 4
      rgba[offset] = luma
      rgba[offset + 1] = luma
      rgba[offset + 2] = luma
      rgba[offset + 3] = 255
    }
  }
  return rgba
}

async function faceStressWebp(): Promise<Buffer> {
  const vp8x = Buffer.alloc(10)
  vp8x[0] = 0x12
  u24(FACE_STRESS_WIDTH - 1).copy(vp8x, 4)
  u24(FACE_STRESS_HEIGHT - 1).copy(vp8x, 7)
  const anim = Buffer.from([13, 29, 47, 191, 0, 0])
  const frames = await Promise.all(
    Array.from({ length: FACE_STRESS_PATTERN_COUNT }, async (_unused, pattern) => {
      const source = await sharp(faceStressPattern(pattern), {
        raw: { width: FACE_STRESS_WIDTH, height: FACE_STRESS_HEIGHT, channels: 4 },
      })
        .webp({ lossless: true })
        .toBuffer()
      const header = Buffer.concat([
        u24(0),
        u24(0),
        u24(FACE_STRESS_WIDTH - 1),
        u24(FACE_STRESS_HEIGHT - 1),
        u24(100),
        Buffer.from([0]),
      ])
      const image = riffChunks(source).filter((chunk) =>
        ['ALPH', 'VP8 ', 'VP8L'].includes(chunk.toString('ascii', 0, 4)),
      )
      return webpChunk('ANMF', Buffer.concat([header, ...image]))
    }),
  )
  const repeated: Buffer[] = []
  for (let index = 0; index < FACE_STRESS_DISPLAY_COUNT; index++) {
    const frame = frames[index % frames.length]
    assert.ok(frame)
    repeated.push(frame)
  }
  return riff([webpChunk('VP8X', vp8x), webpChunk('ANIM', anim), ...repeated])
}

const SCENE_PAIRS: ReadonlyArray<readonly [Rgb, Rgb]> = [
  [[30, 60, 140], [210, 85, 45]],
  [[20, 150, 190], [235, 205, 35]],
  [[40, 208, 90], [80, 60, 220]],
  [[240, 150, 30], [180, 60, 120]],
  [[250, 250, 250], [10, 10, 10]],
  [[128, 0, 128], [20, 200, 200]],
  [[255, 0, 0], [0, 255, 255]],
  [[0, 0, 0], [255, 255, 0]],
  [[255, 128, 0], [0, 64, 255]],
  [[0, 128, 0], [255, 0, 128]],
  [[128, 128, 255], [255, 255, 128]],
  [[80, 0, 0], [128, 255, 128]],
  [[200, 200, 200], [50, 0, 100]],
  [[0, 255, 0], [255, 0, 255]],
]

async function reference(
  input: Buffer,
): Promise<{ frames: Buffer[]; width: number; height: number }> {
  const meta = await sharp(input, { animated: true }).metadata()
  assert.ok(meta.width && meta.pageHeight && meta.pages)
  const raw = await sharp(input, { animated: true })
    .toColourspace('srgb')
    .ensureAlpha()
    .raw()
    .toBuffer()
  const size = meta.width * meta.pageHeight * 4
  return {
    width: meta.width,
    height: meta.pageHeight,
    frames: Array.from({ length: meta.pages }, (_, index) =>
      raw.subarray(index * size, (index + 1) * size),
    ),
  }
}

function equalPixels(actual: Buffer, expected: Buffer, tolerance = 0): void {
  assert.equal(actual.length, expected.length)
  for (let i = 0; i < actual.length; i += 4) {
    assert.ok(
      Math.abs(actual[i + 3] - expected[i + 3]) <= tolerance,
      `alpha at pixel ${i / 4}: ${actual[i + 3]} != ${expected[i + 3]}`,
    )
    if (actual[i + 3] === 0 && expected[i + 3] === 0) continue
    for (let channel = 0; channel < 3; channel++) {
      assert.ok(
        Math.abs(actual[i + channel] - expected[i + channel]) <= tolerance,
        `channel ${channel} at pixel ${i / 4}: ${actual[i + channel]} != ${expected[i + channel]}`,
      )
    }
  }
}

test('event sampling budget reserves every reachable display before ICC render units', () => {
  assert.equal(adaptiveFaceMaxDecodedPixels, 960_000_000)
  assert.deepEqual(
    planFaceSamplingBudget({ frameCount: 30, pixelCount: 160 * 120, hasProfile: false }),
    { pixelUnits: 50_000, reachable: 30, iccRenderBudget: 0 },
  )
  assert.deepEqual(
    planFaceSamplingBudget({
      frameCount: 24,
      pixelCount: 1,
      hasProfile: true,
      pixelBudget: 24,
    }),
    { pixelUnits: 24, reachable: 22, iccRenderBudget: 2 },
  )
  assert.deepEqual(
    planFaceSamplingBudget({
      frameCount: 8,
      pixelCount: 100,
      hasProfile: true,
      pixelBudget: 1000,
    }),
    { pixelUnits: 10, reachable: 8, iccRenderBudget: 2 },
  )
  // The historical reserve still bounds reachable displays for longer clips.
  assert.deepEqual(
    planFaceSamplingBudget({
      frameCount: 12,
      pixelCount: 100,
      hasProfile: true,
      pixelBudget: 1000,
    }),
    { pixelUnits: 10, reachable: 8, iccRenderBudget: 2 },
  )
  assert.deepEqual(
    planFaceSamplingBudget({ frameCount: 0, pixelCount: 100, hasProfile: false, pixelBudget: 1000 }),
    { pixelUnits: 10, reachable: 0, iccRenderBudget: 0 },
  )
  assert.throws(
    () => planFaceSamplingBudget({ frameCount: 1, pixelCount: 0, hasProfile: false }),
    RangeError,
  )
  assert.throws(
    () => planFaceSamplingBudget({ frameCount: -1, pixelCount: 1, hasProfile: false }),
    RangeError,
  )
})

test('event sampling requires both adaptiveFace and the explicit versioned faceSampling mode', async () => {
  const source = gif(2, 2, [
    { x: 0, y: 0, width: 2, height: 2, pixels: Array(4).fill(1), delay: 100 },
    { x: 0, y: 0, width: 2, height: 2, pixels: Array(4).fill(2), delay: 100 },
  ])
  await assert.rejects(
    animationFrames(source, {
      mime: 'image/gif',
      signal: new AbortController().signal,
      options: { edge: 384, requireComplete: true, faceSampling: 'events-v1' },
    }),
    /requires adaptive face sampling/,
  )
  await assert.rejects(
    animationFrames(source, {
      mime: 'image/gif',
      signal: new AbortController().signal,
      options: {
        edge: 384,
        requireComplete: true,
        adaptiveFace: true,
        // @ts-expect-error: verifies the runtime guard for unknown versioned modes.
        faceSampling: 'events-v2',
      },
    }),
    /Unknown face sampling mode/,
  )
})

test('legacy adaptive sampling stays on the frozen path without event metadata', async () => {
  const fixture = await prepareFixture('gif-brief-event')
  let report: FaceSamplingReport | undefined
  let reachable = 0
  const frames = await animationFrames(fixture.bytes, {
    mime: 'image/gif',
    signal: new AbortController().signal,
    options: {
      edge: 1536,
      requireComplete: true,
      adaptiveFace: true,
      onReachableDisplays: (count) => {
        reachable = count
      },
      onFaceSamplingReport: (value) => {
        report = value
      },
    },
  })
  assert.equal(reachable, 30)
  assert.equal(report, undefined)
  assert.deepEqual(
    frames.map((frame) => frame.timestampMs),
    [0, 200, 500, 800, 1000, 1300, 1600, 1900, 2100, 2400, 2700, 2900],
  )
  assert.ok(frames.every((frame) => frame.faceSampling === undefined))
})

for (const id of ['gif-brief-event', 'webp-brief-event']) {
  test(`event sampling observes and promotes the brief beta display in ${id}`, async () => {
    const fixture = await prepareFixture(id)
    const result = await runEventAnimation(fixture.bytes, scenario(id).mimeType, { edge: 1536 })
    const report = result.report
    assert.ok(report)
    assert.equal(report.mode, 'events-v1')
    assert.equal(report.parsed, 30)
    assert.equal(report.retained, 30)
    assert.equal(report.reachable, 30)
    assert.equal(report.observed, 30)
    assert.equal(report.fallback, false)
    assert.equal(report.iccConversions, 0)
    assert.equal(report.iccRenderBudget, 0)
    assert.equal(result.reachable, 30)
    assert.deepEqual(result.reachableCalls, [30])
    assert.ok(report.promotions >= 1)
    assert.ok(result.frames.length <= 12)
    assert.deepEqual(
      result.frames.map((frame) => frame.timestampMs),
      [...result.frames.map((frame) => frame.timestampMs)].sort((left, right) => left - right),
    )
    const beta = result.frames.find((frame) => frame.timestampMs === 1200)
    assert.ok(beta, 'the 1200-1300ms beta display must be promoted')
    assert.deepEqual(pixelAt(beta, 80, 60), [235, 205, 35, 255])
    const alpha = result.frames.filter((frame) => frame.timestampMs !== 1200)
    assert.ok(alpha.length < 12)
    assert.ok(report.promotions < report.observed)
    for (const frame of alpha) {
      assert.deepEqual(pixelAt(frame, 80, 60), [210, 85, 45, 255])
    }
    const betaMeta = beta.faceSampling
    assert.ok(betaMeta)
    assert.equal(betaMeta.aba, false)
    assert.equal(betaMeta.fallback, false)
    assert.ok(betaMeta.importance > 0 && betaMeta.quality > 0)
    for (const frame of result.frames) {
      const metadata = frame.faceSampling
      assert.ok(metadata)
      assert.equal(metadata.mode, 'events-v1')
      assert.equal(metadata.regionId, 'animation')
      assert.equal(metadata.promoted, true)
      assert.equal(metadata.fallback, false)
      assert.equal(metadata.aba, metadata.eventKind === 'reappearance')
      assert.ok(metadata.eventId !== null)
      assert.ok(metadata.segmentId >= 0)
    }
  })
}

for (const id of ['gif-reappearance', 'webp-reappearance']) {
  test(`event sampling preserves ABA timing and metadata in ${id}`, async () => {
    const fixture = await prepareFixture(id)
    const result = await runEventAnimation(fixture.bytes, scenario(id).mimeType, { edge: 1536 })
    const report = result.report
    assert.ok(report)
    assert.equal(report.parsed, 3)
    assert.equal(report.retained, 3)
    assert.equal(report.reachable, 3)
    assert.equal(report.observed, 3)
    assert.equal(report.fallback, false)
    assert.deepEqual(
      result.frames.map((frame) => frame.timestampMs),
      [0, 100, 200],
    )
    const [opening, cut, returning] = result.frames
    assert.ok(opening && cut && returning)
    assert.ok(opening.faceSampling)
    assert.ok(cut.faceSampling)
    assert.ok(returning.faceSampling)
    assert.equal(opening.faceSampling.eventKind, 'opening')
    assert.equal(opening.faceSampling.aba, false)
    assert.equal(cut.faceSampling.aba, false)
    assert.equal(returning.faceSampling.aba, true)
    assert.equal(returning.faceSampling.eventKind, 'reappearance')
    assert.equal(returning.faceSampling.matchedEventId, opening.faceSampling.eventId)
    assert.equal(returning.faceSampling.interveningEventId, cut.faceSampling.eventId)
    assert.equal(returning.faceSampling.fallback, false)
    assert.deepEqual(pixelAt(opening, 80, 60), [210, 85, 45, 255])
    assert.deepEqual(pixelAt(cut, 80, 60), [235, 205, 35, 255])
    assert.deepEqual(pixelAt(returning, 80, 60), [210, 85, 45, 255])
  })
}

test('event frame metadata follows the final committed ABA occurrence through a quality upgrade', async () => {
  const width = 96
  const height = 54
  const stateA = Buffer.alloc(width * height * 4)
  for (let offset = 0; offset < stateA.length; offset += 4) {
    stateA[offset] = 128
    stateA[offset + 1] = 128
    stateA[offset + 2] = 128
    stateA[offset + 3] = 255
  }
  const stateB = checkerRgba(width, height, [30, 60, 140], [210, 85, 45], 4, 0)
  const sharperA = checkerRgba(width, height, [125, 125, 125], [131, 131, 131], 1, 0)
  const source = await webp(width, height, [stateA, stateB, stateA, sharperA].map((rgba) => ({
    x: 0,
    y: 0,
    width,
    height,
    rgba,
    delay: 100,
  })))
  const result = await runEventAnimation(source, 'image/webp')
  assert.deepEqual(
    result.frames.map((frame) => frame.timestampMs),
    [0, 100, 300],
  )
  const opening = result.frames[0]?.faceSampling
  const cut = result.frames[1]?.faceSampling
  const upgraded = result.frames[2]?.faceSampling
  assert.ok(opening && cut && upgraded)
  assert.equal(upgraded.aba, true)
  assert.equal(upgraded.eventKind, 'reappearance')
  assert.equal(upgraded.matchedEventId, opening.eventId)
  assert.equal(upgraded.matchedStateId, opening.stateId)
  assert.equal(upgraded.interveningEventId, cut.eventId)
  assert.equal(upgraded.interveningStateId, cut.stateId)
  assert.equal(upgraded.timestampMs, 300)
  assert.equal(upgraded.ordinal, 3)
  assert.equal(upgraded.durationMs, 100)
  assert.ok(upgraded.candidateId)
  assert.ok(upgraded.descriptor.quality > opening.descriptor.quality)
})

for (const id of ['gif-brief-event', 'webp-brief-event']) {
  test(`100-frame moving-marker ${id} keeps strong early and late beta displays`, async () => {
    const base = scenario(id)
    const extendedScenario: LocalFixtureScenario = {
      ...base,
      id: `${id}-moving-marker-100`,
      durationMs: 10_000,
      frameTimestampsMs: Array.from({ length: 100 }, (_unused, index) => index * 100),
      betaFrameIndices: [12, 99],
      events: [],
    }
    const fixture = await prepareScenarioFixture(extendedScenario, assetRoot)
    const legacyFrames = await animationFrames(fixture.bytes, {
      mime: base.mimeType,
      signal: new AbortController().signal,
      options: { edge: 1536, requireComplete: true, adaptiveFace: true },
    })
    assert.ok(
      legacyFrames.some((frame) => frame.timestampMs === 9900),
      'legacy anchors must include the late beta display used as the regression baseline',
    )
    const result = await runEventAnimation(fixture.bytes, base.mimeType, { edge: 1536 })
    const report = result.report
    assert.ok(report)
    assert.equal(report.parsed, 100)
    assert.equal(report.retained, 100)
    assert.equal(report.reachable, 100)
    assert.equal(report.observed, 100)
    assert.equal(report.fallback, false)
    assert.equal(report.iccConversions, 0)
    assert.ok(report.promotions <= 8)
    const betaFrames = result.frames.filter(
      (frame) => pixelAt(frame, 80, 60).join(',') === '235,205,35,255',
    )
    assert.deepEqual(
      betaFrames.map((frame) => frame.timestampMs),
      [1200, 9900],
    )
    const alphaFrames = result.frames.filter(
      (frame) => pixelAt(frame, 80, 60).join(',') === '210,85,45,255',
    )
    assert.ok(alphaFrames.length <= 4)
    assert.equal(betaFrames.length + alphaFrames.length, result.frames.length)
    assert.ok(result.frames.every((frame) => frame.faceSampling?.mode === 'events-v1'))
    assert.ok(result.frames.every((frame) => frame.faceSampling?.fallback === false))
    assert.equal(
      result.frames.filter((frame) => frame.faceSampling?.aba).length,
      0,
      'narrow marker motion must not produce retained false ABA states',
    )
  })
}

test('event sampling uses actual PTS, ordinals and variable frame durations', async () => {
  const delays = [100, 300, 50, 100, 250, 200]
  const source = await webp(
    48,
    36,
    delays.map((delay, index) => {
      const pair = SCENE_PAIRS[index] ?? SCENE_PAIRS[0]
      assert.ok(pair)
      return {
        x: 0,
        y: 0,
        width: 48,
        height: 36,
        rgba: checkerRgba(48, 36, pair[0], pair[1], 4, index % 4),
        delay,
      }
    }),
  )
  const result = await runEventAnimation(source, 'image/webp')
  const report = result.report
  assert.ok(report)
  assert.equal(report.parsed, 6)
  assert.equal(report.observed, 6)
  const starts = delays.map((_delay, index) =>
    delays.slice(0, index).reduce((sum, value) => sum + value, 0),
  )
  const duration = delays.reduce((sum, value) => sum + value, 0)
  assert.deepEqual(
    result.frames.map((frame) => frame.timestampMs),
    starts,
  )
  assert.deepEqual(
    result.frames.map((frame) => frame.faceSampling?.durationMs),
    delays,
  )
  assert.deepEqual(
    result.frames.map((frame) => frame.faceSampling?.ordinal),
    [0, 1, 2, 3, 4, 5],
  )
  for (const frame of result.frames) {
    assert.equal(frame.time, frame.timestampMs / duration)
  }
})

test('static opaque animation keeps one opening representative without spurious cuts', async () => {
  const source = gif(
    4,
    4,
    Array.from({ length: 30 }, () => ({
      x: 0,
      y: 0,
      width: 4,
      height: 4,
      pixels: Array(16).fill(1),
      delay: 100,
    })),
  )
  const result = await runEventAnimation(source, 'image/gif')
  const report = result.report
  assert.ok(report)
  assert.equal(report.parsed, 30)
  assert.equal(report.retained, 30)
  assert.equal(report.reachable, 30)
  assert.equal(report.observed, 30)
  assert.equal(report.promotions, 1)
  assert.equal(report.fallback, false)
  assert.equal(result.frames.length, 1)
  const frame = result.frames[0]
  assert.ok(frame)
  assert.equal(frame.timestampMs, 0)
  assert.ok(frame.faceSampling)
  assert.equal(frame.faceSampling.eventKind, 'opening')
  assert.equal(frame.faceSampling.aba, false)
  assert.equal(frame.faceSampling.fallback, false)
})

test('fallback does not render after the sampling deadline', async () => {
  const source = await webp(
    8,
    8,
    Array.from({ length: 3 }, () => ({
      x: 0,
      y: 0,
      width: 8,
      height: 8,
      rgba: solid(8, 8, [0, 0, 0, 0]),
      delay: 100,
    })),
  )
  const originalNow = performance.now
  let calls = 0
  let report: FaceSamplingReport | undefined
  try {
    await assert.rejects(
      animationFrames(source, {
        mime: 'image/webp',
        signal: new AbortController().signal,
        options: {
          edge: 384,
          requireComplete: false,
          adaptiveFace: true,
          faceSampling: 'events-v1',
          onReachableDisplays: () => {
            performance.now = () => {
              calls += 1
              if (calls >= 2) return originalNow.call(performance) + 40_000
              return originalNow.call(performance)
            }
          },
          onFaceSamplingReport: (value) => {
            report = value
          },
        },
      }),
      /Invalid animation/,
    )
  } finally {
    performance.now = originalNow
  }
  assert.ok(report)
  assert.equal(report.reachable, 3)
  assert.equal(report.observed, 1)
  assert.equal(report.fallback, false)
})

for (const format of ['gif', 'webp'] as const) {
  test(`blank transparent ${format} animation has one safe fallback and no spurious events`, async () => {
    const input =
      format === 'gif'
        ? gif(
            4,
            4,
            Array.from({ length: 30 }, () => ({
              x: 0,
              y: 0,
              width: 4,
              height: 4,
              pixels: Array(16).fill(0),
              transparent: 0,
              delay: 100,
            })),
          )
        : await webp(
            4,
            4,
            Array.from({ length: 30 }, () => ({
              x: 0,
              y: 0,
              width: 4,
              height: 4,
              rgba: solid(4, 4, [0, 0, 0, 0]),
              delay: 100,
            })),
          )
    const result = await runEventAnimation(input, `image/${format}`)
    const report = result.report
    assert.ok(report)
    assert.equal(report.parsed, 30)
    assert.equal(report.retained, 30)
    assert.equal(report.reachable, 30)
    assert.equal(report.observed, 30)
    assert.equal(report.promotions, 0)
    assert.equal(report.fallback, true)
    assert.equal(result.frames.length, 1)
    const frame = result.frames[0]
    assert.ok(frame)
    assert.equal(frame.timestampMs, 2900)
    assert.ok(frame.faceSampling)
    assert.equal(frame.faceSampling.fallback, true)
    assert.equal(frame.faceSampling.promoted, false)
    assert.equal(frame.faceSampling.aba, false)
    assert.equal(frame.faceSampling.eventId, null)
    assert.equal(frame.faceSampling.eventKind, null)
    assert.equal(frame.faceSampling.reason, 'unusable-frame')
  })
}

test('event sampling observes every GIF display with transparency, local palette and disposal', async () => {
  const yellowPalette = [0, 0, 0, 255, 255, 0, 0, 255, 255, 255, 0, 255]
  const source = gif(6, 4, [
    { x: 0, y: 0, width: 6, height: 4, pixels: Array(24).fill(0), transparent: 0, delay: 100 },
    {
      x: 0,
      y: 0,
      width: 6,
      height: 4,
      pixels: [
        1, 1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 1, 1, 2, 3, 3, 2, 1, 1, 1, 1, 1, 1, 1,
      ],
      interlaced: true,
      delay: 300,
    },
    {
      x: 2,
      y: 0,
      width: 2,
      height: 2,
      pixels: [1, 0, 1, 1],
      localPalette: yellowPalette,
      transparent: 0,
      disposal: 3,
      delay: 200,
    },
    { x: 0, y: 2, width: 2, height: 2, pixels: [2, 2, 2, 2], disposal: 2, delay: 400 },
    { x: 4, y: 2, width: 2, height: 2, pixels: [3, 3, 3, 3], delay: 500 },
  ])
  const result = await runEventAnimation(source, 'image/gif')
  const report = result.report
  assert.ok(report)
  assert.equal(report.observed, 5)
  assert.ok(result.frames.length >= 1)
  const expected = await reference(source)
  const starts = [0, 100, 400, 600, 1000]
  for (const frame of result.frames) {
    const index = starts.indexOf(frame.timestampMs)
    assert.ok(index >= 0)
    const expectedFrame = expected.frames[index]
    assert.ok(expectedFrame)
    equalPixels(frame.rgba, expectedFrame)
  }
})

test('event sampling observes every WebP display with blending, replacement and disposal', async () => {
  const source = await webp(6, 4, [
    { x: 0, y: 0, width: 6, height: 4, rgba: solid(6, 4, [230, 30, 40, 127]), delay: 100 },
    {
      x: 2,
      y: 0,
      width: 2,
      height: 2,
      rgba: [20, 60, 240, 127, 40, 200, 50, 42, 150, 210, 100, 200, 255, 0, 50, 1],
      delay: 300,
    },
    {
      x: 0,
      y: 0,
      width: 2,
      height: 2,
      rgba: solid(2, 2, [5, 220, 65, 80]),
      noBlend: true,
      dispose: true,
      delay: 200,
    },
    { x: 4, y: 2, width: 2, height: 2, rgba: solid(2, 2, [255, 255, 80, 200]), delay: 400 },
    { x: 0, y: 2, width: 2, height: 2, rgba: solid(2, 2, [80, 50, 240, 255]), delay: 500 },
  ])
  const result = await runEventAnimation(source, 'image/webp')
  const report = result.report
  assert.ok(report)
  assert.equal(report.observed, 5)
  assert.ok(result.frames.length >= 1)
  const expected = await reference(source)
  const starts = [0, 100, 400, 600, 1000]
  for (const frame of result.frames) {
    const index = starts.indexOf(frame.timestampMs)
    assert.ok(index >= 0)
    const expectedFrame = expected.frames[index]
    assert.ok(expectedFrame)
    equalPixels(frame.rgba, expectedFrame, 1)
  }
})

test('normal no-ICC inputs can promote more than twelve frames while keeping twelve slots', async () => {
  const parts = SCENE_PAIRS.map(([colorA, colorB], index) => ({
    x: 0,
    y: 0,
    width: 48,
    height: 36,
    rgba: checkerRgba(48, 36, colorA, colorB, 4, index % 4),
    delay: 100,
  }))
  const source = await webp(48, 36, parts)
  const result = await runEventAnimation(source, 'image/webp')
  const report = result.report
  assert.ok(report)
  assert.equal(report.parsed, 14)
  assert.equal(report.retained, 14)
  assert.equal(report.reachable, 14)
  assert.equal(report.observed, 14)
  assert.equal(report.iccConversions, 0)
  assert.equal(report.iccRenderBudget, 0)
  assert.ok(report.promotions > 12)
  assert.ok(result.frames.length >= 1 && result.frames.length <= 12)
  assert.ok(result.frames.every((frame) => frame.faceSampling?.mode === 'events-v1'))
  assert.ok(
    result.frames.some((frame) => frame.faceSampling?.segmentId === 1),
    'reservoir segment resolution must follow detector segments after a split',
  )
})

test('ICC conversions are charged per promotion attempt and do not cap normal no-ICC sizes at twelve', async () => {
  const parts = SCENE_PAIRS.map(([colorA, colorB], index) => ({
    x: 0,
    y: 0,
    width: 48,
    height: 36,
    rgba: checkerRgba(48, 36, colorA, colorB, 4, index % 4),
    delay: 100,
  }))
  const source = await withP3Profile(await webp(48, 36, parts))
  const result = await runEventAnimation(source, 'image/webp')
  const report = result.report
  assert.ok(report)
  assert.equal(report.observed, 14)
  assert.ok(report.iccRenderBudget > 12)
  assert.ok(report.promotions > 12)
  assert.equal(report.iccConversions, report.promotions)
  assert.equal(report.blockedPromotions, 0)
  assert.equal(report.failedPromotions, 0)
  assert.ok(result.frames.length >= 1 && result.frames.length <= 12)
  const expected = await reference(source)
  for (const frame of result.frames) {
    const index = frame.timestampMs / 100
    const expectedFrame = expected.frames[index]
    assert.ok(expectedFrame)
    equalPixels(frame.rgba, expectedFrame, 2)
  }
})

test('historical ICC reserve keeps the reachable prefix and continues after allocation exhaustion', async () => {
  // 40M pixels is the input maximum: 960Mpx budget / 40Mpx = 24 full-canvas
  // units. The historical reserve keeps 22 reachable displays and 2 ICC units.
  const width = 8000
  const height = 5000
  const patchSize = 2600
  const half = patchSize / 2
  const states = [
    patternRgba(patchSize, patchSize, (x) => (x < half ? [255, 0, 0] : [0, 255, 0])),
    patternRgba(patchSize, patchSize, (_x, y) => (y < half ? [0, 0, 255] : [255, 255, 0])),
    patternRgba(patchSize, patchSize, (x, y) =>
      (x < half) === (y < half) ? [250, 250, 250] : [0, 0, 0],
    ),
  ]
  const source = await withP3Profile(
    await webp(width, height, [
      ...states.map((rgba) => ({
        x: 0,
        y: 0,
        width: patchSize,
        height: patchSize,
        rgba,
        delay: 100,
      })),
      ...Array.from({ length: 19 }, () => ({
        x: 0,
        y: 0,
        width: 1,
        height: 1,
        rgba: Buffer.from([250, 250, 250, 255]),
        delay: 100,
      })),
    ]),
  )
  let report: FaceSamplingReport | undefined
  const frames = await sampleAnimation({
    input: source,
    mime: 'image/webp',
    signal: new AbortController().signal,
    options: {
      edge: 1536,
      requireComplete: true,
      adaptiveFace: true,
      faceSampling: 'events-v1',
      onFaceSamplingReport: (value) => {
        report = value
      },
    },
  })
  assert.ok(report)
  assert.equal(report.parsed, 22)
  assert.equal(report.retained, 22)
  assert.equal(report.reachable, 22)
  assert.equal(report.observed, 22)
  assert.equal(report.iccRenderBudget, 2)
  assert.equal(report.iccConversions, 2)
  assert.equal(report.promotions, 2)
  assert.ok(report.blockedPromotions > 0)
  assert.deepEqual(
    frames.map((frame) => frame.timestampMs),
    [0, 100],
  )
})

test('malformed event-mode input rejects strictly and reports only painted observations', async () => {
  const input = gif(
    3,
    3,
    Array.from({ length: 14 }, (_unused, index) => ({
      x: 0,
      y: 0,
      width: 3,
      height: 3,
      pixels: Array(9).fill(index % 4),
      delay: 100,
    })),
  )
  const damaged = Buffer.from(input)
  const firstControl = damaged.indexOf(Buffer.from([0x21, 0xf9]))
  const secondControl = damaged.indexOf(Buffer.from([0x21, 0xf9]), firstControl + 2)
  const compressedStart = secondControl + 8 + 10 + 2
  const compressedLength = damaged[compressedStart - 1] ?? 0
  damaged.fill(0xff, compressedStart, compressedStart + compressedLength)
  for (const requireComplete of [false, true]) {
    let report: FaceSamplingReport | undefined
    await assert.rejects(
      animationFrames(damaged, {
        mime: 'image/gif',
        signal: new AbortController().signal,
        options: {
          edge: 384,
          requireComplete,
          adaptiveFace: true,
          faceSampling: 'events-v1',
          onFaceSamplingReport: (value) => {
            report = value
          },
        },
      }),
    )
    assert.ok(report)
    assert.equal(report.reachable, 14)
    assert.equal(report.observed, 1)
    assert.ok(report.observed < report.reachable)
  }
})

test('event sampling preserves requireComplete deadline failure and partial deadline stop', async () => {
  const source = await webp(32, 24, [
    {
      x: 0,
      y: 0,
      width: 32,
      height: 24,
      rgba: checkerRgba(32, 24, [30, 60, 140], [210, 85, 45], 4, 0),
      delay: 100,
    },
    {
      x: 0,
      y: 0,
      width: 32,
      height: 24,
      rgba: checkerRgba(32, 24, [20, 150, 190], [235, 205, 35], 4, 1),
      delay: 100,
    },
  ])
  const withDeadlineAfterFirstDisplay = async (requireComplete: boolean) => {
    const originalNow = performance.now
    let calls = 0
    let report: FaceSamplingReport | undefined
    try {
      const frames = await animationFrames(source, {
        mime: 'image/webp',
        signal: new AbortController().signal,
        options: {
          edge: 384,
          requireComplete,
          adaptiveFace: true,
          faceSampling: 'events-v1',
          onReachableDisplays: () => {
            performance.now = () => {
              calls += 1
              if (calls >= 2) {
                performance.now = originalNow
                return originalNow.call(performance) + 40_000
              }
              return originalNow.call(performance)
            }
          },
          onFaceSamplingReport: (value) => {
            report = value
          },
        },
      })
      return { frames, report }
    } catch (error) {
      return { error, frames: undefined, report }
    } finally {
      performance.now = originalNow
    }
  }
  const strict = await withDeadlineAfterFirstDisplay(true)
  assert.ok(strict.error)
  assert.match(String(strict.error), /Invalid animation/)
  assert.ok(strict.report)
  assert.equal(strict.report.reachable, 2)
  assert.equal(strict.report.observed, 1)
  const partial = await withDeadlineAfterFirstDisplay(false)
  assert.equal(partial.error, undefined)
  assert.ok(partial.frames)
  assert.equal(partial.frames.length, 1)
  assert.equal(partial.frames[0]?.timestampMs, 0)
  assert.ok(partial.report)
  assert.equal(partial.report.reachable, 2)
  assert.equal(partial.report.observed, 1)
})

test('event sampling reports parser count separately from retained records', async () => {
  const source = gif(
    1,
    1,
    Array.from({ length: 4097 }, () => ({
      x: 0,
      y: 0,
      width: 1,
      height: 1,
      pixels: [1],
      delay: 100,
    })),
  )
  const result = await runEventAnimation(source, 'image/gif')
  const report = result.report
  assert.ok(report)
  assert.equal(report.parsed, 4097)
  assert.equal(report.retained, 4096)
  assert.equal(report.reachable, 4096)
  assert.equal(report.observed, 4096)
  assert.equal(report.promotions, 1)
  assert.equal(report.fallback, false)
  assert.deepEqual(
    result.frames.map((frame) => frame.timestampMs),
    [0],
  )
})

test('transparent displays between identical visible states do not create cuts or ABA', async () => {
  const source = await webp(16, 16, [
    {
      x: 0,
      y: 0,
      width: 16,
      height: 16,
      rgba: checkerRgba(16, 16, [30, 60, 140], [210, 85, 45], 4, 0),
      delay: 100,
      noBlend: true,
    },
    {
      x: 0,
      y: 0,
      width: 16,
      height: 16,
      rgba: solid(16, 16, [0, 0, 0, 0]),
      delay: 100,
      noBlend: true,
    },
    {
      x: 0,
      y: 0,
      width: 16,
      height: 16,
      rgba: checkerRgba(16, 16, [30, 60, 140], [210, 85, 45], 4, 0),
      delay: 100,
      noBlend: true,
    },
  ])
  const result = await runEventAnimation(source, 'image/webp')
  const report = result.report
  assert.ok(report)
  assert.equal(report.observed, 3)
  assert.equal(report.promotions, 1)
  assert.equal(report.fallback, false)
  assert.equal(result.frames.length, 1)
  assert.equal(result.frames[0]?.timestampMs, 0)
  assert.equal(result.frames[0]?.faceSampling?.eventKind, 'opening')
  assert.equal(result.frames[0]?.faceSampling?.aba, false)
})

test('event sampling honors cancellation and reports observed work', async () => {
  const source = gif(2, 2, [
    { x: 0, y: 0, width: 2, height: 2, pixels: [1, 1, 1, 1], delay: 100 },
    { x: 0, y: 0, width: 2, height: 2, pixels: [2, 2, 2, 2], delay: 100 },
  ])
  const during = new AbortController()
  let report: FaceSamplingReport | undefined
  const running = animationFrames(source, {
    mime: 'image/gif',
    signal: during.signal,
    options: {
      edge: 384,
      requireComplete: true,
      adaptiveFace: true,
      faceSampling: 'events-v1',
      onFaceSamplingReport: (value) => {
        report = value
      },
    },
  })
  setImmediate(() => during.abort())
  await assert.rejects(running, /Animation cancelled/)
  assert.ok(report)
  assert.equal(report.reachable, 2)
  assert.ok(report.observed <= report.reachable)
  assert.ok(report.observed < 2)
  const aborted = new AbortController()
  aborted.abort()
  await assert.rejects(
    animationFrames(source, {
      mime: 'image/gif',
      signal: aborted.signal,
      options: {
        edge: 384,
        requireComplete: false,
        adaptiveFace: true,
        faceSampling: 'events-v1',
      },
    }),
    /Animation cancelled/,
  )
})

test('event sampling completes 4096 repeated textured WebP displays with varied retained frames', async () => {
  const source = await faceStressWebp()
  const result = await runEventAnimation(source, 'image/webp')
  const report = result.report
  assert.ok(report)
  assert.equal(report.mode, 'events-v1')
  assert.equal(report.parsed, FACE_STRESS_DISPLAY_COUNT)
  assert.equal(report.retained, FACE_STRESS_DISPLAY_COUNT)
  assert.equal(report.reachable, FACE_STRESS_DISPLAY_COUNT)
  assert.equal(report.observed, FACE_STRESS_DISPLAY_COUNT)
  assert.equal(report.fallback, false)
  assert.equal(report.failedPromotions, 0)
  assert.equal(report.blockedPromotions, 0)
  assert.equal(report.iccConversions, 0)
  assert.equal(report.iccRenderBudget, 0)
  assert.ok(report.promotions > 12)
  assert.ok(result.frames.length >= 4 && result.frames.length <= 12)
  const metadata = result.frames.map((frame) => {
    const value = frame.faceSampling
    assert.ok(value)
    return value
  })
  for (const value of metadata) {
    assert.equal(value.mode, 'events-v1')
    assert.equal(value.promoted, true)
    assert.equal(value.fallback, false)
    assert.equal(value.regionId, 'animation')
  }
  const timestamps = result.frames.map((frame) => frame.timestampMs)
  assert.equal(new Set(timestamps).size, timestamps.length)
  assert.deepEqual(timestamps, [...timestamps].sort((left, right) => left - right))
  assert.equal(
    new Set(metadata.map((value) => value.candidateId)).size,
    metadata.length,
  )
  const tileSignatures = metadata.map((value) =>
    Buffer.from(value.descriptor.tileLuma).toString('hex'),
  )
  assert.equal(new Set(tileSignatures).size, tileSignatures.length)
})
