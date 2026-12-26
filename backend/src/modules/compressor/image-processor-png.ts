import { Buffer } from 'node:buffer'
import { crc32 } from 'node:zlib'
import type { Facts } from './image-processor-stills.ts'

export const PNG_SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex')
export const DPI_NUMERATOR = 127
export const DPI_DENOMINATOR = 5000

const UINT32_BYTES = 4
const CHUNK_TAG_BYTES = 4
const CHUNK_HEADER_BYTES = UINT32_BYTES + CHUNK_TAG_BYTES
const CHUNK_OVERHEAD_BYTES = CHUNK_HEADER_BYTES + UINT32_BYTES
const IHDR_BYTES = 13
const IHDR_BIT_DEPTH_OFFSET = 8
const MAX_WEBP_BIT_DEPTH = 8

const PHYS = {
  horizontalOffset: 0,
  verticalOffset: UINT32_BYTES,
  unitOffset: UINT32_BYTES * 2,
  bytes: UINT32_BYTES * 2 + 1,
  unitless: 0,
  metre: 1,
}

type Chunk = { tag: string; body: Buffer; nextOffset: number }

function readChunk(data: Buffer, offset: number): Chunk | undefined {
  if (offset + CHUNK_OVERHEAD_BYTES > data.length) return
  const length = data.readUInt32BE(offset)
  if (length > data.length - offset - CHUNK_OVERHEAD_BYTES) return
  const tagOffset = offset + UINT32_BYTES
  const bodyOffset = offset + CHUNK_HEADER_BYTES
  const crcOffset = bodyOffset + length
  if (crc32(data.subarray(tagOffset, crcOffset)) !== data.readUInt32BE(crcOffset)) return
  return {
    tag: data.toString('ascii', tagOffset, bodyOffset),
    body: data.subarray(bodyOffset, crcOffset),
    nextOffset: crcOffset + UINT32_BYTES,
  }
}

function readDensity(body: Buffer): Facts['density'] | null {
  const maxExifNumerator = 0xffffffff
  const maxPixelsPerMetre = Math.floor(maxExifNumerator / DPI_NUMERATOR)
  if (body.length !== PHYS.bytes) return null
  const horizontal = body.readUInt32BE(PHYS.horizontalOffset)
  const vertical = body.readUInt32BE(PHYS.verticalOffset)
  const unit = body.readUInt8(PHYS.unitOffset)
  if (
    horizontal === 0 ||
    vertical === 0 ||
    unit > PHYS.metre ||
    (unit === PHYS.unitless && horizontal !== vertical) ||
    horizontal > maxPixelsPerMetre ||
    vertical > maxPixelsPerMetre
  )
    return null
  return unit === PHYS.metre ? { horizontal, vertical } : undefined
}

const SRGB_CHROMATICITIES = Object.values({
  whiteX: 31270,
  whiteY: 32900,
  redX: 64000,
  redY: 33000,
  greenX: 30000,
  greenY: 60000,
  blueX: 15000,
  blueY: 6000,
})

function hasSrgbChromaticities(body: Buffer): boolean {
  return (
    body.length === SRGB_CHROMATICITIES.length * UINT32_BYTES &&
    SRGB_CHROMATICITIES.every((value, index) => body.readUInt32BE(index * UINT32_BYTES) === value)
  )
}

function isSrgbIntent(body: Buffer): boolean {
  // WHY: WebP has no place to record a non-default rendering intent without synthesizing ICC.
  return body.length === 1 && body[0] === 0
}

function isSrgbGamma(body: Buffer): boolean {
  const srgbGamma = 45455
  return body.length === UINT32_BYTES && body.readUInt32BE() === srgbGamma
}

function isSupportedHeaderChunk({ tag, body }: Chunk): boolean {
  switch (tag) {
    case 'IHDR':
      return (
        body.length === IHDR_BYTES && body.readUInt8(IHDR_BIT_DEPTH_OFFSET) <= MAX_WEBP_BIT_DEPTH
      )
    case 'sRGB':
      return isSrgbIntent(body)
    case 'gAMA':
      return isSrgbGamma(body)
    case 'cHRM':
      return hasSrgbChromaticities(body)
    default:
      // WHY: APNG, textual metadata, HDR and unknown ancillary chunks cannot be dropped.
      return ['pHYs', 'iCCP', 'eXIf', 'PLTE', 'tRNS'].includes(tag)
  }
}

function canReadChunk(chunk: Chunk, seen: Set<string>): boolean {
  const { tag } = chunk
  if (seen.size === 0 && tag !== 'IHDR') return false
  if (tag === 'IDAT' || tag === 'IEND') return true
  // WHY: Only consecutive IDAT chunks and the terminator may follow image data.
  return !seen.has(tag) && !seen.has('IDAT') && isSupportedHeaderChunk(chunk)
}

function pngFacts({
  seen,
  density,
}: {
  seen: Set<string>
  density: Facts['density']
}): Facts | undefined {
  if (!seen.has('IDAT')) return
  const exif = seen.has('eXIf')
  const icc = seen.has('iCCP')
  // WHY: Existing EXIF may specify a conflicting resolution.
  if (density && exif) return
  // WHY: Gamma and primaries alone don't establish the exact sRGB transfer function.
  if ((seen.has('gAMA') || seen.has('cHRM')) && !seen.has('sRGB') && !icc) return
  return { format: 'png', lossless: true, exif, icc, density }
}

export function readPngFacts(data: Buffer): Facts | undefined {
  let density: Facts['density']
  const seen = new Set<string>()
  let offset = PNG_SIGNATURE.length
  while (offset < data.length) {
    const chunk = readChunk(data, offset)
    if (!chunk || !canReadChunk(chunk, seen)) return
    const { tag, body, nextOffset } = chunk
    if (tag === 'IEND') {
      if (body.length !== 0 || nextOffset !== data.length) return
      return pngFacts({ seen, density })
    }
    if (tag === 'pHYs') {
      const physicalDensity = readDensity(body)
      if (physicalDensity === null) return
      density = physicalDensity
    }
    seen.add(tag)
    offset = nextOffset
  }
}
