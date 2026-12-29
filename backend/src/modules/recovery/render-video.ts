import type { VerifiedOutputOptions } from './verified-output.js'
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { unlink } from 'node:fs/promises'
import { pipeline } from 'node:stream/promises'
import { z } from 'zod'
import { range } from '../compression/validate-io.js'
import { movieReader } from '../compression/validate-mp4.js'
import { inspectContainer } from '../compression/validate-video-container.js'
import type { Asset } from '../compression/validate.js'
import { runRecoveryDecoder } from './sandbox.js'
import { assertCompleteRecoveryMovie } from './video-completeness.js'

export type RecoveryVideoOptions = VerifiedOutputOptions & {
  format: string
  expectedFrames?: number
  expectedDurationMs?: number
  sourceBytesBeforeRepair?: bigint
}

type Timeline = ReturnType<typeof assertCompleteRecoveryMovie>
type Frame = { pts: bigint; duration: bigint; numerator: bigint; denominator: bigint }
type FrameState = { count: number; first?: bigint; lastEnd?: bigint; numerator: bigint; denominator: bigint }
const zero = 0n
const one = 1n
const negativeOne = -1n
const wordBytes = 4
const boxHeaderBytes = 8n
const extendedBoxHeaderBytes = 16n
const enabledTrackFlags = 3
const maxTracks = 2
const maxSourceBytes = 10_737_418_240n
const maxHeaderGrowth = 12n
const maxHeaderBytes = 67_108_864n
const maxFrames = 216_000
const maxAudioFrames = 600_000
const maxDurationMs = 10_800_000
const milliseconds = 1000n
const millisecondsNumber = 1000
const aacFrameSamples = 1024n
const maxPixels = 8_294_400
// WHY: An AVC level describes decoder capability. Bound the actual frames, pixels,
// WHY: memory, and time independently even for encoders signalling levels 5 and 6.
const avcLevel = z.int().refine(level => /^(?:9|1[0-3]|[2-6][0-2])$/.test(String(level)))
const inputArgs = ['-format_whitelist', 'mov', '-codec_whitelist', 'h264,aac', '-enable_drefs', '0',
  '-use_absolute_path', '0', '-max_streams', '2', '-max_pixels', '8294400', '-threads', '1', '-f', 'mov', '-i', 'pipe:0']
const videoSchema = z.object({ codec_type: z.literal('video'), codec_name: z.literal('h264'),
  disposition: z.object({ attached_pic: z.literal(0) }), profile: z.enum(['Baseline', 'Constrained Baseline', 'Main', 'High', 'High 4:4:4 Predictive']),
  pix_fmt: z.literal('yuv420p'), field_order: z.literal('progressive'), level: avcLevel,
  width: z.number().int().positive(), height: z.number().int().positive() })
const audioSchema = z.object({ codec_type: z.literal('audio'), codec_name: z.literal('aac'), profile: z.literal('LC'),
  channel_layout: z.enum(['mono', 'stereo']), channels: z.union([z.literal(1), z.literal(2)]),
  sample_rate: z.enum(['32000', '44100', '48000']) })
const probeSchema = z.object({ streams: z.array(z.discriminatedUnion('codec_type', [videoSchema, audioSchema])) })

async function boxAt(asset: Asset, { signal, position }: { signal: AbortSignal; position: bigint }) {
  const head = await range(asset, { start: position, end: position + boxHeaderBytes - one, signal })
  const size = BigInt(head.readUInt32BE(0))
  const kind = head.toString('latin1', wordBytes, Number(boxHeaderBytes))
  if (size !== one) return { kind, size, header: boxHeaderBytes }
  const extra = await range(asset, { start: position + boxHeaderBytes, end: position + extendedBoxHeaderBytes - one, signal })
  return { kind, size: extra.readBigUInt64BE(), header: extendedBoxHeaderBytes }
}

async function readMovieBoxes(asset: Asset, signal: AbortSignal) {
  let position = zero
  let moov: Buffer | undefined
  let start = zero
  let end = zero
  while (position < asset.size) {
    const box = await boxAt(asset, { signal, position })
    if (box.size < box.header || position + box.size > asset.size) throw new Error('Invalid container')
    if (box.kind === 'moov') {
      if (box.size - box.header > maxHeaderBytes) throw new Error('Movie header too large')
      moov = await range(asset, { start: position + box.header, end: position + box.size - one, signal })
    }
    if (box.kind === 'mdat') { start = position + box.header; end = position + box.size }
    position += box.size
  }
  if (moov === undefined) throw new Error('Missing movie header')
  return { moov, start, end }
}

function checkTrackFlags(moov: Buffer, count: number) {
  const reader = movieReader(moov, true)
  const tracks = reader.parse(0, moov.length).filter(box => box.type === 'trak')
  const headers = tracks.flatMap(track => reader.children(track).filter(box => box.type === 'tkhd'))
  if (headers.length !== count || headers.some(header => header.end - header.data < wordBytes ||
    (moov.readUInt32BE(header.data) & enabledTrackFlags) !== enabledTrackFlags)) throw new Error('Disabled track')
}

// WHY: Structural checks prove full sample partition and reject hidden edits.
async function checkMovie(asset: Asset, { signal, repaired }: { signal: AbortSignal; repaired: boolean }) {
  const { facts } = await inspectContainer({ asset, signal })
  if (facts.tracks < 1 || facts.tracks > maxTracks) throw new Error('Unsupported track inventory')
  const { moov, start, end } = await readMovieBoxes(asset, signal)
  const timeline = assertCompleteRecoveryMovie(moov, { start, end, repaired })
  checkTrackFlags(moov, facts.tracks)
  return { timeline, tracks: facts.tracks }
}

function* decodedFrames(report: string): Generator<Frame> {
  let numerator = zero
  let denominator = zero
  for (const line of report.split('\n')) {
    const timebase = /^#tb 0: (\d+)\/(\d+)$/.exec(line)
    if (timebase !== null) { numerator = BigInt(timebase[1]); denominator = BigInt(timebase[2]); continue }
    if (line === '' || line.startsWith('#')) continue
    const match = /^\s*0,\s*-?\d+,\s*(-?\d+),\s*(\d+),\s*\d+,/.exec(line)
    if (match === null || numerator === zero || denominator === zero) throw new Error('Invalid decoded frame report')
    yield { pts: BigInt(match[1]), duration: BigInt(match[2]), numerator, denominator }
  }
}

function followsFrame(state: FrameState, { frame, timeline }: { frame: Frame; timeline?: Timeline }) {
  if (state.lastEnd === undefined || frame.pts === state.lastEnd) return true
  if (!timeline || timeline.jitter === zero || state.denominator !== frame.denominator || state.numerator !== frame.numerator) return false
  return withinTolerance((frame.pts - state.lastEnd) * frame.numerator * timeline.scale, timeline.jitter * frame.denominator)
}

function advanceFrame(state: FrameState, { frame, maxCount, timeline }: { frame: Frame; maxCount: number; timeline?: Timeline }) {
  if (frame.duration <= zero || !followsFrame(state, { frame, timeline })) throw new Error('Unproven frame timing')
  state.first ??= frame.pts
  state.lastEnd = frame.pts + frame.duration
  state.numerator = frame.numerator
  state.denominator = frame.denominator
  if (++state.count > maxCount) throw new Error('Unexpected frames')
}

function emptyFrameState(): FrameState {
  return { count: 0, numerator: zero, denominator: zero }
}

function withinTolerance(value: bigint, tolerance: bigint) {
  return value <= tolerance && value >= -tolerance
}

function checkVideoFrame(frame: Frame, { state, timeline }: { state: FrameState; timeline: Timeline }) {
  const expected = timeline.intervals.at(state.count - 1)
  const firstExpected = timeline.intervals.at(0)
  if (expected === undefined || firstExpected === undefined || state.first === undefined) throw new Error('Unexpected frames')
  const delta = (frame.pts - state.first) * frame.numerator * timeline.scale - (expected.start - firstExpected.start) * frame.denominator
  const length = frame.duration * frame.numerator * timeline.scale - expected.duration * frame.denominator
  const outputTick = frame.numerator * timeline.scale
  const millisecond = frame.denominator * timeline.scale / milliseconds
  const tolerance = outputTick < millisecond ? outputTick : millisecond
  if (!withinTolerance(delta, tolerance) || !withinTolerance(length, tolerance + timeline.jitter * frame.denominator)) throw new Error('Frame timeline mismatch')
}

function checkVideoDuration(state: FrameState, { frames, durationMs }: { frames: number; durationMs: number }) {
  if (state.count !== frames || state.first === undefined || state.lastEnd === undefined) throw new Error('Unexpected duration or frame count')
  const actual = (state.lastEnd - state.first) * state.numerator * milliseconds
  const expected = BigInt(Math.round(durationMs * millisecondsNumber)) * state.denominator / milliseconds
  if (!withinTolerance(actual - expected, state.denominator)) throw new Error('Unexpected duration or frame count')
}

function checkFrames(report: string, options: { frames: number; durationMs: number; timeline: Timeline }) {
  const state = emptyFrameState()
  for (const frame of decodedFrames(report)) {
    advanceFrame(state, { frame, maxCount: options.frames, timeline: options.timeline })
    checkVideoFrame(frame, { state, timeline: options.timeline })
  }
  checkVideoDuration(state, options)
}

function checkAudioDuration(state: FrameState, options: { expected: { duration: bigint; scale: bigint }; sampleRate: number }) {
  if (state.count === 0 || state.first === undefined || state.lastEnd === undefined || state.first < negativeOne || state.first > one) {
    throw new Error('Missing or delayed audio')
  }
  const { expected, sampleRate } = options
  const difference = (state.lastEnd - state.first) * state.numerator * expected.scale - expected.duration * state.denominator
  const tolerance = (aacFrameSamples * state.denominator * expected.scale / BigInt(sampleRate)) + state.denominator + state.numerator * expected.scale
  if (!withinTolerance(difference, tolerance)) throw new Error('Audio duration mismatch')
}

function checkAudioFrames(report: string, options: { expected: { duration: bigint; scale: bigint }; sampleRate: number }) {
  const state = emptyFrameState()
  for (const frame of decodedFrames(report)) advanceFrame(state, { frame, maxCount: maxAudioFrames })
  checkAudioDuration(state, options)
}

function validExpectedFrames(expectedFrames: number | undefined) {
  return expectedFrames === undefined || (Number.isSafeInteger(expectedFrames) && expectedFrames > 0 && expectedFrames <= maxFrames)
}

function allowedSize(size: bigint, original: bigint | undefined) {
  if (size <= zero) return false
  if (original === undefined) return size <= maxSourceBytes
  return original > zero && original <= maxSourceBytes && size <= original + maxHeaderGrowth
}

function supportedOptions(source: Asset, options: RecoveryVideoOptions) {
  const { expectedFrames, expectedDurationMs } = options
  if (options.format !== 'mp4' || !allowedSize(source.size, options.sourceBytesBeforeRepair)) return false
  if (!validExpectedFrames(expectedFrames)) return false
  return expectedDurationMs === undefined || (Number.isFinite(expectedDurationMs) && expectedDurationMs > 0 && expectedDurationMs <= maxDurationMs)
}

function expectedTiming(timeline: Timeline, options: RecoveryVideoOptions) {
  const intervals = timeline.intervals
  const total = intervals.reduce((sum, frame) => sum + frame.duration, zero)
  if (intervals.length === 0 || intervals.length > maxFrames || total * milliseconds > BigInt(maxDurationMs) * timeline.scale) {
    throw new Error('Video decode budget exceeded')
  }
  return { frames: options.expectedFrames ?? intervals.length,
    durationMs: options.expectedDurationMs ?? Number(total) * millisecondsNumber / Number(timeline.scale) }
}

async function probeTracks(source: Asset, options: { signal: AbortSignal; tracks: number }) {
  const probe = await runRecoveryDecoder({ program: 'ffprobe', asset: source, signal: options.signal, outputLimit: 65_536,
    args: [...inputArgs, '-count_packets', '-show_entries', 'stream=codec_name,codec_type,width,height,profile,pix_fmt,level,field_order,sample_rate,channels,channel_layout:stream_disposition=attached_pic', '-of', 'json'] })
  const result = probeSchema.safeParse(JSON.parse(probe.stdout) as unknown)
  if (!result.success) throw new Error('Unsupported video stream')
  const parsed = result.data
  const video = parsed.streams.filter(stream => stream.codec_type === 'video')
  const audio = parsed.streams.filter(stream => stream.codec_type === 'audio')
  if (parsed.streams.length !== options.tracks || video.length !== 1 || audio.length !== options.tracks - 1) throw new Error('Unsupported track inventory')
  const visual = video.at(0)
  if (visual === undefined || visual.width * visual.height > maxPixels) throw new Error('Unsupported video stream')
  return { digest: probe.digest, audio: audio.at(0) }
}

async function decodeAudio(source: Asset, options: { signal: AbortSignal; digest: string; timeline: Timeline; sampleRate: number }) {
  const decoded = await runRecoveryDecoder({ program: 'ffmpeg', asset: source, signal: options.signal, outputLimit: 64_000_000,
    args: ['-nostdin', '-xerror', '-err_detect', 'explode', ...inputArgs,
      '-map', '0:a:0', '-threads:a', '1', '-c:a', 'pcm_s16le', '-f', 'framecrc', 'pipe:1'] })
  if (decoded.digest !== options.digest) throw new Error('Source changed')
  if (options.timeline.audio === undefined) throw new Error('Missing audio inventory')
  checkAudioFrames(decoded.stdout, { expected: options.timeline.audio, sampleRate: options.sampleRate })
}

async function verifyDecoded(source: Asset, options: { signal: AbortSignal; tracks: number; timeline: Timeline; frames: number; durationMs: number }) {
  const probe = await probeTracks(source, options)
  const decoded = await runRecoveryDecoder({ program: 'ffmpeg', asset: source, signal: options.signal, outputLimit: 32_000_000,
    args: ['-nostdin', '-xerror', '-err_detect', 'explode', '-threads', '1', ...inputArgs,
      '-map', '0:v:0', '-threads:v', '1', '-fps_mode', 'passthrough', '-enc_time_base', 'demux', '-f', 'framecrc', 'pipe:1'] })
  if (probe.digest !== decoded.digest) throw new Error('Source changed')
  checkFrames(decoded.stdout, options)
  if (probe.audio !== undefined) await decodeAudio(source, { ...options, digest: decoded.digest, sampleRate: Number(probe.audio.sample_rate) })
  return decoded.digest
}

async function verifyWritten(path: string, options: { signal: AbortSignal; size: bigint; digest: string }) {
  const hash = createHash('sha256')
  let size = zero
  const written = createReadStream(path, { signal: options.signal })
  for await (const chunk of written as AsyncIterable<Buffer>) {
    size += BigInt(chunk.length)
    if (size > options.size) throw new Error('Unexpected output size')
    hash.update(chunk)
  }
  if (size !== options.size || hash.digest('hex') !== options.digest) throw new Error('Output changed')
}

async function copyVerified(source: Asset, options: { path: string; signal: AbortSignal; digest: string }) {
  const input = await source.open(zero, source.size - one)
  const output = createWriteStream(options.path, { flags: 'wx', mode: 0o600 })
  const state = { owned: false, size: zero }
  output.once('open', () => { state.owned = true })
  const hash = createHash('sha256')
  try {
    await pipeline(input, async function* (chunks: AsyncIterable<Buffer>) {
      for await (const chunk of chunks) {
        state.size += BigInt(chunk.length)
        if (state.size > source.size) throw new Error('Source too large')
        hash.update(chunk)
        yield chunk
      }
    }, output, { signal: options.signal })
    if (state.size !== source.size || hash.digest('hex') !== options.digest) throw new Error('Source changed')
    await verifyWritten(options.path, { ...options, size: source.size })
  } catch (error) {
    if (state.owned) await unlink(options.path).catch(() => undefined)
    throw error
  }
}

// WHY: Only a complete, proven AVC/AAC presentation is copied byte-for-byte.
export async function renderRecoveryVideo(source: Asset, options: RecoveryVideoOptions): Promise<{ mime: string } | null> {
  options.signal.throwIfAborted()
  if (!supportedOptions(source, options)) return null
  const movie = await checkMovie(source, { signal: options.signal, repaired: options.sourceBytesBeforeRepair !== undefined })
  const timing = expectedTiming(movie.timeline, options)
  const digest = await verifyDecoded(source, { ...movie, ...timing, signal: options.signal })
  await copyVerified(source, { path: options.output, signal: options.signal, digest })
  options.onVerified?.({ digest, bytes: source.size })
  return { mime: 'video/mp4' }
}
