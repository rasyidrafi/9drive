import { spawn } from 'node:child_process'
import type { Readable, Writable } from 'node:stream'
import { mediaConfig } from '../../config/media.js'
import { abortable } from './abortable.js'
import { BudgetExceeded } from './budget.js'
import { type MediaDimensions, parseMediaDimensions } from './dimensions.js'
import { maxSamples, previewEdge } from './timeline.js'
import type { Frame, ReadRange } from './types.js'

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
const MAX_ADAPTIVE_FACE_SAMPLES = 16
const HELPER_EXIT_GRACE_MS = 500
type VideoEdge = typeof previewEdge | typeof DETAILED_EDGE
type RangeRequest = { offset: number; size: number }
type VideoSource = {
  total: number
  read: ReadRange
  signal: AbortSignal
  edge: VideoEdge
  adaptiveFace?: boolean
  onDimensions?: (dimensions: MediaDimensions) => void
}
export type VideoFrameOptions = Omit<VideoSource, 'edge'> & { edge?: VideoEdge }

function spawnVideo(source: VideoSource) {
  const { total, edge, onDimensions } = source
  // WHY: The helper gets no source URL/path, credentials, proxy or loader environment.
  const args = [String(total), String(edge)]
  if (source.adaptiveFace) args.push('face-v2')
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

function parseDimension(text: string, edge: VideoEdge) {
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

function parseFrame(line: string, edge: VideoEdge): Frame | undefined {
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
  return {
    rgba: Buffer.allocUnsafe(width * height * RGBA_BYTES_PER_PIXEL),
    width,
    height,
    time,
    timestampMs,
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

class FrameOutput {
  private readonly header = Buffer.allocUnsafe(MAX_HEADER_BYTES)
  private headerLength = 0
  private pending?: { frame: Frame; offset: number }
  readonly frames: Frame[] = []
  dimensions?: MediaDimensions

  constructor(
    private readonly edge: VideoEdge,
    readonly maxFrames: number,
  ) {}

  get complete() {
    return this.pending === undefined && this.headerLength === 0
  }

  consume(chunk: Buffer, at: number): { next: number; range?: RangeRequest } | null {
    if (this.pending) return { next: this.appendFrame(chunk, at) }
    const header = this.appendHeader(chunk, at)
    if (!header || header.line === undefined) return header
    if (header.line.startsWith('D ')) {
      this.dimensions ??= parseMediaDimensions(header.line.slice(2))
      return header
    }
    const request = /^R ([0-9]+) ([0-9]+)$/.exec(header.line)
    if (request)
      return { next: header.next, range: { offset: Number(request[1]), size: Number(request[2]) } }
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

  private appendHeader(chunk: Buffer, at: number) {
    const newline = chunk.indexOf(LINE_FEED, at)
    const end = newline < 0 ? chunk.length : newline
    const length = end - at
    if (this.headerLength + length > MAX_HEADER_BYTES) return null
    chunk.copy(this.header, this.headerLength, at, end)
    this.headerLength += length
    if (newline < 0) return { next: end }
    const bytes = this.header.subarray(0, this.headerLength)
    this.headerLength = 0
    // WHY: Buffer's ASCII decoder masks the high bit, so validate before conversion.
    if (bytes.some((byte) => byte < ASCII_SPACE || byte > ASCII_TILDE)) return null
    return { next: newline + 1, line: bytes.toString('ascii') }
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

async function runVideo(source: VideoSource, process: ReturnType<typeof observeVideo>) {
  const { signal } = source
  const { child, stop } = process
  signal.addEventListener('abort', stop, { once: true })
  if (signal.aborted) stop()
  const adaptiveFaceMode = source.adaptiveFace === true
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
    if (adaptiveFaceMode) protocolFailure = new Error('Invalid video helper output', { cause: error })
  } finally {
    await reapVideo(process, adaptiveFaceMode && child.stdout.readableEnded && !protocolFailure)
    signal.removeEventListener('abort', stop)
  }
  validateSession(session, { process, protocolFailure })
  if (output.dimensions && output.frames.length > 0) source.onDimensions?.(output.dimensions)
  return output.frames
}

export async function videoFrames({
  total,
  read,
  signal,
  edge = previewEdge,
  adaptiveFace,
  onDimensions,
}: VideoFrameOptions): Promise<Frame[]> {
  signal.throwIfAborted()
  if (!Number.isSafeInteger(total) || total <= 0) throw new RangeError('Invalid video length')
  const source = { total, read, signal, edge, adaptiveFace, onDimensions }
  let child: ReturnType<typeof spawnVideo>
  try {
    child = spawnVideo(source)
  } catch {
    signal.throwIfAborted()
    return []
  }
  return await runVideo(source, observeVideo(child))
}
