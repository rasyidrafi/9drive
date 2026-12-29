import { Readable } from 'node:stream'
import { collect, check } from '../compression/validate-io.js'
import { parseWebp } from '../compression/validate-image-webp.js'
import type { Asset } from '../compression/validate.js'

const MAX_SNAPSHOT_BYTES = 16777216n
const MIN_WEBP_BYTES = 20n
const RIFF_SIZE_OFFSET = 4
const WEBP_TAG_OFFSET = 8
const WEBP_TAG_END = 12
const ZERO_OFFSET = 0n
const ONE_BYTE = 1n

/**
 * WHY: A repaired container is not evidence of decodable pixels. This supports
 * a WebP with an incorrect RIFF size and an otherwise
 * structurally valid, complete chunk layout under the compression validator.
 * The entire immutable source is snapshotted; only bytes 4..7 are changed.
 * This does not prove the coded pixels/frames decode: the caller must perform
 * strict decoding and render comparison before delivering the result.
 * JPEG, PNG, GIF, missing chunks/markers and larger files are not repaired.
 */
export async function planImageRepair(
  source: Asset,
  { format, signal }: { format: string; signal: AbortSignal },
): Promise<{ asset: Asset; adapter: string } | null> {
  check(signal)
  if (format !== 'webp' || source.size < MIN_WEBP_BYTES || source.size > MAX_SNAPSHOT_BYTES) return null
  const { bytes } = await collect(source, signal)
  if (bytes.toString('ascii', 0, RIFF_SIZE_OFFSET) !== 'RIFF' || bytes.toString('ascii', WEBP_TAG_OFFSET, WEBP_TAG_END) !== 'WEBP' ||
      bytes.readUInt32LE(RIFF_SIZE_OFFSET) === bytes.length - WEBP_TAG_OFFSET) return null
  bytes.writeUInt32LE(bytes.length - WEBP_TAG_OFFSET, RIFF_SIZE_OFFSET)
  try { parseWebp(bytes) } catch { return null }
  check(signal)
  const asset: Asset = {
    size: BigInt(bytes.length),
    mimeType: source.mimeType,
    open(start, end) {
      return Promise.resolve().then(() => {
        check(signal)
        if (start < ZERO_OFFSET || end < start || end >= BigInt(bytes.length)) throw new RangeError('Invalid asset range')
        // WHY: Stream consumers must not be able to modify the private snapshot.
        return Readable.from([Buffer.from(bytes.subarray(Number(start), Number(end + ONE_BYTE)))], { signal })
      })
    },
  }
  return { asset, adapter: 'webp-riff-size' }
}
