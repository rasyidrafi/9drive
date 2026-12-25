import { createHash } from 'node:crypto'
import { Transform, Writable, type Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { Asset } from './validate.js'

// Never include provider or subprocess errors in the public exception.
export function unsafe(): never { throw new Error('Unsafe or unsupported compression output') }
export function check(signal: AbortSignal): void { if (signal.aborted) unsafe() }

// open() is supplied by a provider and cannot itself be cancelled. If it
// resolves after cancellation, close the late stream rather than leaking it.
export async function open(asset: Asset, start: bigint, end: bigint, signal: AbortSignal): Promise<Readable> {
  check(signal)
  const pending = Promise.resolve().then(() => asset.open(start, end))
  return new Promise((resolve, reject) => {
    let done = false
    const aborted = () => { done = true; reject(new Error('Validation cancelled')) }
    signal.addEventListener('abort', aborted, { once: true })
    if (signal.aborted) aborted()
    pending.then(stream => {
      signal.removeEventListener('abort', aborted)
      if (done) { if (typeof stream?.destroy === 'function') stream.destroy(); return }
      done = true
      if (!stream || typeof stream.pipe !== 'function' || typeof stream.destroy !== 'function') return reject(new Error('Invalid asset stream'))
      resolve(stream)
    }, () => { signal.removeEventListener('abort', aborted); if (!done) { done = true; reject(new Error('Asset unavailable')) } })
  })
}

// Stream a full range, counting actual bytes and hashing during each pass.
// No provider-supplied size, checksum, or Content-Length is trusted.
export async function transfer(asset: Asset, dest: Writable, signal: AbortSignal): Promise<string> {
  const stream = await open(asset, 0n, asset.size - 1n, signal)
  const hash = createHash('sha256')
  let count = 0n
  const meter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      if (!Buffer.isBuffer(chunk)) return callback(new Error('Invalid data'))
      count += BigInt(chunk.length)
      if (count > asset.size) return callback(new Error('Unexpected length'))
      hash.update(chunk)
      callback(null, chunk)
    },
  })
  try { await pipeline(stream, meter, dest, { signal }) } catch { unsafe() }
  check(signal)
  if (count !== asset.size) unsafe()
  return hash.digest('hex')
}

export async function collect(asset: Asset, signal: AbortSignal): Promise<{ bytes: Buffer; hash: string }> {
  const chunks: Buffer[] = []
  let count = 0
  const sink = new Writable({ write(chunk: Buffer, _encoding, callback) {
    count += chunk.length
    chunks.push(chunk)
    callback()
  } })
  const hash = await transfer(asset, sink, signal)
  return { bytes: Buffer.concat(chunks, count), hash }
}

// Small bounded random-access reads for container headers only.
export async function range(asset: Asset, start: bigint, end: bigint, signal: AbortSignal): Promise<Buffer> {
  const expected = end - start + 1n
  if (start < 0n || end >= asset.size || expected <= 0n || expected > 8n * 1024n * 1024n) unsafe()
  const stream = await open(asset, start, end, signal)
  const chunks: Buffer[] = []
  let count = 0n
  const sink = new Writable({ write(chunk: Buffer, _encoding, callback) {
    count += BigInt(chunk.length)
    if (count > expected) return callback(new Error('Invalid range'))
    chunks.push(chunk); callback()
  } })
  try { await pipeline(stream, sink, { signal }) } catch { unsafe() }
  if (count !== expected) unsafe()
  return Buffer.concat(chunks, Number(count))
}
