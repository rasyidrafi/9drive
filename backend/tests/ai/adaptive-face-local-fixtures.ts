import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import sharp from 'sharp'
import {
  MAX_VIDEO_BYTES,
  MAX_VIDEO_RANGE_BYTES,
  MAX_VIDEO_REQUESTS,
} from '../../src/modules/media-frames/limits.js'
import { runSelection } from './adaptive-face-benchmark.js'

const execFileAsync = promisify(execFile)
const RECIPE_PATH = new URL('./fixtures/adaptive-face-baseline/recipe.json', import.meta.url)

export const FROZEN_BASELINE_POLICY_ID = 'baseline-51105b53'
export const EVENT_MODE_POLICY_ID = 'event-mode'

type FixtureFormat = 'gif' | 'webp' | 'mp4'
type EventOutcome = 'observed' | 'missed'
type FixtureState = 'alpha' | 'beta'

type RecipeEvent = {
  id: string
  startMs: number
  endMs: number
  frameIndex: number
}

type PolicyExpectation = {
  reachableDisplays?: number | null
  sampledTimestampsMs?: number[]
  candidateTimestampsMs?: number[]
  deliveredTimestampsMs?: number[]
  eventOutcomes?: Record<string, { sampled?: EventOutcome; delivered?: EventOutcome }>
  sameViewDeliveredFrames?: number
  redundantSameViewFrames?: number
  deliveredStateCounts?: Record<string, number>
  maxDeliveredFrames?: number
  maxRedundantSameViewFrames?: number
}

export type LocalFixtureScenario = {
  id: string
  behavior: string
  format: FixtureFormat
  mimeType: string
  width: number
  height: number
  fps: number | null
  frameDurationMs: number
  durationMs: number
  frameTimestampsMs: number[]
  movingMarker: boolean
  betaFrameIndices: number[]
  gopFrames: number | null
  videoCodec: string | null
  events: RecipeEvent[]
  expectations: Record<string, PolicyExpectation>
}

type LocalFixtureRecipe = {
  schemaVersion: number
  label: string
  frozenBaselineCommit: string
  policies: Record<string, Record<string, unknown>>
  scenarios: LocalFixtureScenario[]
}

export const localFixtureRecipe = JSON.parse(
  await readFile(RECIPE_PATH, 'utf8'),
) as LocalFixtureRecipe
export const localFixtureScenarios = localFixtureRecipe.scenarios

export type Metric<T> =
  | { status: 'measured'; value: T; scope?: string }
  | { status: 'inferred'; value: T; basis: string }
  | { status: 'unavailable'; reason: string }

export type ScenarioEventObservation = {
  id: string
  startMs: number
  endMs: number
  expectedState: FixtureState
  sampled: EventOutcome
  delivered: EventOutcome
  missStage: 'observed' | 'selection' | 'not-sampled'
  reachability: Metric<'decoded-reachable' | 'not-reachable'>
}

export type ScenarioObservation = {
  scenarioId: string
  policyId: string
  behavior: string
  format: FixtureFormat
  source: {
    width: number
    height: number
    durationMs: number
    frameCount: number
    bytes: number
    sha256: string
  }
  sampled: {
    timestampsMs: number[]
    frameCount: number
    frameBytes: number
    reachableDisplays: Metric<number>
  }
  selection: {
    candidateTimestampsMs: number[]
    deliveredTimestampsMs: number[]
    deliveredBytes: number
    deliveredStates: string[]
    deliveredStateCounts: Record<string, number>
  }
  events: Record<string, ScenarioEventObservation>
  sameViewDeliveredFrames: number
  redundantSameViewFrames: number
  metrics: {
    samplingMs: Metric<number>
    selectionMs: Metric<number>
    localRangeRequests: Metric<number>
    localRangeBytes: Metric<number>
    maxLocalRangeBytes: Metric<number>
    outputFrames: Metric<number>
    outputFrameBytes: Metric<number>
    deliveredFrames: Metric<number>
    deliveredBytes: Metric<number>
    encodeOperations: Metric<number>
    peakRssBytes: Metric<number>
    decodedFrames: Metric<number>
    nativeHelperPeakRssBytes: Metric<number>
    observedDisplays?: Metric<number>
    promotions?: Metric<number>
  }
}

export type PreparedFixture = {
  scenarioId: string
  relativeAsset: string
  assetPath: string
  bytes: Buffer
  sha256: string
}

const PALETTE: ReadonlyArray<readonly [number, number, number]> = [
  [112, 112, 112],
  [30, 60, 140],
  [210, 85, 45],
  [20, 150, 190],
  [235, 205, 35],
  [24, 24, 24],
  [238, 238, 238],
  [208, 40, 168],
  [40, 208, 90],
  [80, 60, 220],
  [240, 150, 30],
  [20, 200, 200],
  [180, 60, 120],
  [250, 250, 250],
  [10, 10, 10],
  [128, 0, 128],
]
const TICK_COLOR_COUNT = 8
const FIRST_TICK_COLOR = 5
const GIF_CODE_BITS = 5
const GIF_CLEAR_CODE = 16
const GIF_END_CODE = 17
const GIF_MIN_CODE_SIZE = 4
const MAX_GIF_SUBBLOCK = 255
const SUBJECT_MARGIN_PIXELS = 2
const STATE_MATCH_LIMIT = 100

function sceneLayout(width: number, height: number) {
  const tickSize = Math.max(16, Math.floor(height / 8))
  return {
    tickSize,
    tickTop: Math.floor(height * 0.04),
    tickColumns: Math.max(1, Math.floor(width / tickSize)),
    subject: {
      left: Math.floor(width * 0.2),
      top: Math.floor(height * 0.25),
      width: Math.floor(width * 0.6),
      height: Math.floor(height * 0.6),
    },
  }
}

function stateAtFrame(scenario: LocalFixtureScenario, frameIndex: number): FixtureState {
  if (scenario.frameTimestampsMs[frameIndex] === undefined)
    throw new Error('Fixture frame index is outside its timeline')
  return scenario.betaFrameIndices.includes(frameIndex) ? 'beta' : 'alpha'
}

function recipeEventState(scenario: LocalFixtureScenario, event: RecipeEvent): FixtureState {
  const frameIndex = event.frameIndex
  if (!Number.isInteger(frameIndex) || frameIndex < 0 || frameIndex >= scenario.frameTimestampsMs.length)
    throw new Error(`Event ${event.id} frameIndex is outside ${scenario.id} timeline`)
  const startMs = scenario.frameTimestampsMs[frameIndex]
  if (event.startMs !== startMs)
    throw new Error(
      `Event ${event.id} startMs ${event.startMs} does not match frame ${frameIndex} timestamp ${String(startMs)}`,
    )
  if (!(event.endMs > event.startMs))
    throw new Error(`Event ${event.id} endMs must be after startMs`)
  const expectedState = stateAtFrame(scenario, frameIndex)
  let lastFrameIndex = -1
  for (let index = frameIndex; index < scenario.frameTimestampsMs.length; index++) {
    const timestampMs = scenario.frameTimestampsMs[index]
    if (timestampMs === undefined || timestampMs >= event.endMs) break
    const state = stateAtFrame(scenario, index)
    if (state !== expectedState)
      throw new Error(
        `Event ${event.id} interval includes frame ${index} at ${timestampMs}ms in state ${state}, expected ${expectedState}`,
      )
    lastFrameIndex = index
  }
  if (lastFrameIndex < frameIndex)
    throw new Error(`Event ${event.id} does not cover any declared display`)
  const boundaryMs = scenario.frameTimestampsMs[lastFrameIndex + 1] ?? scenario.durationMs
  if (event.endMs !== boundaryMs)
    throw new Error(
      `Event ${event.id} endMs ${event.endMs} does not match display boundary ${boundaryMs}`,
    )
  return expectedState
}

export function validateLocalFixtureScenario(scenario: LocalFixtureScenario): void {
  const timestamps = scenario.frameTimestampsMs
  if (timestamps.length === 0 || timestamps[0] !== 0)
    throw new Error(`${scenario.id} must start at timestamp 0 with at least one display`)
  for (let index = 1; index < timestamps.length; index++)
    if ((timestamps[index] ?? 0) <= (timestamps[index - 1] ?? -1))
      throw new Error(`${scenario.id} frame timestamps must be strictly increasing`)
  if (scenario.durationMs <= (timestamps.at(-1) ?? -1))
    throw new Error(`${scenario.id} duration must extend past its final frame timestamp`)
  for (const index of scenario.betaFrameIndices)
    if (!Number.isInteger(index) || index < 0 || index >= timestamps.length)
      throw new Error(`${scenario.id} betaFrameIndices contains an out-of-range frame index`)
  for (const event of scenario.events) recipeEventState(scenario, event)
}

function paletteIndexAt(
  scenario: LocalFixtureScenario,
  frameIndex: number,
  x: number,
  y: number,
): number {
  const { tickSize, tickTop, tickColumns, subject } = sceneLayout(scenario.width, scenario.height)
  if (scenario.movingMarker) {
    const tickLeft = (frameIndex % tickColumns) * tickSize
    if (
      x >= tickLeft &&
      x < tickLeft + tickSize &&
      y >= tickTop &&
      y < tickTop + tickSize
    )
      return FIRST_TICK_COLOR + (frameIndex % TICK_COLOR_COUNT)
  }
  if (
    x >= subject.left &&
    x < subject.left + subject.width &&
    y >= subject.top &&
    y < subject.top + subject.height
  ) {
    const pattern =
      (Math.floor((x - subject.left) / 4) + Math.floor((y - subject.top) / 4)) % 2
    const state = stateAtFrame(scenario, frameIndex)
    if (state === 'alpha') return pattern === 0 ? 1 : 2
    return pattern === 0 ? 3 : 4
  }
  return 0
}

function renderFrameRgba(scenario: LocalFixtureScenario, frameIndex: number): Buffer {
  const output = Buffer.alloc(scenario.width * scenario.height * 4)
  for (let y = 0; y < scenario.height; y++) {
    for (let x = 0; x < scenario.width; x++) {
      const color = PALETTE[paletteIndexAt(scenario, frameIndex, x, y)]
      if (!color) throw new Error('Fixture palette index is invalid')
      const offset = (y * scenario.width + x) * 4
      output[offset] = color[0]
      output[offset + 1] = color[1]
      output[offset + 2] = color[2]
      output[offset + 3] = 255
    }
  }
  return output
}

function renderFrameRgb(scenario: LocalFixtureScenario, frameIndex: number): Buffer {
  const output = Buffer.alloc(scenario.width * scenario.height * 3)
  for (let y = 0; y < scenario.height; y++) {
    for (let x = 0; x < scenario.width; x++) {
      const index = paletteIndexAt(scenario, frameIndex, x, y)
      const color = PALETTE[index]
      if (!color) throw new Error('Fixture palette index is invalid')
      // WHY: High-frequency background texture keeps video range traffic
      // representative without touching the subject or marker regions.
      const delta =
        index === 0 ? (((x * 17 + y * 11 + frameIndex * 23) & 15) - 8) : 0
      const offset = (y * scenario.width + x) * 3
      output[offset] = Math.max(0, Math.min(255, color[0] + delta))
      output[offset + 1] = Math.max(0, Math.min(255, color[1] + delta))
      output[offset + 2] = Math.max(0, Math.min(255, color[2] + delta))
    }
  }
  return output
}

function encodeGif(scenario: LocalFixtureScenario): Buffer {
  if (scenario.frameDurationMs % 10 !== 0)
    throw new Error('GIF fixture frame duration must be a multiple of 10 ms')
  const header = Buffer.alloc(13)
  header.write('GIF89a', 0, 6, 'ascii')
  header.writeUInt16LE(scenario.width, 6)
  header.writeUInt16LE(scenario.height, 8)
  header[10] = 0x83
  const palette = Buffer.from(PALETTE.flat())
  const frames = scenario.frameTimestampsMs.map((_timestamp, frameIndex) => {
    const delay = scenario.frameDurationMs / 10
    const control = Buffer.from([
      0x21,
      0xf9,
      4,
      0,
      delay & 0xff,
      (delay >> 8) & 0xff,
      0,
      0,
    ])
    const descriptor = Buffer.alloc(10)
    descriptor[0] = 0x2c
    descriptor.writeUInt16LE(scenario.width, 5)
    descriptor.writeUInt16LE(scenario.height, 7)
    let bits = 0
    let pending = 0
    const compressed: number[] = []
    const writeCode = (code: number) => {
      bits |= code << pending
      pending += GIF_CODE_BITS
      while (pending >= 8) {
        compressed.push(bits & 0xff)
        bits >>>= 8
        pending -= 8
      }
    }
    for (let y = 0; y < scenario.height; y++) {
      for (let x = 0; x < scenario.width; x++) {
        writeCode(GIF_CLEAR_CODE)
        writeCode(paletteIndexAt(scenario, frameIndex, x, y))
      }
    }
    writeCode(GIF_END_CODE)
    if (pending > 0) compressed.push(bits & 0xff)
    const blocks: number[] = [GIF_MIN_CODE_SIZE]
    for (let at = 0; at < compressed.length; at += MAX_GIF_SUBBLOCK) {
      const data = compressed.slice(at, at + MAX_GIF_SUBBLOCK)
      blocks.push(data.length, ...data)
    }
    blocks.push(0)
    return Buffer.concat([control, descriptor, Buffer.from(blocks)])
  })
  return Buffer.concat([header, palette, ...frames, Buffer.from([0x3b])])
}

function u24(value: number): Buffer {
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

function webpChunks(input: Buffer): Buffer[] {
  const result: Buffer[] = []
  for (let at = 12; at < input.length; ) {
    const length = input.readUInt32LE(at + 4)
    const next = at + 8 + length + (length & 1)
    result.push(input.subarray(at, next))
    at = next
  }
  return result
}

async function encodeAnimatedWebp(scenario: LocalFixtureScenario): Promise<Buffer> {
  const extended = Buffer.alloc(10)
  extended[0] = 0x12
  u24(scenario.width - 1).copy(extended, 4)
  u24(scenario.height - 1).copy(extended, 7)
  const animation = Buffer.alloc(6)
  const frames: Buffer[] = []
  for (let frameIndex = 0; frameIndex < scenario.frameTimestampsMs.length; frameIndex++) {
    const image = await sharp(renderFrameRgba(scenario, frameIndex), {
      raw: { width: scenario.width, height: scenario.height, channels: 4 },
    })
      .webp({ lossless: true })
      .toBuffer()
    const picture = webpChunks(image).filter((chunk) =>
      ['ALPH', 'VP8 ', 'VP8L'].includes(chunk.toString('ascii', 0, 4)),
    )
    const frameHeader = Buffer.concat([
      u24(0),
      u24(0),
      u24(scenario.width - 1),
      u24(scenario.height - 1),
      u24(scenario.frameDurationMs),
      Buffer.from([0]),
    ])
    frames.push(webpChunk('ANMF', Buffer.concat([frameHeader, ...picture])))
  }
  const body = Buffer.concat([
    Buffer.from('WEBP'),
    webpChunk('VP8X', extended),
    webpChunk('ANIM', animation),
    ...frames,
  ])
  const header = Buffer.alloc(8)
  header.write('RIFF', 0, 4, 'ascii')
  header.writeUInt32LE(body.length, 4)
  return Buffer.concat([header, body])
}

async function encodeVideoFixture(
  scenario: LocalFixtureScenario,
  outputPath: string,
): Promise<void> {
  if (scenario.fps === null || scenario.gopFrames === null)
    throw new Error('Video fixture is missing its frame rate or GOP size')
  const args = [
    '-hide_banner',
    '-nostdin',
    '-v',
    'error',
    '-y',
    '-f',
    'rawvideo',
    '-pix_fmt',
    'rgb24',
    '-s:v',
    `${scenario.width}x${scenario.height}`,
    '-r',
    String(scenario.fps),
    '-i',
    'pipe:0',
    '-an',
    '-c:v',
    'libx264',
    '-threads:v',
    '1',
    '-preset',
    'ultrafast',
    '-crf',
    '30',
    '-g',
    String(scenario.gopFrames),
    '-keyint_min',
    String(scenario.gopFrames),
    '-sc_threshold',
    '0',
    '-bf',
    '0',
    '-pix_fmt',
    'yuv420p',
    '-map_metadata',
    '-1',
    '-movflags',
    '+faststart',
    '-fflags',
    '+bitexact',
    outputPath,
  ]
  const child = spawn('ffmpeg', args, { stdio: ['pipe', 'ignore', 'ignore'] })
  let spawnFailure: Error | undefined
  child.on('error', (error) => {
    spawnFailure = error
  })
  child.stdin.on('error', () => undefined)
  for (let frameIndex = 0; frameIndex < scenario.frameTimestampsMs.length; frameIndex++) {
    const frame = renderFrameRgb(scenario, frameIndex)
    if (!child.stdin.write(frame)) await once(child.stdin, 'drain')
  }
  child.stdin.end()
  const [exitCode] = (await once(child, 'close')) as [number | null, NodeJS.Signals | null]
  if (spawnFailure) throw spawnFailure
  if (exitCode !== 0) throw new Error(`ffmpeg fixture encode failed with exit code ${String(exitCode)}`)
}

export async function probeLocalVideoFixtureSupport(): Promise<boolean> {
  try {
    await execFileAsync('which', ['ffmpeg'])
    const { stdout } = await execFileAsync('ffmpeg', ['-hide_banner', '-encoders'])
    if (!stdout.includes('libx264')) return false
    await execFileAsync('which', ['9drive-video'])
    return true
  } catch {
    return false
  }
}

export async function probeLocalVideoEventSupport(): Promise<boolean> {
  if (!(await probeLocalVideoFixtureSupport())) return false
  return await new Promise<boolean>((resolve) => {
    const child = spawn('9drive-video', ['1', '384', 'face-events-v1'], {
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    let output = ''
    let failed = false
    const timer = setTimeout(() => {
      failed = true
      child.kill('SIGKILL')
    }, 5000)
    child.stdout.on('data', (chunk: Buffer) => {
      if (output.length < 16) output += chunk.toString('ascii')
    })
    child.on('error', () => {
      failed = true
    })
    child.once('close', () => {
      clearTimeout(timer)
      resolve(!failed && output.startsWith('V 1\n'))
    })
  })
}

export async function prepareScenarioFixture(
  scenario: LocalFixtureScenario,
  assetRoot: string,
): Promise<PreparedFixture> {
  await mkdir(assetRoot, { recursive: true })
  const relativeAsset = `${scenario.id}.${scenario.format}`
  const assetPath = join(assetRoot, relativeAsset)
  if (scenario.format === 'mp4') await encodeVideoFixture(scenario, assetPath)
  else if (scenario.format === 'gif') await writeFile(assetPath, encodeGif(scenario))
  else await writeFile(assetPath, await encodeAnimatedWebp(scenario))
  const bytes = await readFile(assetPath)
  return {
    scenarioId: scenario.id,
    relativeAsset,
    assetPath,
    bytes,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  }
}

type RawSelection = Awaited<ReturnType<typeof runSelection>>

type StatePrototypes = { alpha: RGB; beta: RGB }
type RGB = { red: number; green: number; blue: number }

function subjectColorMeans(
  scenario: LocalFixtureScenario,
  rgba: Buffer,
  width: number,
  height: number,
): RGB {
  if (width !== scenario.width || height !== scenario.height)
    throw new Error('Delivered fixture frame dimensions do not match the source')
  const subject = sceneLayout(scenario.width, scenario.height).subject
  const left = subject.left + SUBJECT_MARGIN_PIXELS
  const top = subject.top + SUBJECT_MARGIN_PIXELS
  const right = subject.left + subject.width - SUBJECT_MARGIN_PIXELS
  const bottom = subject.top + subject.height - SUBJECT_MARGIN_PIXELS
  let red = 0
  let green = 0
  let blue = 0
  let count = 0
  for (let y = top; y < bottom; y++) {
    for (let x = left; x < right; x++) {
      const offset = (y * width + x) * 4
      red += rgba[offset] ?? 0
      green += rgba[offset + 1] ?? 0
      blue += rgba[offset + 2] ?? 0
      count++
    }
  }
  if (count === 0) throw new Error('Fixture subject region is empty')
  return { red: red / count, green: green / count, blue: blue / count }
}

function statePrototypes(scenario: LocalFixtureScenario): StatePrototypes {
  const alpha = subjectColorMeans(
    scenario,
    renderFrameRgba(scenario, 0),
    scenario.width,
    scenario.height,
  )
  const betaIndex = scenario.betaFrameIndices[0] ?? scenario.events[0]?.frameIndex ?? 0
  const beta = subjectColorMeans(
    scenario,
    renderFrameRgba(scenario, betaIndex),
    scenario.width,
    scenario.height,
  )
  return { alpha, beta }
}

function classifyState(
  scenario: LocalFixtureScenario,
  rgba: Buffer,
  width: number,
  height: number,
  prototypes: StatePrototypes,
): string {
  const actual = subjectColorMeans(scenario, rgba, width, height)
  const distance = (reference: RGB) =>
    Math.hypot(
      actual.red - reference.red,
      actual.green - reference.green,
      actual.blue - reference.blue,
    )
  const alphaDistance = distance(prototypes.alpha)
  const betaDistance = distance(prototypes.beta)
  if (Math.min(alphaDistance, betaDistance) > STATE_MATCH_LIMIT)
    throw new Error('Delivered fixture frame does not match any declared scene state')
  return alphaDistance <= betaDistance ? 'alpha' : 'beta'
}

async function classifyDeliveredFrame(
  scenario: LocalFixtureScenario,
  encodedBase64: string,
  prototypes: StatePrototypes,
): Promise<string> {
  const { data, info } = await sharp(Buffer.from(encodedBase64, 'base64'))
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true })
  return classifyState(scenario, data, info.width, info.height, prototypes)
}

function sortedCounts(states: string[]): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const state of [...states].sort())
    counts[state] = (counts[state] ?? 0) + 1
  return counts
}

function timestampInEvent(event: RecipeEvent, timestampMs: number): boolean {
  return event.startMs <= timestampMs && timestampMs < event.endMs
}

function observeEvent(
  scenario: LocalFixtureScenario,
  event: RecipeEvent,
  selection: RawSelection,
  deliveredStates: string[],
): ScenarioEventObservation {
  const expectedState = recipeEventState(scenario, event)
  const sampledHit = selection.sampledTimestampsMs.some((timestampMs) =>
    timestampInEvent(event, timestampMs),
  )
  const deliveredHit = selection.delivered.some(
    ({ timestampMs }, index) =>
      timestampInEvent(event, timestampMs) && deliveredStates[index] === expectedState,
  )
  const sampled: EventOutcome = sampledHit ? 'observed' : 'missed'
  const delivered: EventOutcome = deliveredHit ? 'observed' : 'missed'
  const missStage: ScenarioEventObservation['missStage'] = deliveredHit
    ? 'observed'
    : sampledHit
      ? 'selection'
      : 'not-sampled'
  let reachability: Metric<'decoded-reachable' | 'not-reachable'>
  if (scenario.format !== 'mp4') {
    const reachable = selection.reachableDisplays
    if (reachable === null)
      throw new Error('Animation fixture did not report its reachable displays')
    reachability = {
      status: 'measured',
      value: event.frameIndex < reachable ? 'decoded-reachable' : 'not-reachable',
      scope: `onReachableDisplays reported ${reachable} of ${scenario.frameTimestampsMs.length} displays`,
    }
  } else if (
    scenario.gopFrames === scenario.frameTimestampsMs.length &&
    event.frameIndex > 0 &&
    selection.delivered.some(({ timestampMs }) => timestampMs >= event.endMs)
  ) {
    reachability = {
      status: 'inferred',
      value: 'decoded-reachable',
      basis:
        'single-GOP stream emitted a later target, so the decoder must have traversed intermediate frames; native protocol reports only emitted frames',
    }
  } else {
    reachability = {
      status: 'unavailable',
      reason:
        'native video helper reports only emitted frames; decoded coverage is not exposed by the protocol',
    }
  }
  return {
    id: event.id,
    startMs: event.startMs,
    endMs: event.endMs,
    expectedState,
    sampled,
    delivered,
    missStage,
    reachability,
  }
}

function reportedMetric<T>(
  value: T,
  scope?: string,
): Metric<T> {
  return scope === undefined
    ? { status: 'measured', value }
    : { status: 'measured', value, scope }
}

export async function runScenarioObservation(
  scenario: LocalFixtureScenario,
  assetRoot: string,
  policyId: string = FROZEN_BASELINE_POLICY_ID,
): Promise<ScenarioObservation> {
  if (policyId !== FROZEN_BASELINE_POLICY_ID && policyId !== EVENT_MODE_POLICY_ID)
    throw new Error(`Local fixture policy is not supported: ${policyId}`)
  validateLocalFixtureScenario(scenario)
  const fixture = await prepareScenarioFixture(scenario, assetRoot)
  const selection = await runSelection(
    {
      assetPath: fixture.relativeAsset,
      format: scenario.format,
      variant: 'v2',
    },
    {
      assetRoot,
      ...(policyId === EVENT_MODE_POLICY_ID ? { faceSampling: 'events-v1' as const } : {}),
    },
  )
  const prototypes = statePrototypes(scenario)
  const deliveredStates: string[] = []
  for (const { encodedBase64 } of selection.delivered)
    deliveredStates.push(await classifyDeliveredFrame(scenario, encodedBase64, prototypes))
  const deliveredStateCounts = sortedCounts(deliveredStates)
  const sameViewDeliveredFrames = Math.max(0, ...Object.values(deliveredStateCounts))
  const redundantSameViewFrames = Object.values(deliveredStateCounts).reduce(
    (total, count) => total + Math.max(0, count - 1),
    0,
  )
  const events: Record<string, ScenarioEventObservation> = {}
  for (const event of scenario.events)
    events[event.id] = observeEvent(scenario, event, selection, deliveredStates)
  const isVideo = scenario.format === 'mp4'
  const peakRss =
    selection.peakRssBytes === null
      ? ({ status: 'unavailable', reason: 'peak RSS is not available on this platform' } as const)
      : {
          status: 'measured' as const,
          value: selection.peakRssBytes,
          scope: selection.peakRssScope,
        }
  return {
    scenarioId: scenario.id,
    policyId,
    behavior: scenario.behavior,
    format: scenario.format,
    source: {
      width: scenario.width,
      height: scenario.height,
      durationMs: scenario.durationMs,
      frameCount: scenario.frameTimestampsMs.length,
      bytes: fixture.bytes.length,
      sha256: fixture.sha256,
    },
    sampled: {
      timestampsMs: selection.sampledTimestampsMs,
      frameCount: selection.sampledCount,
      frameBytes: selection.sampledFrameBytes,
      reachableDisplays:
        selection.reachableDisplays === null
          ? {
              status: 'unavailable',
              reason:
                'native video helper reports only emitted frames; no reachable display counter exists',
            }
          : reportedMetric(selection.reachableDisplays),
    },
    selection: {
      candidateTimestampsMs: selection.candidateTimestampsMs,
      deliveredTimestampsMs: selection.delivered.map(({ timestampMs }) => timestampMs),
      deliveredBytes: selection.deliveredBytes,
      deliveredStates,
      deliveredStateCounts,
    },
    events,
    sameViewDeliveredFrames,
    redundantSameViewFrames,
    metrics: {
      samplingMs: reportedMetric(selection.sampleMs, 'production sampleAnimation/sampleVideo wall time'),
      selectionMs: reportedMetric(selection.selectionMs, selection.selectionMsScope),
      localRangeRequests: reportedMetric(
        selection.rangeCount,
        isVideo
          ? 'calls to the provided read after production videoBudget coalescing/cache'
          : 'in-memory animation input performs no range reads',
      ),
      localRangeBytes: reportedMetric(
        selection.rangeBytes,
        isVideo
          ? 'bytes returned by the provided read after production videoBudget coalescing/cache'
          : 'in-memory animation input performs no range reads',
      ),
      maxLocalRangeBytes: reportedMetric(
        selection.maxRangeBytes,
        isVideo ? 'largest single call to the provided read' : 'in-memory animation input performs no range reads',
      ),
      outputFrames: reportedMetric(selection.sampledCount, 'frames emitted by production sampler'),
      outputFrameBytes: reportedMetric(
        selection.sampledFrameBytes,
        'sum of RGBA bytes in frames emitted by production sampler',
      ),
      deliveredFrames: reportedMetric(
        selection.deliveredCount,
        'frames returned by production selectFrames',
      ),
      deliveredBytes: reportedMetric(
        selection.deliveredBytes,
        'sum of encoded WebP bytes returned by production selectFrames',
      ),
      encodeOperations: {
        status: 'inferred',
        value: selection.candidateCount,
        basis:
          'frame-selection.ts encodes one WebP per selected candidate when each frame is below the 2 MiB limit; internal Sharp calls are not instrumented',
      },
      ...(selection.observedDisplays === null ? {} : {
        observedDisplays: reportedMetric(
          selection.observedDisplays,
          'FaceSamplingReport.observed from events-v1 animation sampling via onFaceSamplingReport',
        ),
        promotions: reportedMetric(
          selection.promotions ?? 0,
          'FaceSamplingReport.promotions from events-v1 animation sampling via onFaceSamplingReport',
        ),
      }),
      peakRssBytes: peakRss,
      decodedFrames: {
        status: 'unavailable',
        reason: isVideo
          ? 'native video helper protocol emits only selected frames and reports no decoded-frame counter'
          : 'production animation API reports reachableDisplays, not an instrumented decoded-frame counter',
      },
      nativeHelperPeakRssBytes: {
        status: 'unavailable',
        reason: isVideo
          ? '9drive-video runs in a separate process and its RSS is not reported by the reader protocol'
          : 'in-memory animation sampling has no native helper process',
      },
    },
  }
}

function measuredNumber(metric: Metric<number>): number {
  if (metric.status !== 'measured')
    throw new Error(`Expected a measured metric, received ${metric.status}`)
  return metric.value
}

export function assertCostCapture(observation: ScenarioObservation): void {
  const metricValues = Object.values(observation.metrics) as Metric<unknown>[]
  for (const metric of metricValues) {
    if (metric.status === 'measured' && typeof metric.value === 'number')
      assertNonNegativeFinite(metric.value)
    if (metric.status === 'inferred') assertOk(metric.basis.length > 0, 'inferred metric needs a basis')
    if (metric.status === 'unavailable') assertOk(metric.reason.length > 0, 'unavailable metric needs a reason')
  }
  assertOk(observation.metrics.decodedFrames.status === 'unavailable', 'decodedFrames must be unavailable')
  assertOk(
    observation.metrics.nativeHelperPeakRssBytes.status === 'unavailable',
    'native helper RSS must be unavailable',
  )
  assertOk(
    observation.metrics.encodeOperations.status === 'inferred',
    'encodeOperations must be inferred',
  )
  const requests = measuredNumber(observation.metrics.localRangeRequests)
  const bytes = measuredNumber(observation.metrics.localRangeBytes)
  const maxBytes = measuredNumber(observation.metrics.maxLocalRangeBytes)
  if (observation.format === 'mp4') {
    assertOk(requests >= 1 && requests <= MAX_VIDEO_REQUESTS, 'video range requests exceed the provider contract')
    assertOk(bytes > 0 && bytes <= MAX_VIDEO_BYTES, 'video range bytes exceed the provider contract')
    assertOk(maxBytes > 0 && maxBytes <= MAX_VIDEO_RANGE_BYTES, 'video range size exceeds the provider contract')
  } else {
    assertOk(requests === 0 && bytes === 0 && maxBytes === 0, 'animation must not issue range reads')
  }
  assertOk(measuredNumber(observation.metrics.outputFrames) > 0, 'sampler must output frames')
  assertOk(measuredNumber(observation.metrics.outputFrameBytes) > 0, 'sampler output must contain pixels')
  const deliveredFrames = measuredNumber(observation.metrics.deliveredFrames)
  assertOk(deliveredFrames >= 1 && deliveredFrames <= 12, 'delivery must stay within twelve frames')
  assertOk(
    deliveredFrames === observation.selection.deliveredTimestampsMs.length,
    'delivered metric must match timestamps',
  )
  assertOk(measuredNumber(observation.metrics.deliveredBytes) > 0, 'delivery must encode frame bytes')
  const encodeOperations = observation.metrics.encodeOperations
  assertOk(
    encodeOperations.status === 'inferred' &&
      encodeOperations.value === observation.selection.candidateTimestampsMs.length,
    'inferred encode count must follow the selected candidate count',
  )
  const peakRss = observation.metrics.peakRssBytes
  if (peakRss.status === 'measured') assertOk(peakRss.value > 0, 'peak RSS must be positive')
  assertOk(
    observation.selection.deliveredTimestampsMs.every(
      (timestamp, index, all) => index === 0 || timestamp >= (all[index - 1] ?? 0),
    ),
    'delivered timestamps must be chronological',
  )
  assertOk(
    observation.source.frameCount > 0 && observation.source.bytes > 0,
    'source fixture must contain frames and bytes',
  )
}

function assertOk(condition: boolean, message: string): void {
  if (!condition) throw new Error(message)
}

function assertNonNegativeFinite(value: number): void {
  assertOk(Number.isFinite(value) && value >= 0, 'metric must be finite and non-negative')
}

function sortedRecord(input: Record<string, number>): Record<string, number> {
  return Object.fromEntries(Object.entries(input).sort(([left], [right]) => left.localeCompare(right)))
}

export function assertScenarioExpectation(
  scenario: LocalFixtureScenario,
  policyId: string,
  observation: ScenarioObservation,
): void {
  const expectation = scenario.expectations[policyId]
  if (!expectation) throw new Error(`No fixture expectation exists for policy ${policyId}`)
  validateLocalFixtureScenario(scenario)
  assertOk(observation.scenarioId === scenario.id, 'observation scenario mismatch')
  assertOk(observation.policyId === policyId, 'observation policy mismatch')
  if (expectation.reachableDisplays === null) {
    assertOk(
      observation.sampled.reachableDisplays.status === 'unavailable',
      'expected unreported reachable displays',
    )
  } else if (expectation.reachableDisplays !== undefined) {
    assertOk(
      observation.sampled.reachableDisplays.status === 'measured' &&
        observation.sampled.reachableDisplays.value === expectation.reachableDisplays,
      `reachable displays mismatch for ${scenario.id}: expected ${expectation.reachableDisplays}`,
    )
  }
  if (expectation.sampledTimestampsMs)
    assertDeepEqual(
      observation.sampled.timestampsMs,
      expectation.sampledTimestampsMs,
      `${scenario.id} sampled timestamps`,
    )
  if (expectation.candidateTimestampsMs)
    assertDeepEqual(
      observation.selection.candidateTimestampsMs,
      expectation.candidateTimestampsMs,
      `${scenario.id} candidate timestamps`,
    )
  if (expectation.deliveredTimestampsMs)
    assertDeepEqual(
      observation.selection.deliveredTimestampsMs,
      expectation.deliveredTimestampsMs,
      `${scenario.id} delivered timestamps`,
    )
  for (const [eventId, expected] of Object.entries(expectation.eventOutcomes ?? {})) {
    const actual = observation.events[eventId]
    assertOk(actual !== undefined, `${scenario.id} is missing event ${eventId}`)
    if (expected.sampled) assertOk(actual.sampled === expected.sampled, `${scenario.id}:${eventId} sampled outcome mismatch`)
    if (expected.delivered)
      assertOk(actual.delivered === expected.delivered, `${scenario.id}:${eventId} delivered outcome mismatch`)
  }
  if (expectation.sameViewDeliveredFrames !== undefined)
    assertOk(
      observation.sameViewDeliveredFrames === expectation.sameViewDeliveredFrames,
      `${scenario.id} same-view frame count mismatch`,
    )
  if (expectation.redundantSameViewFrames !== undefined)
    assertOk(
      observation.redundantSameViewFrames === expectation.redundantSameViewFrames,
      `${scenario.id} redundant frame count mismatch`,
    )
  if (expectation.deliveredStateCounts)
    assertDeepEqual(
      sortedRecord(observation.selection.deliveredStateCounts),
      sortedRecord(expectation.deliveredStateCounts),
      `${scenario.id} delivered state counts`,
    )
  if (expectation.maxDeliveredFrames !== undefined)
    assertOk(
      observation.selection.deliveredTimestampsMs.length <= expectation.maxDeliveredFrames,
      `${scenario.id} exceeded its delivery cap`,
    )
  if (expectation.maxRedundantSameViewFrames !== undefined)
    assertOk(
      observation.redundantSameViewFrames <= expectation.maxRedundantSameViewFrames,
      `${scenario.id} exceeded its redundant same-view frame limit`,
    )
  assertOk(
    observation.selection.deliveredTimestampsMs.every(
      (timestamp) => timestamp >= 0 && timestamp < scenario.durationMs,
    ),
    `${scenario.id} delivered a timestamp outside its duration`,
  )
}

function assertDeepEqual(actual: unknown, expected: unknown, label: string): void {
  const left = JSON.stringify(actual)
  const right = JSON.stringify(expected)
  if (left !== right) throw new Error(`${label} mismatch: ${left} !== ${right}`)
}

export function compactObservationReport(observation: ScenarioObservation) {
  return {
    scenarioId: observation.scenarioId,
    policyId: observation.policyId,
    format: observation.format,
    source: observation.source,
    sampledTimestampsMs: observation.sampled.timestampsMs,
    reachableDisplays:
      observation.sampled.reachableDisplays.status === 'measured'
        ? observation.sampled.reachableDisplays.value
        : observation.sampled.reachableDisplays.status,
    candidateTimestampsMs: observation.selection.candidateTimestampsMs,
    deliveredTimestampsMs: observation.selection.deliveredTimestampsMs,
    deliveredStates: observation.selection.deliveredStates,
    deliveredStateCounts: observation.selection.deliveredStateCounts,
    sameViewDeliveredFrames: observation.sameViewDeliveredFrames,
    redundantSameViewFrames: observation.redundantSameViewFrames,
    events: observation.events,
    metrics: observation.metrics,
  }
}
