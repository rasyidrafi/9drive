import { abortable } from './abortable.js'
import { previewEdge, maxSamples } from './timeline.js'
import { spawn } from 'node:child_process'
import { BudgetExceeded } from './budget.js'
import type { Frame, ReadRange } from './types.js'

const MAX_HEADER_BYTES = 128
const MAX_READ_BYTES = 512 * 1024
// The provider budget also limits uncached reads. Bound IPC work separately:
// repeatedly requesting the same cached bytes must not run indefinitely.
const MAX_IPC_READS = 4096
const MAX_IPC_BYTES = 64 * 1024 * 1024

/**
 * Run the local range-backed decoder. No source URL or path is passed to the
 * helper. Its only inputs are the size, output edge and bytes returned by `read`.
 * Every seek shares one budgeted reader for this attempt.
 *
 * Completed frames survive malformed output, decoder failure, and budget
 * exhaustion. Provider/read failures are different: propagate them even if
 * a frame has already arrived, so a lost lease or changed source cannot be
 * bypassed by publishing a partial result.
 */
export async function videoFrames(total: number, read: ReadRange, signal: AbortSignal, edge: 384 | 1536 = previewEdge): Promise<Frame[]> {
  signal.throwIfAborted()
  if (!Number.isSafeInteger(total) || total <= 0) throw new RangeError('Invalid video length')

  let child
  try {
    child = spawn('9drive-video', [String(total), String(edge)], {
      stdio: ['pipe', 'pipe', 'ignore'], shell: false,
      // Do not give the decoder worker credentials, proxy configuration, or
      // dynamic-loader environment variables. PATH is needed to find it.
      env: { PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin' },
    })
  } catch {
    // A failed spawn cannot yield a valid frame.
    signal.throwIfAborted()
    return []
  }

  let closed = false
  const childClosed = new Promise<void>(resolve => child.once('close', () => { closed = true; resolve() }))
  // Spawn failure and broken pipes are decoder failures, not provider errors.
  child.on('error', () => {})
  child.stdin.on('error', () => {})
  child.stdout.on('error', () => {})
  const stop = () => {
    try { child.stdin.destroy() } catch { /* already closed */ }
    try { child.stdout.destroy() } catch { /* already closed */ }
    if (!closed && child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGKILL') } catch { /* already exited */ }
    }
  }
  const onAbort = () => stop()
  signal.addEventListener('abort', onAbort, { once: true })
  if (signal.aborted) stop()

  const frames: Frame[] = []
  const header = Buffer.allocUnsafe(MAX_HEADER_BYTES)
  let headerLength = 0
  let frame: Frame | undefined
  let frameOffset = 0
  let reads = 0
  let ipcBytes = 0
  let readFailed = false
  let readFailure: unknown

  try {
    output: for await (const data of child.stdout) {
      const chunk = data as Buffer
      let at = 0
      while (at < chunk.length) {
        if (signal.aborted) break output
        if (frame) {
          const length = Math.min(chunk.length - at, frame.rgba.length - frameOffset)
          chunk.copy(frame.rgba, frameOffset, at, at + length)
          at += length
          frameOffset += length
          if (frameOffset === frame.rgba.length) {
            frames.push(frame)
            frame = undefined
            frameOffset = 0
            if (frames.length === maxSamples) break output
          }
          continue
        }

        const newline = chunk.indexOf(10, at)
        const end = newline < 0 ? chunk.length : newline
        const length = end - at
        if (headerLength + length > MAX_HEADER_BYTES) break output
        chunk.copy(header, headerLength, at, end)
        headerLength += length
        at = end
        if (newline < 0) continue
        at++ // newline

        // Only ASCII protocol lines are valid; Buffer's ASCII decoder masks
        // the high bit, so validate bytes before converting to a string.
        const lineBytes = header.subarray(0, headerLength)
        headerLength = 0
        if (lineBytes.some(byte => byte < 32 || byte > 126)) break output
        const line = lineBytes.toString('ascii')
        const request = /^R ([0-9]+) ([0-9]+)$/.exec(line)
        if (request) {
          const offset = Number(request[1])
          const size = Number(request[2])
          if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(size) || size < 1 ||
              size > MAX_READ_BYTES || size > total || offset > total - size ||
              ++reads > MAX_IPC_READS || (ipcBytes += size) > MAX_IPC_BYTES) break output
          // A decoder that has already gone away must not trigger a new read.
          if (closed || child.stdin.destroyed || child.exitCode !== null || child.signalCode !== null) break output

          let bytes: Buffer
          try {
            bytes = await abortable(signal, () => read(offset, offset + size - 1, total, signal))
            if (!Buffer.isBuffer(bytes) || bytes.length !== size) throw new Error('Incomplete range')
          } catch (error) {
            if (!(error instanceof BudgetExceeded)) { readFailed = true; readFailure = error }
            break output
          }
          try {
            const written = await abortable(signal, () => new Promise<boolean>(resolve => {
              if (child.stdin.destroyed) return resolve(false)
              try { child.stdin.write(bytes, error => resolve(!error)) } catch { resolve(false) }
            }))
            if (!written) break output
          } catch {
            // Only cancellation can reject this wait. Recheck the signal after
            // the process has been reaped below.
            break output
          }
          continue
        }

        const match = /^F ([0-9]+) ([0-9]+) ([+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?)$/.exec(line)
        if (!match) break output
        const width = Number(match[1])
        const height = Number(match[2])
        const time = Number(match[3])
        if (!Number.isInteger(width) || width < 1 || width > edge ||
            !Number.isInteger(height) || height < 1 || height > edge ||
            !Number.isFinite(time) || time < 0 || time > 1) break output
        frame = { rgba: Buffer.allocUnsafe(width * height * 4), width, height, time }
      }
    }
  } catch {
    // A failed or prematurely closed stdout is a decoder failure. Any
    // completed frames remain valid; incomplete frames are never returned.
  } finally {
    stop()
    // Do not release the worker slot until the subprocess has actually exited.
    await childClosed
    signal.removeEventListener('abort', onAbort)
  }

  if (readFailed) throw readFailure
  signal.throwIfAborted()
  return frames
}
