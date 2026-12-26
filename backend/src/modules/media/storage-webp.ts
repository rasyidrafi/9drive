import sharp from 'sharp'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { maxEdge as MAX_EDGE, maxResultBytes as MAX_BYTES } from './profile.js'

const FOURCC_BYTES = 4
const RIFF_SIZE_OFFSET = FOURCC_BYTES
const CHUNK_HEADER_BYTES = 8
const WEBP_FORMAT_OFFSET = CHUNK_HEADER_BYTES
const FIRST_CHUNK_OFFSET = WEBP_FORMAT_OFFSET + FOURCC_BYTES
const EXTENDED_HEADER_BYTES = 10
const ANIMATION_FLAG = 0x02
export const MIN_WEBP_BYTES = FIRST_CHUNK_OFFSET + CHUNK_HEADER_BYTES

export function invalidResult(): HttpError {
  return new HttpError(HTTP.BAD_REQUEST, 'MEDIA_INVALID_RESULT', 'Invalid thumbnail result.')
}

function validHeader(data: Buffer): boolean {
  return (
    data.length >= MIN_WEBP_BYTES &&
    data.toString('latin1', 0, FOURCC_BYTES) === 'RIFF' &&
    data.toString('latin1', WEBP_FORMAT_OFFSET, FIRST_CHUNK_OFFSET) === 'WEBP' &&
    data.readUInt32LE(RIFF_SIZE_OFFSET) === data.length - CHUNK_HEADER_BYTES
  )
}

function allowedChunk(
  data: Buffer,
  chunk: { type: string; size: number; payload: number },
): boolean {
  const { type, size, payload } = chunk
  // WHY: External encoders must not publish metadata, private chunks or animation.
  switch (type) {
    case 'VP8X':
      return size === EXTENDED_HEADER_BYTES && (data.readUInt8(payload) & ANIMATION_FLAG) === 0
    case 'ALPH':
    case 'VP8 ':
    case 'VP8L':
      return true
    default:
      return false
  }
}

function validContainer(data: Buffer): boolean {
  if (!validHeader(data)) return false
  let images = 0
  for (let offset = FIRST_CHUNK_OFFSET; offset < data.length; ) {
    const payload = offset + CHUNK_HEADER_BYTES
    if (payload > data.length) return false
    const type = data.toString('latin1', offset, offset + FOURCC_BYTES)
    const size = data.readUInt32LE(offset + FOURCC_BYTES)
    const end = payload + size
    const padding = size & 1
    const next = end + padding
    if (next > data.length || (padding !== 0 && data.readUInt8(end) !== 0)) return false
    if (!allowedChunk(data, { type, size, payload })) return false
    if (type === 'VP8 ' || type === 'VP8L') images++
    offset = next
  }
  return images === 1
}

function validEdge(edge: number | undefined): boolean {
  return edge !== undefined && edge > 0 && edge <= MAX_EDGE
}

async function verifyDecode(data: Buffer): Promise<void> {
  const image = sharp(data, { failOn: 'warning', limitInputPixels: MAX_EDGE * MAX_EDGE })
  const { format, width, height, pages } = await image.metadata()
  if (format !== 'webp' || !validEdge(width) || !validEdge(height) || (pages ?? 1) !== 1)
    throw invalidResult()
  // WHY: Metadata alone can accept truncated payloads; force a complete decode.
  const { info } = await image.raw().toBuffer({ resolveWithObject: true })
  if (info.width !== width || info.height !== height) throw invalidResult()
}

export async function validate(data: Buffer): Promise<void> {
  if (!Buffer.isBuffer(data)) throw invalidResult()
  if (data.length > MAX_BYTES) {
    throw new HttpError(
      HTTP.CONTENT_TOO_LARGE,
      'MEDIA_RESULT_TOO_LARGE',
      'Thumbnail result is too large.',
    )
  }
  if (!validContainer(data)) throw invalidResult()
  try {
    await verifyDecode(data)
  } catch (error) {
    if (error instanceof HttpError) throw error
    throw invalidResult()
  }
}
