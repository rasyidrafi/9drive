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
const FRAME_HEADER_FIELDS = 5
const LINE_FEED = 10
const ASCII_SPACE = 32
const ASCII_TILDE = 126
const RGBA_BYTES_PER_PIXEL = 4
const DETAILED_EDGE = 1536
type VideoEdge = typeof previewEdge | typeof DETAILED_EDGE
type RangeRequest = { offset: number; size: number }
type VideoSource = { total: number; read: ReadRange; signal: AbortSignal; edge: VideoEdge; faceSampling?: boolean; onDimensions?: (dimensions: MediaDimensions) => void }
export type VideoFrameOptions = Omit<VideoSource, 'edge'> & { edge?: VideoEdge }

function spawnVideo({ total, edge, faceSampling, onDimensions }: VideoSource) {
  // WHY: The helper gets no source URL/path, credentials, proxy or loader environment.
  const args = [String(total), String(edge)]
  if (faceSampling) args.push('face')
  return spawn('9drive-video', args, {
    stdio: ['pipe', 'pipe', 'ignore'],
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

function observeVideo(child: ReturnType<typeof spawnVideo>) {
  let closed = false
  const reaped = new Promise<void>((resolve) =>
    child.once('close', () => {
      closed = true
      resolve()
    }),
  )
  const hasExited = () => closed || child.exitCode !== null || child.signalCode !== null
  for (const emitter of [child, child.stdin, child.stdout]) emitter.on('error', () => undefined)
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
  return { child, hasExited, reaped, stop }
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
  if (width === undefined || height === undefined || time === undefined || timestampMs === undefined) return undefined
  return { rgba: Buffer.allocUnsafe(width * height * RGBA_BYTES_PER_PIXEL), width, height, time, timestampMs }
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
  const { read, total, signal } = source
  const { child, hasExited } = process

  function allowRead(request: RangeRequest) {
    if (!isValidRange(request, total) || ++reads > MAX_IPC_READS) return false
    ipcBytes += request.size
    // WHY: A decoder that already exited must not trigger a new provider read.
    return ipcBytes <= MAX_IPC_BYTES && !hasExited() && !child.stdin.destroyed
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
      if (!(error instanceof BudgetExceeded)) failure = { error }
      return false
    }
    return await abortable(signal, () => writeRange(child.stdin, bytes))
  }
  return { serve, failure: () => failure }
}

class FrameOutput {
  private readonly header = Buffer.allocUnsafe(MAX_HEADER_BYTES)
  private headerLength = 0
  private pending?: { frame: Frame; offset: number }
  readonly frames: Frame[] = []
  dimensions?: MediaDimensions

  constructor(private readonly edge: VideoEdge) {}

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

async function consumeVideo(
  { signal, stdout }: { signal: AbortSignal; stdout: Readable },
  { output, ranges }: { output: FrameOutput; ranges: ReturnType<typeof createRangeSession> },
) {
  for await (const data of stdout) {
    const chunk = data as Buffer
    let at = 0
    while (at < chunk.length) {
      if (signal.aborted) return
      const step = output.consume(chunk, at)
      if (!step || output.frames.length === maxSamples) return
      if (step.range && !(await ranges.serve(step.range))) return
      at = step.next
    }
  }
}

async function runVideo(source: VideoSource, process: ReturnType<typeof observeVideo>) {
  const { signal } = source
  const { child, reaped, stop } = process
  signal.addEventListener('abort', stop, { once: true })
  if (signal.aborted) stop()
  const output = new FrameOutput(source.edge)
  const ranges = createRangeSession(source, process)
  try {
    await consumeVideo({ signal, stdout: child.stdout }, { output, ranges })
  } catch {
    // WHY: Decoder or pipe failure leaves complete frames usable; cancellation is checked after reaping.
  } finally {
    stop()
    // WHY: Keep the worker slot until the subprocess has closed, even after killing it.
    await reaped
    signal.removeEventListener('abort', stop)
  }
  const failure = ranges.failure()
  if (failure) throw failure.error
  signal.throwIfAborted()
  if (output.dimensions && output.frames.length > 0) source.onDimensions?.(output.dimensions)
  return output.frames
}

export async function videoFrames({
  total,
  read,
  signal,
  edge = previewEdge,
  faceSampling,
  onDimensions,
}: VideoFrameOptions): Promise<Frame[]> {
  signal.throwIfAborted()
  if (!Number.isSafeInteger(total) || total <= 0) throw new RangeError('Invalid video length')
  const source = { total, read, signal, edge, faceSampling, onDimensions }
  let child: ReturnType<typeof spawnVideo>
  try {
    child = spawnVideo(source)
  } catch {
    signal.throwIfAborted()
    return []
  }
  return await runVideo(source, observeVideo(child))
}
