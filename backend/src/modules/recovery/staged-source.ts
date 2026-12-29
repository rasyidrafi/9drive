import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { chmod, open, unlink } from 'node:fs/promises'
import { pipeline } from 'node:stream/promises'
import type { Asset } from '../compression/validate.js'

const inputCeiling = 10_737_418_240n
const empty = 0n
const inclusive = 1n
const fileMode = 0o600
const immutableMode = 0o400
const digestPattern = /^[a-f0-9]{64}$/

export class RecoverySourceError extends Error {
  constructor(readonly code: 'SOURCE_CHANGED' | 'INCOMPLETE_TRANSFER') { super(code) }
}

function stagedAsset(path: string, source: Asset): Asset {
  return { size: source.size, mimeType: source.mimeType, open: (start, end) => {
    if (start < empty || end < start || end >= source.size) return Promise.reject(new RangeError('Invalid staged source range'))
    return Promise.resolve(createReadStream(path, { start: Number(start), end: Number(end) }))
  } }
}

// WHY: A damaged upload is still a complete provider transfer. Never classify a
// WHY: truncated transfer as damaged media, or repair bytes from another version.
export async function stageVerifiedRecoverySource(source: Asset, options: {
  destination: string; digest: string; signal: AbortSignal
  onReceived?: (bytes: bigint) => Promise<void> | undefined
}): Promise<Asset> {
  const { destination, digest, signal } = options
  signal.throwIfAborted()
  if (!digestPattern.test(digest) || source.size <= empty || source.size > inputCeiling) throw new RecoverySourceError('SOURCE_CHANGED')
  const handle = await open(destination, 'wx', fileMode)
  const hash = createHash('sha256')
  let bytes = empty
  try {
    const stream = await source.open(empty, source.size - inclusive)
    const output = handle.createWriteStream()
    await pipeline(stream, async function* (chunks: AsyncIterable<Buffer>) {
      for await (const chunk of chunks) {
        bytes += BigInt(chunk.length)
        if (bytes > source.size) throw new RecoverySourceError('INCOMPLETE_TRANSFER')
        hash.update(chunk)
        yield chunk
        const progress = options.onReceived?.(bytes)
        if (progress !== undefined) await progress
      }
    }, output, { signal })
    if (bytes !== source.size) throw new RecoverySourceError('INCOMPLETE_TRANSFER')
    if (digest !== hash.digest('hex')) throw new RecoverySourceError('SOURCE_CHANGED')
    await chmod(destination, immutableMode)
    return stagedAsset(destination, source)
  } catch (error) {
    await handle.close().catch(() => undefined)
    await unlink(destination).catch(() => undefined)
    throw error
  }
}
