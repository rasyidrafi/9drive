const RIFF = { sizeOffset: 4, headerBytes: 8, formEnd: 12, minWebpBytes: 30 }
const CHUNK = { sizeOffset: 4, headerBytes: 8, scanLimit: 16 }
const VP8X = {
  headerBytes: 10,
  widthOffset: 4,
  heightOffset: 7,
  dimensionBytes: 3,
  animationFlag: 0x02,
}
const VP8 = { headerBytes: 10, syncOffset: 3, widthOffset: 6, heightOffset: 8, syncCode: '9d012a' }
const VP8L = { headerBytes: 5, signature: 0x2f, dimensionBits: 14 }
const DIMENSION_MASK = 0x3fff

type WebpSize = { width: number; height: number; animated: boolean }

export function readWebpDimensions(chunk: Buffer, type: string): WebpSize | null {
  switch (type) {
    case 'VP8X':
      if (chunk.length < VP8X.headerBytes) return null
      return {
        width: 1 + chunk.readUIntLE(VP8X.widthOffset, VP8X.dimensionBytes),
        height: 1 + chunk.readUIntLE(VP8X.heightOffset, VP8X.dimensionBytes),
        animated: (chunk.readUInt8(0) & VP8X.animationFlag) !== 0,
      }
    case 'VP8 ':
      if (
        chunk.length < VP8.headerBytes ||
        chunk.toString('hex', VP8.syncOffset, VP8.widthOffset) !== VP8.syncCode
      )
        return null
      return {
        width: chunk.readUInt16LE(VP8.widthOffset) & DIMENSION_MASK,
        height: chunk.readUInt16LE(VP8.heightOffset) & DIMENSION_MASK,
        animated: false,
      }
    case 'VP8L': {
      if (chunk.length < VP8L.headerBytes || chunk[0] !== VP8L.signature) return null
      const bits = chunk.readUInt32LE(1)
      return {
        width: 1 + (bits & DIMENSION_MASK),
        height: 1 + ((bits >>> VP8L.dimensionBits) & DIMENSION_MASK),
        animated: false,
      }
    }
    default:
      return null
  }
}

function hasWebpRiff(data: Buffer): boolean {
  return (
    data.length >= RIFF.minWebpBytes &&
    data.toString('ascii', 0, RIFF.sizeOffset) === 'RIFF' &&
    data.toString('ascii', RIFF.headerBytes, RIFF.formEnd) === 'WEBP' &&
    data.readUInt32LE(RIFF.sizeOffset) + RIFF.headerBytes === data.length
  )
}

function isDimensionChunk(type: string): boolean {
  return type === 'VP8X' || type === 'VP8 ' || type === 'VP8L'
}

function scanDimensions(data: Buffer): WebpSize | null {
  let offset = RIFF.formEnd
  let size: WebpSize | null = null
  for (
    let chunks = 0;
    offset + CHUNK.headerBytes <= data.length && chunks < CHUNK.scanLimit;
    chunks++
  ) {
    const type = data.toString('ascii', offset, offset + CHUNK.sizeOffset)
    const length = data.readUInt32LE(offset + CHUNK.sizeOffset)
    const start = offset + CHUNK.headerBytes
    const end = start + length
    if (end > data.length) return null
    if (isDimensionChunk(type)) {
      const dimensions = readWebpDimensions(data.subarray(start, end), type)
      if (!dimensions) return null
      if (!size || type === 'VP8X') size = dimensions
    }
    offset = end + (length & 1)
  }
  return size
}

export function webpSize(data: Buffer): WebpSize | null {
  if (!hasWebpRiff(data)) return null
  const size = scanDimensions(data)
  if (!size || size.width < 1 || size.height < 1 || size.animated) return null
  return size
}
