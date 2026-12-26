export type Dimensions = { width: number; height: number }

const RIFF = { signatureOffset: 0, sizeOffset: 4, formOffset: 8, headerBytes: 8 }
const FIRST_CHUNK = { tagOffset: 12, sizeOffset: 16, payloadOffset: 20 }
const VP8X = { headerBytes: 10, widthMinusOneOffset: 24, heightMinusOneOffset: 27 }
const VP8 = {
  headerBytes: 10,
  startCodeOffset: 23,
  startCode: '\x9d\x01\x2a',
  widthOffset: 26,
  heightOffset: 28,
}
const VP8L = {
  headerBytes: 5,
  signatureOffset: 20,
  signature: 0x2f,
  dimensionsOffset: 21,
  heightShift: 14,
}
const FOURCC_BYTES = 4
const LE = true
const DIMENSION_14_BIT_MASK = 0x3fff
const UINT24_HIGH_BYTE_OFFSET = 2
const UINT24_HIGH_BYTE_SHIFT = 16
const MAX_HEADER_BYTES =
  FIRST_CHUNK.payloadOffset + Math.max(VP8X.headerBytes, VP8.headerBytes, VP8L.headerBytes)

function readTag(view: DataView, { offset, length }: { offset: number; length: number }): string {
  let tag = ''
  for (let index = 0; index < length; index++)
    tag += String.fromCharCode(view.getUint8(offset + index))
  return tag
}

function readUint24LE(view: DataView, offset: number): number {
  return (
    view.getUint16(offset, LE) |
    (view.getUint8(offset + UINT24_HIGH_BYTE_OFFSET) << UINT24_HIGH_BYTE_SHIFT)
  )
}

function extendedDimensions(view: DataView, size: number): Dimensions | null {
  if (size !== VP8X.headerBytes || view.byteLength < FIRST_CHUNK.payloadOffset + VP8X.headerBytes)
    return null
  return {
    width: readUint24LE(view, VP8X.widthMinusOneOffset) + 1,
    height: readUint24LE(view, VP8X.heightMinusOneOffset) + 1,
  }
}

function lossyDimensions(view: DataView, size: number): Dimensions | null {
  if (
    size < VP8.headerBytes ||
    view.byteLength < FIRST_CHUNK.payloadOffset + VP8.headerBytes ||
    readTag(view, { offset: VP8.startCodeOffset, length: VP8.startCode.length }) !== VP8.startCode
  )
    return null
  return {
    width: view.getUint16(VP8.widthOffset, LE) & DIMENSION_14_BIT_MASK,
    height: view.getUint16(VP8.heightOffset, LE) & DIMENSION_14_BIT_MASK,
  }
}

function losslessDimensions(view: DataView, size: number): Dimensions | null {
  if (
    size < VP8L.headerBytes ||
    view.byteLength < FIRST_CHUNK.payloadOffset + VP8L.headerBytes ||
    view.getUint8(VP8L.signatureOffset) !== VP8L.signature
  )
    return null
  const bits = view.getUint32(VP8L.dimensionsOffset, LE)
  return {
    width: (bits & DIMENSION_14_BIT_MASK) + 1,
    height: ((bits >>> VP8L.heightShift) & DIMENSION_14_BIT_MASK) + 1,
  }
}

/* WHY: Read only the header before browser decode so the cache can reserve pixel memory.
 * Unknown layouts may use transient URLs but cannot enter the resident cache. */
export async function webpDimensions(blob: Blob): Promise<Dimensions | null> {
  const view = new DataView(await blob.slice(0, MAX_HEADER_BYTES).arrayBuffer())
  if (
    view.byteLength < FIRST_CHUNK.payloadOffset ||
    readTag(view, { offset: RIFF.signatureOffset, length: FOURCC_BYTES }) !== 'RIFF' ||
    readTag(view, { offset: RIFF.formOffset, length: FOURCC_BYTES }) !== 'WEBP' ||
    view.getUint32(RIFF.sizeOffset, LE) + RIFF.headerBytes !== blob.size
  )
    return null
  const size = view.getUint32(FIRST_CHUNK.sizeOffset, LE)
  if (size + FIRST_CHUNK.payloadOffset > blob.size) return null
  switch (readTag(view, { offset: FIRST_CHUNK.tagOffset, length: FOURCC_BYTES })) {
    case 'VP8X':
      return extendedDimensions(view, size)
    case 'VP8 ':
      return lossyDimensions(view, size)
    case 'VP8L':
      return losslessDimensions(view, size)
    default:
      return null
  }
}
