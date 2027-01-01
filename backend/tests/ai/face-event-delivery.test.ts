import { afterAll, onTestFinished, test } from 'bun:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import {
  FACE_EVENT_SAMPLING_MODE,
  type EventFaceSelection,
  selectEventFaceCandidates,
} from '../../src/modules/ai/frame-face-selection.js'
import { selectFrames } from '../../src/modules/ai/frame-selection.js'
import {
  type EncodedFaceCandidate,
  fitAdaptiveFaceCandidates,
  MAX_ADAPTIVE_FACE_CANDIDATES,
  MAX_FACE_BINARY_BYTES,
  MAX_FACE_FRAME_BYTES,
  withinBudgets,
} from '../../src/modules/ai/frame-wire.js'
import { FACE_ALLOCATION_WEIGHTS } from '../../src/modules/media-frames/face-reservoir.js'
import { frameDigest } from '../../src/modules/ai/input-rendition.js'
import { renderStillPreview, renderVideoPreview } from '../../src/modules/ai/still-preview-render.js'
import {
  areFaceDescriptorsSimilar,
  describeFaceFrame,
  type FaceDescriptor,
} from '../../src/modules/media-frames/face-events.js'
import type { Frame, FrameFaceSamplingMetadata } from '../../src/modules/media-frames/types.js'
import {
  EVENT_MODE_POLICY_ID,
  FROZEN_BASELINE_POLICY_ID,
  type LocalFixtureScenario,
  localFixtureScenarios,
  prepareScenarioFixture,
  probeLocalVideoEventSupport,
  runScenarioObservation,
} from './adaptive-face-local-fixtures.js'

const WIDTH = 64
const HEIGHT = 48
const signal = new AbortController().signal
const assetRoot = await mkdtemp(join(tmpdir(), 'face-event-delivery-'))
afterAll(async () => {
  await rm(assetRoot, { recursive: true, force: true })
})

const VIEW_COLORS: ReadonlyArray<readonly [readonly [number, number, number], readonly [number, number, number]]> = [
  [[210, 85, 45], [235, 205, 35]],
  [[20, 150, 190], [40, 208, 90]],
  [[180, 60, 120], [240, 150, 30]],
  [[80, 60, 220], [20, 200, 200]],
  [[250, 250, 250], [10, 10, 10]],
  [[128, 0, 128], [255, 0, 0]],
]

function clampByte(value: number): number {
  return Math.max(0, Math.min(255, Math.round(value)))
}

function checkerCanvas({
  view = 0,
  width = WIDTH,
  height = HEIGHT,
  noise = 0,
}: {
  view?: number
  width?: number
  height?: number
  noise?: number
} = {}): Buffer {
  const pair = VIEW_COLORS[view % VIEW_COLORS.length]
  if (!pair) throw new Error('Missing view palette')
  const [first, second] = pair
  const rgba = Buffer.alloc(width * height * 4)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const even = ((Math.floor(x / 4) + Math.floor(y / 4)) & 1) === 0
      const color = even ? first : second
      const delta = noise === 0 ? 0 : (((x * 17 + y * 11 + noise) % 3) - 1)
      const offset = (y * width + x) * 4
      rgba[offset] = clampByte(color[0] + delta)
      rgba[offset + 1] = clampByte(color[1] + delta)
      rgba[offset + 2] = clampByte(color[2] + delta)
      rgba[offset + 3] = 255
    }
  }
  return rgba
}

function distinctCanvas(seed: number): Buffer {
  const level = 20 + seed * 12
  const first: [number, number, number] = [level, level, level]
  const second: [number, number, number] = [
    Math.min(255, level + 35),
    Math.min(255, level + 35),
    Math.min(255, level + 35),
  ]
  const rgba = Buffer.alloc(WIDTH * HEIGHT * 4)
  for (let y = 0; y < HEIGHT; y++) {
    for (let x = 0; x < WIDTH; x++) {
      const even = ((Math.floor(x / 4) + Math.floor(y / 4)) & 1) === 0
      const color = even ? first : second
      const offset = (y * WIDTH + x) * 4
      rgba[offset] = color[0]
      rgba[offset + 1] = color[1]
      rgba[offset + 2] = color[2]
      rgba[offset + 3] = 255
    }
  }
  return rgba
}

function solidCanvas(level: number, width = WIDTH, height = HEIGHT): Buffer {
  const rgba = Buffer.alloc(width * height * 4)
  for (let offset = 0; offset < rgba.length; offset += 4) {
    rgba[offset] = level
    rgba[offset + 1] = level
    rgba[offset + 2] = level
    rgba[offset + 3] = 255
  }
  return rgba
}

function fineCanvas(width = WIDTH, height = HEIGHT): Buffer {
  const rgba = Buffer.alloc(width * height * 4)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const value = (x + y) % 2 === 0 ? 125 : 131
      const offset = (y * width + x) * 4
      rgba[offset] = value
      rgba[offset + 1] = value
      rgba[offset + 2] = value
      rgba[offset + 3] = 255
    }
  }
  return rgba
}

function descriptorFor(
  rgba: Buffer,
  width = WIDTH,
  height = HEIGHT,
): FaceDescriptor {
  return describeFaceFrame({ rgba, width, height })
}

type EventFrameOverrides = Partial<Omit<FrameFaceSamplingMetadata, 'descriptor'>> & {
  descriptor?: FaceDescriptor
  width?: number
  height?: number
}

function eventFrame(
  timestampMs: number,
  rgba: Buffer,
  overrides: EventFrameOverrides = {},
): Frame {
  const {
    descriptor: descriptorOverride,
    width: widthOverride,
    height: heightOverride,
    ...metadataOverrides
  } = overrides
  const width = widthOverride ?? WIDTH
  const height = heightOverride ?? HEIGHT
  const descriptor = descriptorOverride ?? descriptorFor(rgba, width, height)
  const ordinal = metadataOverrides.ordinal ?? Math.max(0, Math.round(timestampMs / 100))
  const fallback = metadataOverrides.fallback ?? false
  const metadata: FrameFaceSamplingMetadata = {
    mode: FACE_EVENT_SAMPLING_MODE,
    candidateId: `candidate-${timestampMs}-${ordinal}`,
    ordinal,
    timestampMs,
    durationMs: 100,
    regionId: 'animation',
    action: 'promote',
    reason: 'test',
    importance: 0.7,
    quality: descriptor.quality,
    descriptor,
    eventId: 1,
    eventKind: 'opening',
    stateId: 1,
    previousStateId: null,
    segmentId: 0,
    aba: false,
    matchedEventId: null,
    matchedStateId: null,
    matchedTimestampMs: null,
    matchedOrdinal: null,
    interveningEventId: null,
    interveningStateId: null,
    replacesEventId: null,
    promoted: !fallback,
    fallback,
    ...metadataOverrides,
  }
  return { rgba, width, height, time: timestampMs / 1000, timestampMs, faceSampling: metadata }
}

function selectEvents(
  frames: Frame[],
  options: { video?: boolean; reachableDisplays?: number } = {},
) {
  return selectFrames(frames, {
    task: 'face.analysis',
    video: options.video ?? false,
    adaptiveFace: true,
    reachableDisplays: options.reachableDisplays ?? frames.length,
    faceSampling: FACE_EVENT_SAMPLING_MODE,
    signal,
  })
}

function eventEncoded({
  index,
  timestampMs,
  ordinal = index,
  segmentId = 0,
  importance = 0.5,
  fallbackPriority,
  allocationScore,
  bytes = 1_000,
  fill = index + 1,
  eventId = index + 1,
  stateId = index + 1,
  aba = false,
  matchedEventId = null,
  matchedStateId = null,
  matchedTimestampMs = null,
  matchedOrdinal = null,
  interveningEventId = null,
  interveningStateId = null,
  matchedCandidateIndex = null,
  witnessCandidateIndex = null,
}: {
  index: number
  timestampMs: number
  ordinal?: number
  segmentId?: number
  importance?: number
  fallbackPriority?: number
  allocationScore?: number
  bytes?: number
  fill?: number
  eventId?: number | null
  stateId?: number | null
  aba?: boolean
  matchedEventId?: number | null
  matchedStateId?: number | null
  matchedTimestampMs?: number | null
  matchedOrdinal?: number | null
  interveningEventId?: number | null
  interveningStateId?: number | null
  matchedCandidateIndex?: number | null
  witnessCandidateIndex?: number | null
}): EncodedFaceCandidate {
  return {
    encoded: Buffer.alloc(bytes, fill),
    timestampMs,
    index,
    priority: index,
    ordinal,
    segmentId,
    importance,
    ...(fallbackPriority === undefined ? {} : { fallbackPriority }),
    ...(allocationScore === undefined ? {} : { allocationScore }),
    eventId,
    stateId,
    aba,
    matchedEventId,
    matchedStateId,
    matchedTimestampMs,
    matchedOrdinal,
    interveningEventId,
    interveningStateId,
    matchedCandidateIndex,
    witnessCandidateIndex,
  }
}

function encodedFromSelection(
  selection: EventFaceSelection,
  encoded: Buffer,
): EncodedFaceCandidate {
  const metadata = selection.metadata
  return {
    encoded,
    timestampMs: metadata.timestampMs,
    index: selection.candidate.index,
    priority: selection.fallbackRank,
    ordinal: metadata.ordinal,
    segmentId: metadata.segmentId,
    eventId: metadata.eventId,
    stateId: metadata.stateId,
    importance: metadata.importance,
    quality: metadata.quality,
    allocationScore: selection.allocationScore,
    fallbackPriority: selection.fallbackPriority,
    aba: selection.genuineAba,
    matchedEventId: metadata.matchedEventId,
    matchedStateId: metadata.matchedStateId,
    matchedTimestampMs: metadata.matchedTimestampMs,
    matchedOrdinal: metadata.matchedOrdinal,
    interveningEventId: metadata.interveningEventId,
    interveningStateId: metadata.interveningStateId,
    matchedCandidateIndex: selection.matched?.index ?? null,
    witnessCandidateIndex: selection.witness?.index ?? null,
    descriptor: metadata.descriptor,
  }
}

function asyncRgbFrames(frames: Buffer[], width: number, height: number): Buffer {
  const rgb = Buffer.alloc(frames.length * width * height * 3)
  for (const [frameIndex, frame] of frames.entries()) {
    const frameOffset = frameIndex * width * height * 3
    for (let pixel = 0; pixel < width * height; pixel++) {
      const source = pixel * 4
      const target = frameOffset + pixel * 3
      rgb[target] = frame[source] ?? 0
      rgb[target + 1] = frame[source + 1] ?? 0
      rgb[target + 2] = frame[source + 2] ?? 0
    }
  }
  return rgb
}

async function animatedNoisyWebp(count: number, noise: boolean): Promise<Buffer> {
  const frames = Array.from({ length: count }, (_unused, index) =>
    checkerCanvas({ view: 0, noise: noise ? index + 1 : 0 }),
  )
  const rgb = asyncRgbFrames(frames, WIDTH, HEIGHT)
  return await sharp(rgb, {
    raw: { width: WIDTH, height: HEIGHT * count, pageHeight: HEIGHT, channels: 3 },
  })
    .webp({ delay: Array.from({ length: count }, () => 100), lossless: true })
    .toBuffer()
}

function singleDisplayScenario(format: 'gif' | 'webp'): LocalFixtureScenario {
  return {
    id: `single-display-${format}`,
    behavior: 'single display animation',
    format,
    mimeType: format === 'gif' ? 'image/gif' : 'image/webp',
    width: 64,
    height: 48,
    fps: null,
    frameDurationMs: 100,
    durationMs: 100,
    frameTimestampsMs: [0],
    movingMarker: false,
    betaFrameIndices: [],
    gopFrames: null,
    videoCodec: null,
    events: [],
    expectations: {},
  }
}

function scenario(id: string): LocalFixtureScenario {
  // Use the frozen local corpus without changing the recipe.
  const found = localFixtureScenarios.find((entry) => entry.id === id)
  if (!found) throw new Error(`Unknown fixture scenario: ${id}`)
  return found
}

test('event delivery uses the shared 35/30/20/15 allocation policy', () => {
  assert.deepEqual(FACE_ALLOCATION_WEIGHTS, {
    importance: 0.35,
    novelty: 0.3,
    quality: 0.2,
    uncoveredSpan: 0.15,
  })
})

test('event delivery keeps a SHA-identical A/B/A return and exposes only encoded frames', async () => {
  const canvasA = checkerCanvas({ view: 0 })
  const canvasB = checkerCanvas({ view: 1 })
  const descriptorA = descriptorFor(canvasA)
  const descriptorB = descriptorFor(canvasB)
  const delivered = await selectEvents([
    eventFrame(0, canvasA, { descriptor: descriptorA, eventId: 1, stateId: 1 }),
    eventFrame(100, canvasB, {
      descriptor: descriptorB,
      eventId: 2,
      stateId: 2,
      eventKind: 'local-entry',
    }),
    eventFrame(200, canvasA, {
      descriptor: descriptorA,
      eventId: 3,
      stateId: 1,
      eventKind: 'reappearance',
      aba: true,
      matchedEventId: 1,
      matchedStateId: 1,
      matchedTimestampMs: 0,
      matchedOrdinal: 0,
      interveningEventId: 2,
      interveningStateId: 2,
    }),
  ])

  assert.deepEqual(delivered.map(({ timestampMs }) => timestampMs), [0, 100, 200])
  assert.equal(delivered.length, 3)
  const opening = delivered[0]
  const cut = delivered[1]
  const returning = delivered[2]
  assert.ok(opening && cut && returning)
  assert.ok(opening.encoded.equals(returning.encoded))
  assert.ok(!opening.encoded.equals(cut.encoded))
  assert.deepEqual(Object.keys(opening).sort(), ['encoded', 'timestampMs'])
  assert.deepEqual(Object.keys(cut).sort(), ['encoded', 'timestampMs'])
  assert.deepEqual(Object.keys(returning).sort(), ['encoded', 'timestampMs'])
})

test('event delivery keeps a genuine ABA return after a quality upgrade', async () => {
  const canvasA = solidCanvas(128)
  const canvasB = checkerCanvas({ view: 1 })
  const canvasUpgraded = fineCanvas()
  const descriptorA = descriptorFor(canvasA)
  const descriptorB = descriptorFor(canvasB)
  const descriptorUpgraded = descriptorFor(canvasUpgraded)
  assert.ok(areFaceDescriptorsSimilar({ left: descriptorA, right: descriptorUpgraded }))
  assert.ok(descriptorUpgraded.quality > descriptorA.quality)
  const delivered = await selectEvents([
    eventFrame(0, canvasA, { descriptor: descriptorA, eventId: 1, stateId: 1 }),
    eventFrame(100, canvasB, {
      descriptor: descriptorB,
      eventId: 2,
      stateId: 2,
      eventKind: 'local-entry',
    }),
    eventFrame(200, canvasUpgraded, {
      descriptor: descriptorUpgraded,
      eventId: 3,
      stateId: 1,
      eventKind: 'reappearance',
      aba: true,
      matchedEventId: 1,
      matchedStateId: 1,
      matchedTimestampMs: 0,
      matchedOrdinal: 0,
      interveningEventId: 2,
      interveningStateId: 2,
    }),
  ])

  assert.deepEqual(delivered.map(({ timestampMs }) => timestampMs), [0, 100, 200])
  const opening = delivered[0]
  const returning = delivered[2]
  assert.ok(opening && returning)
  assert.ok(!opening.encoded.equals(returning.encoded))
})

test('event delivery drops exact WebP byte duplicates for non-ABA candidates', async () => {
  const canvasA = checkerCanvas({ view: 0 })
  const canvasB = checkerCanvas({ view: 1 })
  canvasA.fill(0, 0, 4)
  const pixelVariant = Buffer.from(canvasA)
  pixelVariant[0] = 255
  pixelVariant[1] = 255
  pixelVariant[2] = 255
  const delivered = await selectEvents([
    eventFrame(0, canvasA, {
      descriptor: descriptorFor(canvasA),
      eventId: 1,
      stateId: 1,
    }),
    eventFrame(100, pixelVariant, {
      // Distinct metadata descriptor and RGBA bytes still encode to identical WebP bytes.
      descriptor: descriptorFor(canvasB),
      eventId: 2,
      stateId: 2,
      eventKind: 'scene-cut',
    }),
  ])

  assert.equal(delivered.length, 1)
  assert.equal(delivered[0]?.timestampMs, 0)
})

test('event delivery deduplicates near-redundant same-view frames before encoding', async () => {
  const frames = Array.from({ length: 5 }, (_unused, index) =>
    eventFrame(100 * index, checkerCanvas({ view: 0, noise: index + 1 }), {
      eventId: index + 1,
      stateId: index + 1,
      eventKind: index === 0 ? 'opening' : 'local-change',
    }),
  )
  const first = frames[0]?.faceSampling?.descriptor
  const last = frames.at(-1)?.faceSampling?.descriptor
  assert.ok(first && last)
  assert.ok(areFaceDescriptorsSimilar({ left: first, right: last }))
  const delivered = await selectEvents(frames)
  assert.equal(delivered.length, 1)
})

test('flagged ABA without a distinct available intervening witness is deduplicated as redundant', async () => {
  const canvasA = checkerCanvas({ view: 0 })
  const descriptorA = descriptorFor(canvasA)
  const missingWitness = await selectEvents([
    eventFrame(0, canvasA, { descriptor: descriptorA, eventId: 1, stateId: 1 }),
    eventFrame(200, canvasA, {
      descriptor: descriptorA,
      eventId: 3,
      stateId: 1,
      eventKind: 'reappearance',
      aba: true,
      matchedEventId: 1,
      matchedStateId: 1,
      matchedTimestampMs: 0,
      matchedOrdinal: 0,
      interveningEventId: 2,
      interveningStateId: 2,
    }),
  ])
  assert.deepEqual(missingWitness.map(({ timestampMs }) => timestampMs), [0])

  const identicalWitness = await selectEvents([
    eventFrame(0, canvasA, { descriptor: descriptorA, eventId: 1, stateId: 1 }),
    eventFrame(100, canvasA, {
      descriptor: descriptorA,
      eventId: 2,
      stateId: 2,
      eventKind: 'local-entry',
    }),
    eventFrame(200, canvasA, {
      descriptor: descriptorA,
      eventId: 3,
      stateId: 1,
      eventKind: 'reappearance',
      aba: true,
      matchedEventId: 1,
      matchedStateId: 1,
      matchedTimestampMs: 0,
      matchedOrdinal: 0,
      interveningEventId: 2,
      interveningStateId: 2,
    }),
  ])
  assert.deepEqual(identicalWitness.map(({ timestampMs }) => timestampMs), [0])
})

test('event fit preserves the intervening witness instead of an unpaired ABA return under the frame cap', () => {
  const sharedBytes = Buffer.alloc(1_000, 1)
  const candidates: EncodedFaceCandidate[] = [
    eventEncoded({
      index: 0,
      timestampMs: 0,
      ordinal: 0,
      importance: 0.6,
      eventId: 1,
      stateId: 1,
      bytes: 1_000,
      fill: 1,
    }),
    eventEncoded({
      index: 1,
      timestampMs: 200,
      ordinal: 2,
      importance: 1,
      eventId: 3,
      stateId: 1,
      aba: true,
      matchedEventId: 1,
      matchedStateId: 1,
      matchedTimestampMs: 0,
      matchedOrdinal: 0,
      interveningEventId: 2,
      interveningStateId: 2,
      bytes: 1_000,
      fill: 1,
    }),
    eventEncoded({
      index: 2,
      timestampMs: 100,
      ordinal: 1,
      importance: 0.8,
      eventId: 2,
      stateId: 2,
      bytes: 1_000,
      fill: 2,
    }),
  ]
  candidates[1]!.encoded = sharedBytes
  candidates[0]!.encoded = sharedBytes
  const fitted = fitAdaptiveFaceCandidates(candidates, {
    maxFrames: 2,
    timelineStartMs: 0,
    timelineEndMs: 200,
    faceSampling: 'events-v1',
  })
  assert.deepEqual(fitted.map(({ timestampMs }) => timestampMs), [0, 100])
  assert.ok(fitted.every((candidate) => candidate.timestampMs !== 200))
  assert.ok(withinBudgets(fitted))
})

test('event fit keeps the witness under aggregate byte pressure', () => {
  const size = 2_000_000
  const candidates: EncodedFaceCandidate[] = [
    eventEncoded({
      index: 0,
      timestampMs: 0,
      ordinal: 0,
      importance: 0.6,
      eventId: 1,
      stateId: 1,
      bytes: size,
      fill: 1,
    }),
    eventEncoded({
      index: 1,
      timestampMs: 200,
      ordinal: 2,
      importance: 0.9,
      eventId: 3,
      stateId: 1,
      aba: true,
      matchedEventId: 1,
      matchedStateId: 1,
      matchedTimestampMs: 0,
      matchedOrdinal: 0,
      interveningEventId: 2,
      interveningStateId: 2,
      bytes: size,
      fill: 1,
    }),
    eventEncoded({
      index: 2,
      timestampMs: 300,
      ordinal: 3,
      importance: 0.8,
      eventId: 4,
      stateId: 4,
      bytes: size,
      fill: 3,
    }),
    eventEncoded({
      index: 3,
      timestampMs: 400,
      ordinal: 4,
      importance: 0.8,
      eventId: 5,
      stateId: 5,
      bytes: size,
      fill: 4,
    }),
    eventEncoded({
      index: 4,
      timestampMs: 100,
      ordinal: 1,
      importance: 0.1,
      eventId: 2,
      stateId: 2,
      bytes: size,
      fill: 2,
    }),
  ]
  const fitted = fitAdaptiveFaceCandidates(candidates, {
    maxFrames: 12,
    timelineStartMs: 0,
    timelineEndMs: 400,
    faceSampling: 'events-v1',
  })
  assert.ok(fitted.some(({ timestampMs }) => timestampMs === 100))
  assert.ok(fitted.length <= 4)
  assert.ok(withinBudgets(fitted))
  assert.ok(
    fitted.reduce((total, frame) => total + frame.encoded.length, 0) <= MAX_FACE_BINARY_BYTES,
  )
  assert.deepEqual(
    fitted.map(({ timestampMs }) => timestampMs),
    [...fitted.map(({ timestampMs }) => timestampMs)].sort((left, right) => left - right),
  )
})

test('event fit prefers segment diversity and utility over raw frame count', () => {
  const candidates: EncodedFaceCandidate[] = [
    ...Array.from({ length: 5 }, (_unused, index) =>
      eventEncoded({
        index,
        timestampMs: index * 100,
        segmentId: 0,
        bytes: 1_750_000,
        fill: index + 1,
        importance: 0.5,
      }),
    ),
    eventEncoded({
      index: 5,
      timestampMs: 500,
      segmentId: 1,
      bytes: 2_000_000,
      fill: 6,
      importance: 0.5,
    }),
  ]
  const fitted = fitAdaptiveFaceCandidates(candidates, {
    maxFrames: 12,
    timelineStartMs: 0,
    timelineEndMs: 500,
    faceSampling: 'events-v1',
  })
  assert.equal(fitted.length, 4)
  assert.ok(fitted.some(({ segmentId }) => segmentId === 1))
  assert.ok(withinBudgets(fitted))
})

test('event delivery rejects mixed or invalid metadata and unsupported option combinations', async () => {
  const canvasA = checkerCanvas({ view: 0 })
  const canvasB = checkerCanvas({ view: 1 })
  const valid = eventFrame(0, canvasA)
  const plain: Frame = {
    rgba: canvasA,
    width: WIDTH,
    height: HEIGHT,
    time: 0,
    timestampMs: 0,
  }
  await assert.rejects(selectEvents([valid, plain]), /metadata/)
  await assert.rejects(
    selectEvents([eventFrame(0, canvasA, { mode: 'events-v2' as never })]),
    /Unknown face sampling mode/,
  )
  await assert.rejects(
    selectEvents([eventFrame(0, canvasA, { timestampMs: 50 })]),
    /timestamp/,
  )
  await assert.rejects(selectEvents([eventFrame(0, canvasA, { ordinal: -1 })]), /ordinal/)
  await assert.rejects(
    selectEvents([eventFrame(0, canvasA, { fallback: true })]),
    /fallback/,
  )
  await assert.rejects(
    selectEvents([
      eventFrame(0, canvasA, { candidateId: 'duplicate' }),
      eventFrame(100, canvasB, { candidateId: 'duplicate' }),
    ]),
    /Duplicate face candidate id/,
  )
  const malformedDescriptor = {
    ...descriptorFor(canvasA),
    version: 99,
  } as unknown as FaceDescriptor
  await assert.rejects(
    selectEvents([eventFrame(0, canvasA, { descriptor: malformedDescriptor })]),
    /descriptor/,
  )
  await assert.rejects(
    selectFrames([valid], {
      task: 'face.analysis',
      video: false,
      adaptiveFace: true,
      faceSampling: 'events-v2' as never,
      signal,
    }),
    /Unknown face sampling mode/,
  )
  await assert.rejects(
    selectFrames([valid], {
      task: 'face.analysis',
      video: false,
      adaptiveFace: true,
      singleFrame: true,
      faceSampling: 'events-v1',
      signal,
    }),
    /multi-frame adaptive/,
  )
  await assert.rejects(
    selectFrames([valid], {
      task: 'image.ocr',
      video: false,
      faceSampling: 'events-v1',
      signal,
    }),
    /multi-frame adaptive/,
  )
  await assert.rejects(
    selectFrames([valid], {
      task: 'face.analysis',
      video: false,
      adaptiveFace: false,
      faceSampling: 'events-v1',
      signal,
    }),
    /multi-frame adaptive/,
  )
})

test('event delivery rejects more than twelve event inputs while legacy selection still caps', async () => {
  const frames = Array.from({ length: 15 }, (_unused, index) =>
    eventFrame(100 * index, distinctCanvas(index), {
      candidateId: `distinct-${index}`,
      eventId: index + 1,
      stateId: index + 1,
      eventKind: index === 0 ? 'opening' : 'scene-cut',
      importance: 0.7,
    }),
  )
  await assert.rejects(selectEvents(frames), /Too many adaptive face candidates/)
  assert.throws(
    () =>
      selectEventFaceCandidates(
        frames.map((original, index) => ({ original, preview: original, index })),
        { signal },
      ),
    /Too many adaptive face candidates/,
  )
  const legacy = await selectFrames(
    frames.map(({ rgba, width, height, timestampMs }) => ({
      rgba,
      width,
      height,
      time: timestampMs / 1000,
      timestampMs,
    })),
    { task: 'face.analysis', video: true, adaptiveFace: true, signal },
  )
  assert.ok(legacy.length >= 1 && legacy.length <= 12)
})

test('event delivery rejects malformed descriptor dimensions, arrays, tiles and histograms', async () => {
  const canvas = checkerCanvas({ view: 0 })
  const valid = descriptorFor(canvas)
  const malformed = [
    { ...valid, sourceWidth: 0 },
    { ...valid, sourceWidth: 100_000, sourceHeight: 100_000 },
    { ...valid, aspectRatio: 0 },
    { ...valid, lumaWidth: 97 },
    { ...valid, lumaWidth: valid.lumaWidth + 1 },
    { ...valid, luma: new Uint8Array(1) },
    { ...valid, alpha: new Uint8Array(1) },
    { ...valid, chroma: new Uint8Array(1) },
    { ...valid, tileLuma: new Uint8Array(1) },
    { ...valid, lumaHistogram: new Uint32Array(1) },
  ] as unknown as FaceDescriptor[]
  for (const descriptor of malformed) {
    await assert.rejects(
      selectEvents([eventFrame(0, canvas, { descriptor })]),
      /descriptor/,
    )
  }
})

test('event fit rejects an oversized input pool, rejects oversized frames, and honors abort', () => {
  const oversizedPool = Array.from({ length: 13 }, (_unused, index) =>
    eventEncoded({ index, timestampMs: index * 100 }),
  )
  assert.throws(
    () =>
      fitAdaptiveFaceCandidates(oversizedPool, {
        maxFrames: 12,
        timelineStartMs: 0,
        timelineEndMs: 1200,
        faceSampling: 'events-v1',
      }),
    /Too many adaptive face candidates/,
  )
  const oversizedFrame = eventEncoded({
    index: 0,
    timestampMs: 0,
    bytes: MAX_FACE_FRAME_BYTES + 1,
  })
  const validFrame = eventEncoded({ index: 1, timestampMs: 100, bytes: 100 })
  const fitted = fitAdaptiveFaceCandidates([oversizedFrame, validFrame], {
    maxFrames: 12,
    timelineStartMs: 0,
    timelineEndMs: 100,
    faceSampling: 'events-v1',
  })
  assert.deepEqual(fitted.map(({ index }) => index), [1])
  const aborted = new AbortController()
  aborted.abort()
  assert.throws(
    () =>
      fitAdaptiveFaceCandidates([validFrame], {
        maxFrames: 12,
        timelineStartMs: 0,
        timelineEndMs: 100,
        faceSampling: 'events-v1',
        signal: aborted.signal,
      }),
    /Abort|aborted/i,
  )
})

test('event selection is chronological and breaks equal-PTS ties by ordinal', async () => {
  const canvasA = checkerCanvas({ view: 0 })
  const canvasB = checkerCanvas({ view: 1 })
  const canvasC = checkerCanvas({ view: 2 })
  const canvasD = checkerCanvas({ view: 3 })
  const candidate = (
    timestampMs: number,
    ordinal: number,
    rgba: Buffer,
    candidateId: string,
    eventId: number,
  ) => {
    const original = eventFrame(timestampMs, rgba, {
      ordinal,
      candidateId,
      eventId,
      stateId: eventId,
    })
    return { original, preview: original, index: eventId }
  }
  const shuffled = [
    candidate(200, 3, canvasD, 't200', 3),
    candidate(0, 0, canvasB, 't0', 1),
    candidate(100, 2, canvasC, 't100-ordinal2', 4),
    candidate(100, 1, canvasA, 't100-ordinal1', 2),
  ]
  const selected = selectEventFaceCandidates(shuffled, { signal })
  assert.deepEqual(
    selected.map(({ metadata }) => metadata.candidateId),
    ['t0', 't100-ordinal1', 't100-ordinal2', 't200'],
  )
  const delivered = await selectEvents(shuffled.map(({ original }) => original))
  assert.deepEqual(
    delivered.map(({ timestampMs }) => timestampMs),
    [0, 100, 100, 200],
  )

  const tieFrames: EncodedFaceCandidate[] = [
    eventEncoded({
      index: 0,
      timestampMs: 100,
      ordinal: 2,
      importance: 0.5,
      bytes: 100,
      fill: 1,
    }),
    eventEncoded({
      index: 1,
      timestampMs: 100,
      ordinal: 1,
      importance: 0.5,
      bytes: 100,
      fill: 2,
    }),
  ]
  const fitted = fitAdaptiveFaceCandidates(tieFrames, {
    maxFrames: 1,
    timelineStartMs: 0,
    timelineEndMs: 100,
    faceSampling: 'events-v1',
  })
  assert.equal(fitted[0]?.ordinal, 1)
})

test('legacy adaptive delivery ignores event metadata and keeps its byte/digest semantics', async () => {
  const canvasA = checkerCanvas({ view: 0 })
  const canvasB = checkerCanvas({ view: 1 })
  const plain: Frame[] = [
    { rgba: canvasA, width: WIDTH, height: HEIGHT, time: 0, timestampMs: 0 },
    { rgba: canvasB, width: WIDTH, height: HEIGHT, time: 0.1, timestampMs: 100 },
    { rgba: canvasA, width: WIDTH, height: HEIGHT, time: 0.2, timestampMs: 200 },
  ]
  const annotated: Frame[] = [
    eventFrame(0, canvasA, { eventId: 1, stateId: 1 }),
    eventFrame(100, canvasB, { eventId: 2, stateId: 2, eventKind: 'scene-cut' }),
    eventFrame(200, canvasA, {
      eventId: 3,
      stateId: 1,
      eventKind: 'reappearance',
      aba: true,
      matchedEventId: 1,
      matchedStateId: 1,
      matchedTimestampMs: 0,
      matchedOrdinal: 0,
      interveningEventId: 2,
      interveningStateId: 2,
    }),
  ]
  const options = {
    task: 'face.analysis',
    video: false,
    adaptiveFace: true,
    reachableDisplays: 3,
    signal,
  }
  const plainFrames = await selectFrames(plain, options)
  const annotatedFrames = await selectFrames(annotated, options)
  assert.deepEqual(
    plainFrames.map(({ timestampMs }) => timestampMs),
    [0, 100],
  )
  assert.deepEqual(
    annotatedFrames.map(({ timestampMs }) => timestampMs),
    [0, 100],
  )
  assert.deepEqual(
    annotatedFrames.map(({ encoded }) => frameDigest(encoded)),
    plainFrames.map(({ encoded }) => frameDigest(encoded)),
  )
})

test('event mode keeps fallback metadata deliverable without a candidate id', async () => {
  const transparent = Buffer.alloc(WIDTH * HEIGHT * 4)
  const fallback = eventFrame(200, transparent, {
    candidateId: null,
    fallback: true,
    promoted: false,
    action: 'skip',
    reason: 'unusable-frame',
    importance: 0,
    quality: 0,
    eventId: null,
    eventKind: null,
    stateId: null,
    previousStateId: null,
    segmentId: 0,
    aba: false,
  })
  const delivered = await selectEvents([fallback])
  assert.equal(delivered.length, 1)
  assert.equal(delivered[0]?.timestampMs, 200)
})

for (const format of ['gif', 'webp'] as const) {
  test(`renderStillPreview keeps the existing still output for a single-display ${format}`, async () => {
    const scenario = singleDisplayScenario(format)
    const fixture = await prepareScenarioFixture(scenario, assetRoot)
    const legacy = await renderStillPreview({
      input: fixture.bytes,
      mimeType: scenario.mimeType,
      task: 'face.analysis',
      edge: 1536,
      singleFrame: false,
      adaptiveFace: true,
      signal,
    })
    const events = await renderStillPreview({
      input: fixture.bytes,
      mimeType: scenario.mimeType,
      task: 'face.analysis',
      edge: 1536,
      singleFrame: false,
      adaptiveFace: true,
      faceSampling: 'events-v1',
      signal,
    })
    assert.equal(events.length, 1)
    assert.equal(events[0]?.timestampMs, 0)
    assert.ok(events[0]?.encoded.equals(legacy[0]?.encoded ?? Buffer.alloc(0)))
  })
}

test('renderStillPreview keeps the existing still output for a still image with the option set', async () => {
  const png = await sharp({
    create: { width: 64, height: 48, channels: 3, background: '#336699' },
  })
    .png()
    .toBuffer()
  const legacy = await renderStillPreview({
    input: png,
    mimeType: 'image/png',
    task: 'face.analysis',
    edge: 1536,
    singleFrame: false,
    adaptiveFace: true,
    signal,
  })
  const events = await renderStillPreview({
    input: png,
    mimeType: 'image/png',
    task: 'face.analysis',
    edge: 1536,
    singleFrame: false,
    adaptiveFace: true,
    faceSampling: 'events-v1',
    signal,
  })
  assert.equal(events.length, 1)
  assert.equal(events[0]?.timestampMs, 0)
  assert.ok(events[0]?.encoded.equals(legacy[0]?.encoded ?? Buffer.alloc(0)))
})

for (const count of [3, 30]) {
  for (const noise of [false, true]) {
    test(`event delivery collapses ${noise ? 'near-redundant' : 'static'} ${count}-frame animation to one frame`, async () => {
      const input = await animatedNoisyWebp(count, noise)
      const delivered = await renderStillPreview({
        input,
        mimeType: 'image/webp',
        task: 'face.analysis',
        edge: 1536,
        singleFrame: false,
        adaptiveFace: true,
        faceSampling: 'events-v1',
        signal,
      })
      assert.equal(delivered.length, 1)
    })
  }
}

test('event selector accepts committed metadata through the video handoff', async () => {
  const delivered = await selectEvents([
    eventFrame(0, checkerCanvas({ view: 0 }), { eventId: 1, stateId: 1 }),
    eventFrame(100, checkerCanvas({ view: 1 }), {
      eventId: 2,
      stateId: 2,
      eventKind: 'scene-cut',
    }),
  ], { video: true })
  assert.deepEqual(delivered.map(({ timestampMs }) => timestampMs), [0, 100])
})

test('event fit precomputes view relations once, fast-paths full sets, and bounds constrained fits', () => {
  const fastCandidates = Array.from({ length: 12 }, (_unused, index) => ({
    ...eventEncoded({
      index,
      timestampMs: index * 100,
      ordinal: index,
      importance: 0.5,
      eventId: index + 1,
      stateId: index + 1,
      bytes: 1250,
      fill: index + 1,
    }),
    descriptor: descriptorFor(distinctCanvas(index)),
  }))
  const fastDiagnostics: unknown[] = []
  const fastFitted = fitAdaptiveFaceCandidates(fastCandidates, {
    maxFrames: 12,
    timelineStartMs: 0,
    timelineEndMs: 1100,
    faceSampling: 'events-v1',
    onEventFitDiagnostics: (diagnostics) => fastDiagnostics.push(diagnostics),
  })
  assert.equal(fastFitted.length, 12)
  assert.deepEqual(fastDiagnostics, [
    { pairComparisons: 66, subsetsEvaluated: 0, fastPath: true },
  ])

  const constrainedCandidates = Array.from({ length: 12 }, (_unused, index) => ({
    ...eventEncoded({
      index,
      timestampMs: index * 100,
      ordinal: index,
      importance: 0.5,
      eventId: index + 1,
      stateId: index + 1,
      bytes: 1_800_000,
      fill: index + 1,
    }),
    descriptor: descriptorFor(distinctCanvas(index)),
  }))
  const constrainedDiagnostics: unknown[] = []
  const constrainedFitted = fitAdaptiveFaceCandidates(constrainedCandidates, {
    maxFrames: 12,
    timelineStartMs: 0,
    timelineEndMs: 1100,
    faceSampling: 'events-v1',
    onEventFitDiagnostics: (diagnostics) => constrainedDiagnostics.push(diagnostics),
  })
  assert.ok(constrainedFitted.length >= 1 && constrainedFitted.length <= 12)
  assert.ok(withinBudgets(constrainedFitted))
  assert.deepEqual(constrainedDiagnostics, [
    { pairComparisons: 66, subsetsEvaluated: 4095, fastPath: false },
  ])

  if (process.env.NINE_DRIVE_EVENT_FIT_DIAGNOSTIC === '1') {
    for (let run = 0; run < 3; run++) {
      const fastStarted = performance.now()
      fitAdaptiveFaceCandidates(fastCandidates, {
        maxFrames: 12,
        timelineStartMs: 0,
        timelineEndMs: 1100,
        faceSampling: 'events-v1',
      })
      const fastMs = performance.now() - fastStarted
      const constrainedStarted = performance.now()
      fitAdaptiveFaceCandidates(constrainedCandidates, {
        maxFrames: 12,
        timelineStartMs: 0,
        timelineEndMs: 1100,
        faceSampling: 'events-v1',
      })
      const constrainedMs = performance.now() - constrainedStarted
      console.log(JSON.stringify({
        diagnostic: 'event-fit',
        run,
        pairComparisons: 66,
        fastPathMs: fastMs,
        constrainedPathMs: constrainedMs,
      }))
    }
  }
})

test('event fit preserves distinct late content and genuine ABA when room', async () => {
  const canvasA = checkerCanvas({ view: 0 })
  const canvasB = checkerCanvas({ view: 1 })
  const canvasC = checkerCanvas({ view: 2 })
  const descriptorA = descriptorFor(canvasA)
  const descriptorB = descriptorFor(canvasB)
  const descriptorC = descriptorFor(canvasC)
  const frames = [
    eventFrame(0, canvasA, {
      candidateId: 'a-1',
      eventId: 1,
      stateId: 1,
      importance: 0.8,
      quality: 0.6,
      eventKind: 'opening',
      descriptor: descriptorA,
    }),
    eventFrame(100, canvasB, {
      candidateId: 'b-2',
      eventId: 2,
      stateId: 2,
      importance: 0.9,
      quality: 0.7,
      eventKind: 'scene-cut',
      descriptor: descriptorB,
    }),
    eventFrame(200, canvasA, {
      candidateId: 'a-3',
      eventId: 3,
      stateId: 1,
      importance: 0.85,
      quality: 0.65,
      eventKind: 'reappearance',
      aba: true,
      matchedEventId: 1,
      matchedStateId: 1,
      matchedTimestampMs: 0,
      matchedOrdinal: 0,
      interveningEventId: 2,
      interveningStateId: 2,
      descriptor: descriptorA,
    }),
    eventFrame(300, canvasB, {
      candidateId: 'b-4',
      eventId: 4,
      stateId: 2,
      importance: 0.95,
      quality: 0.75,
      eventKind: 'reappearance',
      aba: true,
      matchedEventId: 2,
      matchedStateId: 2,
      matchedTimestampMs: 100,
      matchedOrdinal: 1,
      interveningEventId: 3,
      interveningStateId: 1,
      descriptor: descriptorB,
    }),
    eventFrame(400, canvasC, {
      candidateId: 'c-5',
      eventId: 5,
      stateId: 5,
      importance: 0.7,
      quality: 0.5,
      eventKind: 'scene-cut',
      descriptor: descriptorC,
    }),
  ]
  const selections = selectEventFaceCandidates(
    frames.map((original, index) => ({ original, preview: original, index })),
    { signal },
  )
  assert.equal(selections.length, 5)
  assert.equal(selections.filter((selection) => selection.genuineAba).length, 2)
  assert.ok(selections.every((selection) => selection.allocationScore <= 1))
  assert.ok(
    selections.some((selection) => selection.fallbackPriority > 1),
    'production allocator must contribute its additive ABA priority',
  )
  const encoded = selections.map((selection, index) =>
    encodedFromSelection(selection, Buffer.alloc(1_800_000, index + 1)),
  )
  const fitted = fitAdaptiveFaceCandidates(encoded, {
    maxFrames: 12,
    timelineStartMs: 0,
    timelineEndMs: 400,
    faceSampling: 'events-v1',
  })
  assert.deepEqual(fitted.map(({ timestampMs }) => timestampMs), [0, 100, 200, 400])
})

test('missing explicit intervening event is never rebound to another same-state occurrence', async () => {
  const canvasA = checkerCanvas({ view: 0 })
  const canvasB = checkerCanvas({ view: 1 })
  const canvasC = checkerCanvas({ view: 2 })
  const frames = [
    eventFrame(0, canvasA, {
      candidateId: 'a-1',
      eventId: 1,
      stateId: 1,
      importance: 0.8,
      eventKind: 'opening',
    }),
    eventFrame(100, canvasB, {
      candidateId: 'b-2',
      eventId: 2,
      stateId: 2,
      importance: 0.7,
      eventKind: 'scene-cut',
    }),
    eventFrame(200, canvasC, {
      candidateId: 'c-3',
      eventId: 3,
      stateId: 3,
      importance: 0.7,
      eventKind: 'scene-cut',
    }),
    eventFrame(400, canvasA, {
      candidateId: 'a-5',
      eventId: 5,
      stateId: 1,
      importance: 0.6,
      eventKind: 'reappearance',
      aba: true,
      matchedEventId: 1,
      matchedStateId: 1,
      matchedTimestampMs: 0,
      matchedOrdinal: 0,
      interveningEventId: 4,
      interveningStateId: 2,
    }),
  ]
  const selected = selectEventFaceCandidates(
    frames.map((original, index) => ({ original, preview: original, index })),
    { signal },
  )
  assert.deepEqual(selected.map(({ metadata }) => metadata.timestampMs), [0, 100, 200])
  assert.ok(selected.every((selection) => !selection.genuineAba))
  const delivered = await selectEvents(frames)
  assert.deepEqual(delivered.map(({ timestampMs }) => timestampMs), [0, 100, 200])

  const exactCandidates: EncodedFaceCandidate[] = [
    eventEncoded({
      index: 0,
      timestampMs: 0,
      ordinal: 0,
      importance: 0.8,
      eventId: 1,
      stateId: 1,
      bytes: 1000,
      fill: 1,
    }),
    eventEncoded({
      index: 1,
      timestampMs: 100,
      ordinal: 1,
      importance: 0.7,
      eventId: 2,
      stateId: 2,
      bytes: 1000,
      fill: 2,
    }),
    eventEncoded({
      index: 2,
      timestampMs: 200,
      ordinal: 2,
      importance: 0.7,
      eventId: 3,
      stateId: 3,
      bytes: 1000,
      fill: 3,
    }),
    eventEncoded({
      index: 4,
      timestampMs: 400,
      ordinal: 4,
      importance: 0.6,
      eventId: 5,
      stateId: 1,
      aba: true,
      matchedEventId: 1,
      matchedStateId: 1,
      matchedTimestampMs: 0,
      matchedOrdinal: 0,
      interveningEventId: 4,
      interveningStateId: 2,
      matchedCandidateIndex: 0,
      witnessCandidateIndex: 3,
      bytes: 1000,
      fill: 1,
    }),
  ]
  const fitted = fitAdaptiveFaceCandidates(exactCandidates, {
    maxFrames: 12,
    timelineStartMs: 0,
    timelineEndMs: 400,
    faceSampling: 'events-v1',
  })
  assert.deepEqual(fitted.map(({ timestampMs }) => timestampMs), [0, 100, 200])
})

test('video preview gates event sampling modes before reading the source', async () => {
  const read = async () => {
    throw new Error('video read must not run for an invalid event mode')
  }
  await assert.rejects(
    renderVideoPreview({
      total: 10,
      read,
      task: 'face.analysis',
      edge: 1536,
      singleFrame: false,
      adaptiveFace: false,
      faceSampling: 'events-v1',
      signal,
    }),
    /adaptive face/,
  )
  await assert.rejects(
    renderVideoPreview({
      total: 10,
      read,
      task: 'image.caption',
      edge: 1536,
      singleFrame: false,
      adaptiveFace: true,
      faceSampling: 'events-v1',
      signal,
    }),
    /multi-frame adaptive/,
  )
  await assert.rejects(
    renderVideoPreview({
      total: 10,
      read,
      task: 'face.analysis',
      edge: 1536,
      singleFrame: true,
      adaptiveFace: true,
      faceSampling: 'events-v1',
      signal,
    }),
    /multi-frame adaptive/,
  )
  await assert.rejects(
    renderVideoPreview({
      total: 10,
      read,
      task: 'face.analysis',
      edge: 1536,
      singleFrame: false,
      adaptiveFace: true,
      faceSampling: 'events-v2' as never,
      signal,
    }),
    /Unknown face sampling mode/,
  )
})

test('event fixture policy delivers the brief beta and reduces redundant views for GIF and WebP', async () => {
  for (const id of ['gif-brief-event', 'webp-brief-event']) {
    const entry = scenario(id)
    const baseline = await runScenarioObservation(entry, assetRoot, FROZEN_BASELINE_POLICY_ID)
    const eventMode = await runScenarioObservation(entry, assetRoot, EVENT_MODE_POLICY_ID)
    assert.equal(eventMode.policyId, EVENT_MODE_POLICY_ID)
    const event = eventMode.events['brief-subject']
    assert.ok(event)
    assert.equal(event.delivered, 'observed')
    assert.ok((eventMode.selection.deliveredStateCounts.beta ?? 0) >= 1)
    assert.equal(eventMode.selection.deliveredStates.includes('beta'), true)
    assert.ok(eventMode.selection.deliveredTimestampsMs.length <= 12)
    assert.ok(eventMode.redundantSameViewFrames <= 3)
    assert.ok(eventMode.redundantSameViewFrames < baseline.redundantSameViewFrames)
    assert.ok(eventMode.selection.deliveredTimestampsMs.length < baseline.selection.deliveredTimestampsMs.length)
    assert.equal(eventMode.metrics.observedDisplays?.status, 'measured')
    if (eventMode.metrics.observedDisplays?.status === 'measured')
      assert.equal(eventMode.metrics.observedDisplays.value, 30)
    assert.equal(eventMode.metrics.promotions?.status, 'measured')
    if (eventMode.metrics.promotions?.status === 'measured')
      assert.ok(eventMode.metrics.promotions.value >= 1)
    assert.equal(baseline.metrics.observedDisplays, undefined)
    if (process.env.NINE_DRIVE_EVENT_FIT_DIAGNOSTIC === '1') {
      console.log(JSON.stringify({
        diagnostic: 'event-fixture',
        scenarioId: id,
        samplingMs: eventMode.metrics.samplingMs,
        selectionMs: eventMode.metrics.selectionMs,
        baselineSamplingMs: baseline.metrics.samplingMs,
        baselineSelectionMs: baseline.metrics.selectionMs,
      }))
    }
  }
})

test('event fixture policy returns A/B/A in chronological order for GIF and WebP', async () => {
  for (const id of ['gif-reappearance', 'webp-reappearance']) {
    const entry = scenario(id)
    const observation = await runScenarioObservation(entry, assetRoot, EVENT_MODE_POLICY_ID)
    assert.deepEqual(observation.selection.deliveredTimestampsMs, [0, 100, 200])
    assert.deepEqual(observation.selection.deliveredStates, ['alpha', 'beta', 'alpha'])
    const event = observation.events['return-to-alpha']
    assert.ok(event)
    assert.equal(event.delivered, 'observed')
    assert.equal(observation.metrics.observedDisplays?.status, 'measured')
    if (observation.metrics.observedDisplays?.status === 'measured')
      assert.equal(observation.metrics.observedDisplays.value, 3)
    assert.equal(observation.metrics.promotions?.status, 'measured')
    if (observation.metrics.promotions?.status === 'measured')
      assert.equal(observation.metrics.promotions.value, 3)
  }
})

const hasVideoEventSupport = await probeLocalVideoEventSupport()

test.skipIf(!hasVideoEventSupport)(
  'event fixture policy retains brief video events within the frame cap',
  async () => {
    for (const id of ['video-short-brief-event', 'video-intermediate-brief-event']) {
      const entry = scenario(id)
      const observation = await runScenarioObservation(entry, assetRoot, EVENT_MODE_POLICY_ID)
      const event = observation.events['brief-subject']
      assert.ok(event)
      assert.equal(event.sampled, 'observed')
      assert.equal(event.delivered, 'observed')
      assert.ok(observation.selection.deliveredStates.includes('beta'))
      assert.ok(observation.selection.deliveredTimestampsMs.length <= 12)
    }
  },
  120_000,
)

test('renderVideoPreview forwards events-v1 through sampling and event selection', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'video-event-preview-'))
  const previousPath = process.env.PATH
  process.env.PATH = dir
  onTestFinished(async () => {
    if (previousPath === undefined) delete process.env.PATH
    else process.env.PATH = previousPath
    await rm(dir, { recursive: true, force: true })
  })
  const helper = `#!${process.execPath}
'use strict'
const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
const out = data => new Promise((resolve, reject) => process.stdout.write(data, error => error ? reject(error) : resolve()))
const chunks = process.stdin[Symbol.asyncIterator]()
let buffered = Buffer.alloc(0)
async function input(size) {
  while (buffered.length < size) {
    const next = await chunks.next()
    if (next.done) throw Error('unexpected EOF')
    buffered = Buffer.concat([buffered, next.value])
  }
  const result = buffered.subarray(0, size)
  buffered = buffered.subarray(size)
  return result
}
function canvas(key) {
  const rgba = Buffer.alloc(96 * 54 * 4)
  const first = key === 0 ? [210, 85, 45] : [20, 150, 190]
  const second = key === 0 ? [235, 205, 35] : [40, 208, 90]
  for (let y = 0; y < 54; y++) {
    for (let x = 0; x < 96; x++) {
      const color = (Math.floor(x / 4) + Math.floor(y / 4) + key) % 2 === 0 ? first : second
      const offset = (y * 96 + x) * 4
      rgba[offset] = color[0]; rgba[offset + 1] = color[1]; rgba[offset + 2] = color[2]; rgba[offset + 3] = 255
    }
  }
  return rgba
}
;(async () => {
  await out('V 1\\n')
  for (let index = 0; index < 2; index++) {
    const bytes = canvas(index)
    const time = index / 10
    const timestampMs = index * 100
    await out(Buffer.concat([Buffer.from('O ' + index + ' 0 96 54 ' + time + ' ' + timestampMs + ' 0\\n'), bytes]))
    const choice = await input(1)
    if (choice[0] !== 1) throw Error('expected promotion')
    await out(Buffer.concat([Buffer.from('F 96 54 ' + time + ' ' + timestampMs + '\\n'), bytes]))
  }
})().catch(() => { process.exitCode = 23 }).finally(() => process.stdin.destroy())
`
  await writeFile(join(dir, '9drive-video'), helper, { mode: 0o755 })
  const delivered = await renderVideoPreview({
    total: 64,
    read: async () => Buffer.alloc(1),
    task: 'face.analysis',
    edge: 1536,
    singleFrame: false,
    adaptiveFace: true,
    faceSampling: 'events-v1',
    signal,
  })
  assert.deepEqual(delivered.map(({ timestampMs }) => timestampMs), [0, 100])
  assert.ok(delivered.every(({ encoded }) => encoded.length > 0))
})
