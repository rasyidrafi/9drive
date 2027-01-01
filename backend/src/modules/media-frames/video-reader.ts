import { spawn } from 'node:child_process'
import type { Readable, Writable } from 'node:stream'
import { mediaConfig } from '../../config/media.js'
import { abortable } from './abortable.js'
import { BudgetExceeded } from './budget.js'
import { type MediaDimensions, parseMediaDimensions } from './dimensions.js'
import {
  createFaceEventDetector,
  describeFaceFrame,
  type FaceEventDetector,
  type FaceObservationDecision,
  type FaceRetainedReferenceResolver,
} from './face-events.js'
import {
  createFaceReservoir,
  type FaceReservoir,
  type FaceRetainedCandidate,
} from './face-reservoir.js'
import { maxSamples, previewEdge } from './timeline.js'
import type { FaceSamplingMode, Frame, FrameFaceSamplingMetadata, ReadRange } from './types.js'

const MAX_HEADER_BYTES = 128
const BYTES_PER_KIB = 1024
const BYTES_PER_MIB = 1_048_576
const MAX_READ_KIB = 512
const MAX_READ_BYTES = MAX_READ_KIB * BYTES_PER_KIB
// WHY: Bound IPC separately from the provider budget so cached reads cannot run indefinitely.
const MAX_IPC_READS = 4096
const MAX_IPC_MIB = 64
const MAX_IPC_BYTES = MAX_IPC_MIB * BYTES_PER_MIB
// WHY: Adaptive face sampling seeks across the full file; its range traffic
// WHY: legitimately exceeds the poster budget, so it gets its own envelope.
const MAX_ADAPTIVE_IPC_READS = 16384
const MAX_ADAPTIVE_IPC_MIB = 256
const MAX_ADAPTIVE_IPC_BYTES = MAX_ADAPTIVE_IPC_MIB * BYTES_PER_MIB
const FRAME_HEADER_FIELDS = 5
const LINE_FEED = 10
const ASCII_SPACE = 32
const ASCII_TILDE = 126
const RGBA_BYTES_PER_PIXEL = 4
const DETAILED_EDGE = 1536
const MAX_ADAPTIVE_FACE_SAMPLES = 12
const HELPER_EXIT_GRACE_MS = 500
const FACE_SAMPLING_EVENTS_V1: FaceSamplingMode = 'events-v1'
const EVENT_VERSION_LINE = 'V 1'
const EVENT_OBSERVATION_FIELDS = 8
const MAX_FACE_OBSERVATIONS = 512
const MAX_OBSERVATION_WIDTH = 96
const MAX_OBSERVATION_HEIGHT = 54
const DECISION_SKIP = 0
const DECISION_PROMOTE = 1
type VideoEdge = typeof previewEdge | typeof DETAILED_EDGE
type VideoMode = 'poster' | 'face-v2' | 'face-events-v1'
type RangeRequest = { offset: number; size: number }
type VideoSource = {
  total: number
  read: ReadRange
  signal: AbortSignal
  edge: VideoEdge
  adaptiveFace?: boolean
  faceSampling?: FaceSamplingMode
  onDimensions?: (dimensions: MediaDimensions) => void
}
type ResolvedVideoSource = VideoSource & { mode: VideoMode }
export type VideoFrameOptions = Omit<VideoSource, 'edge'> & { edge?: VideoEdge }

function resolveFaceSampling(value: unknown): FaceSamplingMode | undefined {
  if (value === undefined) return undefined
  if (value !== FACE_SAMPLING_EVENTS_V1) throw new Error('Unknown face sampling mode')
  return FACE_SAMPLING_EVENTS_V1
}

function resolveVideoMode(
  adaptiveFace: boolean | undefined,
  faceSampling: unknown,
): VideoMode {
  if (resolveFaceSampling(faceSampling) !== undefined) {
    if (adaptiveFace !== true) throw new Error('Face sampling mode requires adaptive face sampling')
    return 'face-events-v1'
  }
  return adaptiveFace === true ? 'face-v2' : 'poster'
}

function spawnVideo(source: ResolvedVideoSource) {
  const { total, edge, onDimensions } = source
  // WHY: The helper gets no source URL/path, credentials, proxy or loader environment.
  const args = [String(total), String(edge)]
  if (source.mode === 'face-v2') args.push('face-v2')
  else if (source.mode === 'face-events-v1') args.push('face-events-v1')
  return spawn('9drive-video', args, {
    stdio: ['pipe', 'pipe', 'pipe'],
    shell: false,
    env: {
      PATH: mediaConfig.executablePath ?? '/usr/local/bin:/usr/bin:/bin',
      ...(onDimensions ? { NINEDRIVE_VIDEO_DIMENSIONS: '1' } : {}),
    },
  })
}

function destroyPipe(pipe: Readable | Writable) {
  try {
    pipe.destroy()
  } catch {
    // WHY: A broken pipe must not prevent termination.
  }
}

const HELPER_STDERR_CAP = 8192
const HELPER_ERROR_TAIL_LENGTH = 300

function observeVideo(child: ReturnType<typeof spawnVideo>) {
  let closed = false
  let spawnFailed = false
  let stderrTail = ''
  /* WHY: Drain stderr into a bounded tail so helper diagnostics survive for
   * error reporting instead of being discarded (and the pipe never fills). */
  child.stderr.on('data', (chunk: Buffer) => {
    stderrTail = (stderrTail + chunk.toString('utf8')).slice(-HELPER_STDERR_CAP)
  })
  child.stderr.on('error', () => undefined)
  const reaped = new Promise<void>((resolve) =>
    child.once('close', () => {
      closed = true
      resolve()
    }),
  )
  const hasExited = () => closed || child.exitCode !== null || child.signalCode !== null
  child.on('error', () => {
    spawnFailed = true
  })
  for (const emitter of [child.stdin, child.stdout]) emitter.on('error', () => undefined)
  const stop = () => {
    destroyPipe(child.stdin)
    destroyPipe(child.stdout)
    if (hasExited()) return
    try {
      child.kill('SIGKILL')
    } catch {
      // WHY: The close event still owns reaping if the child already exited.
    }
  }
  return { child, hasExited, reaped, stop, spawnFailed: () => spawnFailed, stderrTail: () => stderrTail }
}

function parseDimension(text: string, edge: number) {
  const value = Number(text)
  return /^[0-9]+$/.test(text) && Number.isInteger(value) && value >= 1 && value <= edge
    ? value
    : undefined
}

function parseTime(text: string) {
  const parts = text.split(/[eE]/)
  const [mantissa] = parts
  const exponent = parts.at(1)
  if (parts.length > 2 || !/^[+-]?(?:[0-9]+|[0-9]+\.[0-9]*|\.[0-9]+)$/.test(mantissa))
    return undefined
  if (exponent !== undefined && !/^[+-]?[0-9]+$/.test(exponent)) return undefined
  const time = Number(text)
  return Number.isFinite(time) && time >= 0 && time <= 1 ? time : undefined
}

function parseTimestampMs(text: string): number | undefined {
  if (!/^[0-9]+$/.test(text)) return undefined
  const value = Number(text)
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

type FrameHeader = {
  width: number
  height: number
  time: number
  timestampMs: number
}

function parseFrameHeader(line: string, edge: VideoEdge): FrameHeader | undefined {
  const fields = line.split(' ')
  if (fields.length !== FRAME_HEADER_FIELDS) return undefined
  const [kind, widthText, heightText, timeText, timestampText] = fields
  if (kind !== 'F') return undefined
  const width = parseDimension(widthText, edge)
  const height = parseDimension(heightText, edge)
  const time = parseTime(timeText)
  const timestampMs = parseTimestampMs(timestampText)
  if (
    width === undefined ||
    height === undefined ||
    time === undefined ||
    timestampMs === undefined
  )
    return undefined
  return { width, height, time, timestampMs }
}

function parseFrame(line: string, edge: VideoEdge): Frame | undefined {
  const header = parseFrameHeader(line, edge)
  if (!header) return undefined
  return {
    rgba: Buffer.allocUnsafe(header.width * header.height * RGBA_BYTES_PER_PIXEL),
    ...header,
  }
}

function isValidRange({ offset, size }: RangeRequest, total: number) {
  return (
    Number.isSafeInteger(offset) &&
    Number.isSafeInteger(size) &&
    size >= 1 &&
    size <= MAX_READ_BYTES &&
    size <= total &&
    offset <= total - size
  )
}

function writeRange(stdin: Writable, bytes: Buffer) {
  return new Promise<boolean>((resolve) => {
    if (stdin.destroyed) return resolve(false)
    try {
      stdin.write(bytes, (error) => resolve(!error))
    } catch {
      resolve(false)
    }
  })
}

function createRangeSession(source: VideoSource, process: ReturnType<typeof observeVideo>) {
  let reads = 0
  let ipcBytes = 0
  let failure: { error: unknown } | undefined
  let budgetExceeded = false
  let protocolFailure = false
  const { read, total, signal } = source
  const { child, hasExited } = process
  const maxIpcReads = source.adaptiveFace ? MAX_ADAPTIVE_IPC_READS : MAX_IPC_READS
  const maxIpcBytes = source.adaptiveFace ? MAX_ADAPTIVE_IPC_BYTES : MAX_IPC_BYTES

  function allowRead(request: RangeRequest) {
    if (!isValidRange(request, total)) {
      protocolFailure = true
      return false
    }
    if (++reads > maxIpcReads) {
      budgetExceeded = true
      return false
    }
    ipcBytes += request.size
    // WHY: A decoder that already exited must not trigger a new provider read.
    if (ipcBytes > maxIpcBytes) {
      budgetExceeded = true
      return false
    }
    if (hasExited() || child.stdin.destroyed) {
      protocolFailure = true
      return false
    }
    return true
  }

  async function serve(request: RangeRequest) {
    if (!allowRead(request)) return false
    const { offset, size } = request
    let bytes: Buffer
    try {
      bytes = await abortable(signal, () =>
        read({ start: offset, end: offset + size - 1, total, signal }),
      )
      if (!Buffer.isBuffer(bytes) || bytes.length !== size) throw new Error('Incomplete range')
    } catch (error) {
      // WHY: Never publish partial output after a lost lease, changed source or other read failure.
      if (error instanceof BudgetExceeded) budgetExceeded = true
      else failure = { error }
      return false
    }
    const written = await abortable(signal, () => writeRange(child.stdin, bytes))
    if (!written) protocolFailure = true
    return written
  }
  return {
    serve,
    failure: () => failure,
    budgetExceeded: () => budgetExceeded,
    protocolFailure: () => protocolFailure,
  }
}

type HeaderBufferState = { header: Buffer; headerLength: number }

function appendHeaderLine({
  state,
  chunk,
  at,
}: {
  state: HeaderBufferState
  chunk: Buffer
  at: number
}): { next: number; line?: string } | null {
  const newline = chunk.indexOf(LINE_FEED, at)
  const end = newline < 0 ? chunk.length : newline
  const length = end - at
  if (state.headerLength + length > MAX_HEADER_BYTES) return null
  chunk.copy(state.header, state.headerLength, at, end)
  state.headerLength += length
  if (newline < 0) return { next: end }
  const bytes = state.header.subarray(0, state.headerLength)
  state.headerLength = 0
  // WHY: Buffer's ASCII decoder masks the high bit, so validate before conversion.
  if (bytes.some((byte) => byte < ASCII_SPACE || byte > ASCII_TILDE)) return null
  return { next: newline + 1, line: bytes.toString('ascii') }
}

class FrameOutput {
  private readonly headerState: HeaderBufferState = {
    header: Buffer.allocUnsafe(MAX_HEADER_BYTES),
    headerLength: 0,
  }
  private pending?: { frame: Frame; offset: number }
  readonly frames: Frame[] = []
  dimensions?: MediaDimensions

  constructor(
    private readonly edge: VideoEdge,
    readonly maxFrames: number,
  ) {}

  get complete() {
    return this.pending === undefined && this.headerState.headerLength === 0
  }

  consume(chunk: Buffer, at: number): { next: number; range?: RangeRequest } | null {
    if (this.pending) return { next: this.appendFrame(chunk, at) }
    const header = appendHeaderLine({ state: this.headerState, chunk, at })
    if (!header || header.line === undefined) return header
    if (header.line.startsWith('D ')) {
      this.dimensions ??= parseMediaDimensions(header.line.slice(2))
      return header
    }
    const request = /^R ([0-9]+) ([0-9]+)$/.exec(header.line)
    if (request)
      return { next: header.next, range: { offset: Number(request[1]), size: Number(request[2]) } }
    if (header.line.startsWith('V') || header.line.startsWith('O')) {
      throw videoProtocolError()
    }
    const frame = parseFrame(header.line, this.edge)
    if (!frame) return null
    this.pending = { frame, offset: 0 }
    return header
  }

  private appendFrame(chunk: Buffer, at: number) {
    const pending = this.pending
    if (!pending) return at
    const { frame, offset } = pending
    const length = Math.min(chunk.length - at, frame.rgba.length - offset)
    chunk.copy(frame.rgba, offset, at, at + length)
    pending.offset += length
    if (pending.offset === frame.rgba.length) {
      this.frames.push(frame)
      this.pending = undefined
    }
    return at + length
  }

}

type VideoSession = {
  signal: AbortSignal
  output: FrameOutput
  ranges: ReturnType<typeof createRangeSession>
  strictProtocol: boolean
}

async function consumeChunk(chunk: Buffer, { output, ranges, signal, strictProtocol }: VideoSession) {
  let at = 0
  while (at < chunk.length) {
    if (signal.aborted) return false
    if (output.frames.length === output.maxFrames) {
      if (strictProtocol) throw new Error('Too many video helper frames')
      return false
    }
    const step = output.consume(chunk, at)
    if (!step) throw new Error('Invalid video helper output')
    if (step.range && !(await ranges.serve(step.range))) return false
    at = step.next
  }
  return true
}

async function consumeVideo(stdout: Readable, session: VideoSession) {
  const { output, ranges, strictProtocol } = session
  for await (const data of stdout) {
    if (!await consumeChunk(data as Buffer, session)) break
    if (!strictProtocol && output.frames.length === output.maxFrames) break
  }
  if (strictProtocol && (ranges.protocolFailure() || !output.complete)) {
    throw new Error('Incomplete or invalid video helper output')
  }
}

async function reapVideo(process: ReturnType<typeof observeVideo>, cleanEof: boolean) {
  // WHY: stdout can reach EOF before the child exit event. A normal exit must not be turned into SIGKILL.
  if (!cleanEof) process.stop()
  const grace = setTimeout(process.stop, HELPER_EXIT_GRACE_MS)
  try {
    await process.reaped
  } finally {
    clearTimeout(grace)
  }
}

function validateSession(session: VideoSession, { process, protocolFailure }: {
  process: ReturnType<typeof observeVideo>; protocolFailure?: Error
}) {
  const { signal, ranges, strictProtocol } = session
  const failure = ranges.failure()
  if (failure) throw failure.error
  signal.throwIfAborted()
  if (protocolFailure) throw protocolFailure
  if (strictProtocol && !ranges.budgetExceeded() && !process.spawnFailed() && process.child.exitCode !== 0) {
    /* WHY: Helpers often exit non-zero on a damaged trailing segment after
     * producing usable samples. Partial frames degrade analysis less than
     * failing the whole job (and its retries) outright. */
    const frames = session.output.frames.length
    const tail = process.stderrTail().replace(/\s+/g, ' ').trim().slice(-HELPER_ERROR_TAIL_LENGTH)
    if (frames === 0) throw new Error(tail ? `Video helper failed: ${tail}` : 'Video helper failed')
    console.warn(`[media-frames] video helper exited ${process.child.exitCode} with ${frames} frames; accepting partial samples${tail ? ` (${tail})` : ''}`)
  }
}

function videoProtocolError(message = 'Invalid video helper output'): Error {
  const error = new Error(message)
  error.name = 'VideoProtocolError'
  return error
}

function isVideoProtocolError(error: unknown): error is Error {
  return error instanceof Error && error.name === 'VideoProtocolError'
}

type ObservationHeader = {
  ordinal: number
  region: number
  width: number
  height: number
  time: number
  timestampMs: number
  short: number
}

type PendingObservation = {
  header: ObservationHeader
  rgba: Buffer
  offset: number
}

type PendingFrame = {
  frame: Frame
  offset: number
}

type ExpectedFrame = {
  token: string
  decision: FaceObservationDecision
  region: number
  time: number
  timestampMs: number
}

type DetectorRef = { current?: FaceEventDetector }

type EventVideoState = {
  source: VideoSource
  process: ReturnType<typeof observeVideo>
  ranges: ReturnType<typeof createRangeSession>
  reservoir: FaceReservoir<Frame>
  detector: DetectorRef
  dimensions?: MediaDimensions
  headerState: HeaderBufferState
  phase: 'version' | 'header' | 'observation' | 'frame'
  versionSeen: boolean
  hasOutput: boolean
  pendingObservation: PendingObservation | null
  pendingFrame: PendingFrame | null
  expectingFrame: ExpectedFrame | null
  nextOrdinal: number
  lastRegion: number | null
  short: number | null
  hasCommittedFrame: boolean
  resolveRetainedReference: FaceRetainedReferenceResolver
}

function parseObservationOrdinal(text: string): number | undefined {
  const value = parseTimestampMs(text)
  return value !== undefined && value < MAX_FACE_OBSERVATIONS ? value : undefined
}

function parseObservationShort(text: string): number | undefined {
  if (text === '0') return 0
  if (text === '1') return 1
  return undefined
}

function observationFields(line: string): string[] | undefined {
  const fields = line.split(' ')
  return fields.length === EVENT_OBSERVATION_FIELDS && fields[0] === 'O' ? fields : undefined
}

function parseObservationDimensions(
  fields: readonly string[],
): { width: number; height: number } | undefined {
  const width = parseDimension(fields[3] ?? '', MAX_OBSERVATION_WIDTH)
  if (width === undefined) return undefined
  const height = parseDimension(fields[4] ?? '', MAX_OBSERVATION_HEIGHT)
  if (height === undefined) return undefined
  return { width, height }
}

function parseObservationTiming(fields: readonly string[]):
  | { time: number; timestampMs: number; short: number }
  | undefined {
  const time = parseTime(fields[5] ?? '')
  if (time === undefined) return undefined
  const timestampMs = parseTimestampMs(fields[6] ?? '')
  if (timestampMs === undefined) return undefined
  const short = parseObservationShort(fields[7] ?? '')
  if (short === undefined) return undefined
  return { time, timestampMs, short }
}

function parseObservationHeader(line: string): ObservationHeader | undefined {
  const fields = observationFields(line)
  if (!fields) return undefined
  const ordinal = parseObservationOrdinal(fields[1] ?? '')
  if (ordinal === undefined) return undefined
  const region = parseTimestampMs(fields[2] ?? '')
  if (region === undefined) return undefined
  const dimensions = parseObservationDimensions(fields)
  if (!dimensions) return undefined
  const timing = parseObservationTiming(fields)
  if (!timing) return undefined
  return { ordinal, region, ...dimensions, ...timing }
}

function committedEventMetadata({
  candidate,
  decision,
  detector,
  frame,
  region,
}: {
  candidate: FaceRetainedCandidate<Frame>
  decision: FaceObservationDecision
  detector: FaceEventDetector
  frame: Frame
  region: number
}): FrameFaceSamplingMetadata {
  const segmentId = candidate.eventId === null
    ? candidate.segmentId
    : detector.segmentForEvent(candidate.eventId)
  return Object.freeze({
    mode: FACE_SAMPLING_EVENTS_V1,
    candidateId: candidate.id,
    ordinal: candidate.ordinal,
    timestampMs: frame.timestampMs,
    durationMs: 0,
    regionId: String(region),
    action: decision.action,
    reason: decision.reason,
    importance: candidate.importance,
    quality: candidate.quality,
    descriptor: candidate.descriptor,
    eventId: candidate.eventId,
    eventKind: candidate.eventKind,
    stateId: candidate.stateId,
    previousStateId: candidate.previousStateId,
    segmentId,
    aba: candidate.aba,
    matchedEventId: candidate.matchedEventId,
    matchedStateId: candidate.matchedStateId,
    matchedTimestampMs: candidate.matchedTimestampMs,
    matchedOrdinal: candidate.matchedOrdinal,
    interveningEventId: candidate.interveningEventId,
    interveningStateId: candidate.interveningStateId,
    replacesEventId: candidate.replacesEventId,
    promoted: true,
    fallback: false,
  })
}

function collectEventVideoFrames(
  reservoir: FaceReservoir<Frame>,
  detector: FaceEventDetector | undefined,
): Frame[] {
  if (!detector) return []
  const frames: Frame[] = []
  for (const candidate of reservoir.retained) {
    const frame = candidate.payload
    const metadata = frame.faceSampling
    if (!metadata) {
      frames.push(frame)
      continue
    }
    const segmentId = candidate.eventId === null
      ? candidate.segmentId
      : detector.segmentForEvent(candidate.eventId)
    frames.push(segmentId === metadata.segmentId
      ? frame
      : { ...frame, faceSampling: Object.freeze({ ...metadata, segmentId }) })
  }
  return frames.sort(
    (left, right) =>
      left.timestampMs - right.timestampMs ||
      (left.faceSampling?.ordinal ?? 0) - (right.faceSampling?.ordinal ?? 0),
  )
}

function createEventVideoState({
  source,
  process,
  ranges,
}: {
  source: VideoSource
  process: ReturnType<typeof observeVideo>
  ranges: ReturnType<typeof createRangeSession>
}): EventVideoState {
  const detector: DetectorRef = {}
  const reservoir = createFaceReservoir<Frame>({
    limit: MAX_ADAPTIVE_FACE_SAMPLES,
    resolveSegment: (eventId) => {
      if (!detector.current) throw new Error('Face event detector is not initialized')
      return detector.current.segmentForEvent(eventId)
    },
  })
  return {
    source,
    process,
    ranges,
    reservoir,
    detector,
    dimensions: undefined,
    headerState: { header: Buffer.allocUnsafe(MAX_HEADER_BYTES), headerLength: 0 },
    phase: 'version',
    versionSeen: false,
    hasOutput: false,
    pendingObservation: null,
    pendingFrame: null,
    expectingFrame: null,
    nextOrdinal: 0,
    lastRegion: null,
    short: null,
    hasCommittedFrame: false,
    resolveRetainedReference: (occurrenceId) => reservoir.retainedReferenceFor(occurrenceId),
  }
}

function isEventSessionComplete(state: EventVideoState): boolean {
  return (
    state.versionSeen &&
    state.phase === 'header' &&
    state.headerState.headerLength === 0 &&
    state.pendingObservation === null &&
    state.pendingFrame === null &&
    state.expectingFrame === null
  )
}

function abandonEventSession(state: EventVideoState): void {
  state.pendingObservation = null
  state.pendingFrame = null
  if (state.expectingFrame) {
    state.reservoir.abort(state.expectingFrame.token)
    state.expectingFrame = null
  }
}

function fillBytes({
  rgba,
  pending,
  chunk,
  at,
}: {
  rgba: Buffer
  pending: { offset: number }
  chunk: Buffer
  at: number
}): number {
  const length = Math.min(chunk.length - at, rgba.length - pending.offset)
  chunk.copy(rgba, pending.offset, at, at + length)
  pending.offset += length
  return at + length
}

function fillObservationBytes({
  state,
  chunk,
  at,
}: {
  state: EventVideoState
  chunk: Buffer
  at: number
}): number {
  const pending = state.pendingObservation
  if (!pending) throw videoProtocolError()
  return fillBytes({ rgba: pending.rgba, pending, chunk, at })
}

function fillFrameBytes({
  state,
  chunk,
  at,
}: {
  state: EventVideoState
  chunk: Buffer
  at: number
}): number {
  const pending = state.pendingFrame
  if (!pending) throw videoProtocolError()
  return fillBytes({ rgba: pending.frame.rgba, pending, chunk, at })
}

function validateObservationOrder(state: EventVideoState, header: ObservationHeader): void {
  if (header.ordinal !== state.nextOrdinal) throw videoProtocolError()
  if (state.lastRegion !== null && header.region < state.lastRegion) throw videoProtocolError()
  if (state.short === null) state.short = header.short
  else if (state.short !== header.short) throw videoProtocolError()
  state.lastRegion = header.region
}

function canAcceptDimensionsReport(state: EventVideoState): boolean {
  return (
    state.source.onDimensions !== undefined &&
    state.dimensions === undefined &&
    !state.hasCommittedFrame &&
    state.expectingFrame !== null
  )
}

function handleDimensionsLine(state: EventVideoState, line: string): boolean {
  if (!canAcceptDimensionsReport(state)) throw videoProtocolError()
  const dimensions = parseMediaDimensions(line.slice(2))
  if (!dimensions) throw videoProtocolError()
  state.dimensions = dimensions
  return true
}

function handleObservationLine(state: EventVideoState, line: string): boolean {
  if (state.expectingFrame) throw videoProtocolError()
  const header = parseObservationHeader(line)
  if (!header) throw videoProtocolError()
  validateObservationOrder(state, header)
  state.pendingObservation = {
    header,
    rgba: Buffer.allocUnsafe(header.width * header.height * RGBA_BYTES_PER_PIXEL),
    offset: 0,
  }
  state.phase = 'observation'
  return true
}

function handleFrameLine(state: EventVideoState, line: string): boolean {
  const expected = state.expectingFrame
  if (!expected) throw videoProtocolError()
  const header = parseFrameHeader(line, state.source.edge)
  if (!header) throw videoProtocolError()
  if (header.time !== expected.time || header.timestampMs !== expected.timestampMs) {
    throw videoProtocolError()
  }
  state.pendingFrame = {
    frame: {
      ...header,
      rgba: Buffer.allocUnsafe(header.width * header.height * RGBA_BYTES_PER_PIXEL),
    },
    offset: 0,
  }
  state.phase = 'frame'
  return true
}

async function handleEventLine(state: EventVideoState, line: string): Promise<boolean> {
  if (state.phase === 'version') {
    if (line !== EVENT_VERSION_LINE) throw videoProtocolError()
    state.phase = 'header'
    state.versionSeen = true
    return true
  }
  if (line.startsWith('V')) throw videoProtocolError()
  if (line.startsWith('D ')) return handleDimensionsLine(state, line)
  const range = /^R ([0-9]+) ([0-9]+)$/.exec(line)
  if (range) return await state.ranges.serve({ offset: Number(range[1]), size: Number(range[2]) })
  if (line.startsWith('O')) return handleObservationLine(state, line)
  if (line.startsWith('F')) return handleFrameLine(state, line)
  throw videoProtocolError()
}

function observeEventObservation(
  state: EventVideoState,
  pending: PendingObservation,
): FaceObservationDecision {
  state.detector.current ??= createFaceEventDetector({ singleSegment: state.short === 1 })
  const { header, rgba } = pending
  const descriptor = describeFaceFrame({ rgba, width: header.width, height: header.height })
  const decision = state.detector.current.observe({
    descriptor,
    timestampMs: header.timestampMs,
    ordinal: header.ordinal,
    regionId: header.region,
    resolveRetainedReference: state.resolveRetainedReference,
  })
  state.nextOrdinal = header.ordinal + 1
  return decision
}

function admitEventObservation(
  state: EventVideoState,
  decision: FaceObservationDecision,
): { promote: boolean; token: string | null } {
  if (!decision.promote || decision.proposal === null) {
    return { promote: false, token: null }
  }
  const admission = state.reservoir.admit(decision.proposal)
  if (!admission.promote || admission.token === null) {
    return { promote: false, token: null }
  }
  return { promote: true, token: admission.token }
}

async function sendEventDecision({
  state,
  promote,
  token,
}: {
  state: EventVideoState
  promote: boolean
  token: string | null
}): Promise<boolean> {
  try {
    const written = await abortable(state.source.signal, () =>
      writeRange(
        state.process.child.stdin,
        Buffer.from([promote ? DECISION_PROMOTE : DECISION_SKIP]),
      ),
    )
    if (!written) throw videoProtocolError()
  } catch (error) {
    if (token !== null) state.reservoir.abort(token)
    state.expectingFrame = null
    throw error
  }
  return true
}

async function finishObservation(state: EventVideoState): Promise<boolean> {
  const pending = state.pendingObservation
  if (!pending) throw videoProtocolError()
  state.pendingObservation = null
  const decision = observeEventObservation(state, pending)
  const { promote, token } = admitEventObservation(state, decision)
  if (promote && token !== null) {
    state.expectingFrame = {
      token,
      decision,
      region: pending.header.region,
      time: pending.header.time,
      timestampMs: pending.header.timestampMs,
    }
  }
  state.phase = 'header'
  return await sendEventDecision({ state, promote, token })
}

function finishFrame(state: EventVideoState): void {
  const pending = state.pendingFrame
  const expected = state.expectingFrame
  if (!pending || !expected) throw videoProtocolError()
  const { frame } = pending
  if (frame.time !== expected.time || frame.timestampMs !== expected.timestampMs) {
    throw videoProtocolError()
  }
  const detector = state.detector.current
  if (!detector) throw videoProtocolError()
  const candidate = state.reservoir.commit(expected.token, frame)
  frame.faceSampling = committedEventMetadata({
    candidate,
    decision: expected.decision,
    detector,
    frame,
    region: expected.region,
  })
  state.pendingFrame = null
  state.expectingFrame = null
  state.hasCommittedFrame = true
  state.phase = 'header'
}

async function consumeObservationStep({
  state,
  chunk,
  at,
}: {
  state: EventVideoState
  chunk: Buffer
  at: number
}): Promise<{ next: number; proceed: boolean }> {
  const next = fillObservationBytes({ state, chunk, at })
  const pending = state.pendingObservation
  if (!pending || pending.offset < pending.rgba.length) return { next, proceed: true }
  return { next, proceed: await finishObservation(state) }
}

function consumeFrameStep({
  state,
  chunk,
  at,
}: {
  state: EventVideoState
  chunk: Buffer
  at: number
}): { next: number; proceed: boolean } {
  const next = fillFrameBytes({ state, chunk, at })
  const pending = state.pendingFrame
  if (pending && pending.offset === pending.frame.rgba.length) finishFrame(state)
  return { next, proceed: true }
}

async function consumeEventStep({
  state,
  chunk,
  at,
}: {
  state: EventVideoState
  chunk: Buffer
  at: number
}): Promise<{ next: number; proceed: boolean }> {
  if (state.phase === 'observation') return await consumeObservationStep({ state, chunk, at })
  if (state.phase === 'frame') return consumeFrameStep({ state, chunk, at })
  if (state.pendingObservation !== null || state.pendingFrame !== null) throw videoProtocolError()
  const header = appendHeaderLine({ state: state.headerState, chunk, at })
  if (!header) throw videoProtocolError()
  if (header.line === undefined) return { next: header.next, proceed: true }
  return { next: header.next, proceed: await handleEventLine(state, header.line) }
}

async function consumeEventChunk(state: EventVideoState, chunk: Buffer): Promise<boolean> {
  if (chunk.length > 0) state.hasOutput = true
  let at = 0
  while (at < chunk.length) {
    if (state.source.signal.aborted) return false
    const step = await consumeEventStep({ state, chunk, at })
    if (!step.proceed) return false
    at = step.next
  }
  return true
}

async function consumeEventVideo(stdout: Readable, state: EventVideoState) {
  for await (const data of stdout) {
    if (!(await consumeEventChunk(state, data as Buffer))) break
  }
}

type EventConsumeResult = {
  protocolFailure?: Error
  unexpectedFailure?: { error: unknown }
}

function eventSessionEndResult(state: EventVideoState): EventConsumeResult {
  if (state.ranges.protocolFailure()) {
    return { protocolFailure: new Error('Invalid video helper output') }
  }
  if (isEventSessionComplete(state)) return {}
  if (state.ranges.budgetExceeded()) {
    abandonEventSession(state)
    return {}
  }
  if (state.process.spawnFailed() && !state.hasOutput) return {}
  return { protocolFailure: new Error('Incomplete or invalid video helper output') }
}

function classifyEventConsumeError(error: unknown, state: EventVideoState): EventConsumeResult {
  if (isVideoProtocolError(error)) return { protocolFailure: new Error(error.message) }
  if (state.source.signal.aborted) return {}
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  if (state.process.spawnFailed() && !state.hasOutput && code === 'ERR_STREAM_PREMATURE_CLOSE') {
    return {}
  }
  return { unexpectedFailure: { error } }
}

async function consumeEventOutput(state: EventVideoState): Promise<EventConsumeResult> {
  try {
    await consumeEventVideo(state.process.child.stdout, state)
    return eventSessionEndResult(state)
  } catch (error) {
    return classifyEventConsumeError(error, state)
  }
}

function validateEventRun(state: EventVideoState, result: EventConsumeResult): void {
  const failure = state.ranges.failure()
  if (failure) throw failure.error
  if (result.unexpectedFailure) throw result.unexpectedFailure.error
  state.source.signal.throwIfAborted()
  if (result.protocolFailure) throw result.protocolFailure
}

function validateEventExit({
  process,
  frames,
  budgetExceeded,
}: {
  process: ReturnType<typeof observeVideo>
  frames: readonly Frame[]
  budgetExceeded: boolean
}): void {
  if (budgetExceeded || process.spawnFailed() || process.child.exitCode === 0) return
  const tail = process.stderrTail().replace(/\s+/g, ' ').trim().slice(-HELPER_ERROR_TAIL_LENGTH)
  if (frames.length === 0) throw new Error(tail ? `Video helper failed: ${tail}` : 'Video helper failed')
  console.warn(`[media-frames] video helper exited ${process.child.exitCode} with ${frames.length} frames; accepting partial samples${tail ? ` (${tail})` : ''}`)
}

async function runEventVideo(
  source: ResolvedVideoSource,
  process: ReturnType<typeof observeVideo>,
): Promise<Frame[]> {
  const { signal } = source
  signal.addEventListener('abort', process.stop, { once: true })
  if (signal.aborted) process.stop()
  const ranges = createRangeSession(source, process)
  const state = createEventVideoState({ source, process, ranges })
  let result: EventConsumeResult = {}
  try {
    result = await consumeEventOutput(state)
  } finally {
    await reapVideo(
      process,
      process.child.stdout.readableEnded &&
        result.protocolFailure === undefined &&
        !ranges.budgetExceeded() &&
        isEventSessionComplete(state),
    )
    signal.removeEventListener('abort', process.stop)
  }
  validateEventRun(state, result)
  const frames = collectEventVideoFrames(state.reservoir, state.detector.current)
  validateEventExit({ process, frames, budgetExceeded: ranges.budgetExceeded() })
  if (state.dimensions && frames.length > 0) source.onDimensions?.(state.dimensions)
  return frames
}

function legacyProtocolFailure(
  error: unknown,
  adaptiveFaceMode: boolean,
): Error | undefined {
  if (!adaptiveFaceMode && !isVideoProtocolError(error)) return undefined
  return new Error('Invalid video helper output', { cause: error })
}

async function runLegacyVideo(
  source: ResolvedVideoSource,
  process: ReturnType<typeof observeVideo>,
) {
  const { signal } = source
  const { child, stop } = process
  signal.addEventListener('abort', stop, { once: true })
  if (signal.aborted) stop()
  const adaptiveFaceMode = source.mode === 'face-v2'
  const output = new FrameOutput(
    source.edge,
    adaptiveFaceMode ? MAX_ADAPTIVE_FACE_SAMPLES : maxSamples,
  )
  const ranges = createRangeSession(source, process)
  const session = { signal, output, ranges, strictProtocol: adaptiveFaceMode }
  let protocolFailure: Error | undefined
  try {
    await consumeVideo(child.stdout, session)
  } catch (error) {
    protocolFailure = legacyProtocolFailure(error, adaptiveFaceMode)
  } finally {
    await reapVideo(process, adaptiveFaceMode && child.stdout.readableEnded && !protocolFailure)
    signal.removeEventListener('abort', stop)
  }
  validateSession(session, { process, protocolFailure })
  if (output.dimensions && output.frames.length > 0) source.onDimensions?.(output.dimensions)
  return output.frames
}

async function runVideo(source: ResolvedVideoSource, process: ReturnType<typeof observeVideo>) {
  if (source.mode === 'face-events-v1') return await runEventVideo(source, process)
  return await runLegacyVideo(source, process)
}

export async function videoFrames({
  total,
  read,
  signal,
  edge = previewEdge,
  adaptiveFace,
  faceSampling,
  onDimensions,
}: VideoFrameOptions): Promise<Frame[]> {
  signal.throwIfAborted()
  if (!Number.isSafeInteger(total) || total <= 0) throw new RangeError('Invalid video length')
  const mode = resolveVideoMode(adaptiveFace, faceSampling)
  const source: ResolvedVideoSource = { total, read, signal, edge, adaptiveFace, faceSampling, onDimensions, mode }
  let child: ReturnType<typeof spawnVideo>
  try {
    child = spawnVideo(source)
  } catch {
    signal.throwIfAborted()
    return []
  }
  return await runVideo(source, observeVideo(child))
}
