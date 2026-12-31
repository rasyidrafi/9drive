import { capacityFailure } from '../workers/capacity.js'
import { maxMovieHeaderBytes } from './video-policy.js'
import { createHash, type Hash } from 'node:crypto'
import type { Readable, Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { Asset } from './validate.js'

const EMPTY_BYTES = 0n
const INCLUSIVE_RANGE_ADJUSTMENT = 1n
const MAX_HEADER_RANGE_BYTES = BigInt(maxMovieHeaderBytes)

// WHY: Provider and subprocess diagnostics must not escape the validation boundary.
export function unsafe(): never { throw new Error('Unsafe or unsupported compression output') }
export function check(signal: AbortSignal): void { if (signal.aborted) unsafe() }

type ReadRange = { start: bigint; end: bigint; signal: AbortSignal }

function isDestroyable(value: unknown): value is Pick<Readable, 'destroy'> {
  return typeof value === 'object' && value !== null && typeof (value as Partial<Readable>).destroy === 'function'
}

export function open(asset: Asset, { start, end, signal }: ReadRange): Promise<Readable> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(new Error('Validation cancelled'))
    signal.addEventListener('abort', abort, { once: true })
    // WHY: Providers may return a stream after cancellation; close it instead of leaking it.
    void (async () => {
      try {
        check(signal)
        const stream: unknown = await asset.open(start, end)
        if (!isDestroyable(stream)) return reject(new Error('Invalid asset stream'))
        if (signal.aborted) { stream.destroy(); return }
        if (typeof (stream as Partial<Readable>).pipe !== 'function') {
          stream.destroy()
          return reject(new Error('Invalid asset stream'))
        }
        resolve(stream as Readable)
      } catch (error) {
        reject(capacityFailure(error) ?? new Error('Asset unavailable'))
      } finally {
        signal.removeEventListener('abort', abort)
      }
    })()
  })
}

async function* exactBytes(source: AsyncIterable<unknown>, expected: bigint): AsyncGenerator<Buffer> {
  let count = EMPTY_BYTES
  for await (const chunk of source) {
    if (!Buffer.isBuffer(chunk)) unsafe()
    count += BigInt(chunk.length)
    if (count > expected) unsafe()
    yield chunk
  }
  if (count !== expected) unsafe()
}

type Transfer = { dest: Writable; signal: AbortSignal }

export function isInputPipeClosure(error: unknown) {
  if (typeof error !== 'object' || error === null || !('code' in error)) return false
  return error.code === 'EPIPE' || error.code === 'ERR_STREAM_PREMATURE_CLOSE'
}

// WHY: Count and hash actual bytes, not provider size or checksum headers.
async function hashTransfer(asset: Asset, { dest, signal, capped }: Transfer & { capped: boolean }): Promise<string | null> {
  const stream = await open(asset, { start: EMPTY_BYTES, end: asset.size - INCLUSIVE_RANGE_ADJUSTMENT, signal })
  const hash = createHash('sha256')
  try {
    await pipeline(stream, async function* (source) {
      for await (const chunk of exactBytes(source, asset.size)) {
        hash.update(chunk)
        yield chunk
      }
    }, dest, { signal })
  } catch (error) {
    check(signal)
    if (capped && isInputPipeClosure(error)) return null
    throw capacityFailure(error) ?? unsafe()
  }
  check(signal)
  return hash.digest('hex')
}

export async function transfer(asset: Asset, options: Transfer) {
  return await hashTransfer(asset, { ...options, capped: false }) ?? unsafe()
}

export function transferToCappedEncoder(asset: Asset, options: Transfer) {
  return hashTransfer(asset, { ...options, capped: true })
}

async function collectRange(asset: Asset, options: ReadRange & { hash?: Hash }): Promise<Buffer> {
  const { start, end, signal, hash } = options
  const expected = end - start + INCLUSIVE_RANGE_ADJUSTMENT
  const stream = await open(asset, options)
  const chunks: Buffer[] = []
  try {
    await pipeline(stream, async source => {
      for await (const chunk of exactBytes(source, expected)) {
        hash?.update(chunk)
        chunks.push(chunk)
      }
    }, { signal })
  } catch (error) { throw capacityFailure(error) ?? unsafe() }
  check(signal)
  return Buffer.concat(chunks, Number(expected))
}

export async function collect(asset: Asset, signal: AbortSignal): Promise<{ bytes: Buffer; hash: string }> {
  const hash = createHash('sha256')
  const bytes = await collectRange(asset, { start: EMPTY_BYTES, end: asset.size - INCLUSIVE_RANGE_ADJUSTMENT, signal, hash })
  return { bytes, hash: hash.digest('hex') }
}

// DESIGN: Bounded random-access reads are for container headers only.
export async function range(asset: Asset, { start, end, signal }: ReadRange): Promise<Buffer> {
  const expected = end - start + INCLUSIVE_RANGE_ADJUSTMENT
  if (start < EMPTY_BYTES || end >= asset.size || expected <= EMPTY_BYTES || expected > MAX_HEADER_RANGE_BYTES) unsafe()
  return await collectRange(asset, { start, end, signal })
}
