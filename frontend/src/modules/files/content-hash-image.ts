const IMAGE_MAX_BYTES = 8_388_608
const HEADER_MAX_BYTES = 262_144
const IMAGE_MAX_EDGE = 8192
const IMAGE_MAX_PIXELS = 16_000_000
const SAMPLE_WIDTH = 9
const SAMPLE_HEIGHT = 8
const RGBA_STRIDE = 4
const HEX_RADIX = 16
const VISUAL_HASH_LENGTH = 16
const ZERO = 0n
const ONE = 1n
const LUMA = { red: 299, green: 587, blue: 114 }

const PNG = {
  signature: 0x89504e470d0a1a0an,
  ihdr: 0x49484452,
  idat: 0x49444154,
  animation: 0x6163544c,
  lengthOffset: 8,
  typeOffset: 12,
  widthOffset: 16,
  heightOffset: 20,
  ihdrBytes: 13,
  firstChunkEnd: 33,
  chunkHeaderBytes: 8,
  chunkOverheadBytes: 12,
}
const JPEG = {
  signature: 0xffd8,
  prefix: 0xff,
  scan: 0xda,
  end: 0xd9,
  firstFrame: 0xc0,
  lastFrame: 0xcf,
  huffmanTable: 0xc4,
  extension: 0xc8,
  arithmeticTable: 0xcc,
  heightOffset: 3,
  widthOffset: 5,
  minFrameBytes: 8,
}

function hasBoundedDimensions(width: number, height: number): boolean {
  return width > 0 && height > 0 && width <= IMAGE_MAX_EDGE && height <= IMAGE_MAX_EDGE
    && width * height <= IMAGE_MAX_PIXELS
}

function isStaticPng(bytes: DataView): boolean {
  let offset = PNG.firstChunkEnd
  while (offset + PNG.chunkHeaderBytes <= bytes.byteLength) {
    const type = bytes.getUint32(offset + Uint32Array.BYTES_PER_ELEMENT)
    if (type === PNG.animation) return false
    if (type === PNG.idat) return true
    offset += PNG.chunkOverheadBytes + bytes.getUint32(offset)
  }
  return false
}

function isBoundedPng(bytes: DataView): boolean {
  return bytes.byteLength >= PNG.firstChunkEnd && bytes.getBigUint64(0) === PNG.signature
    && bytes.getUint32(PNG.lengthOffset) === PNG.ihdrBytes && bytes.getUint32(PNG.typeOffset) === PNG.ihdr
    && hasBoundedDimensions(bytes.getUint32(PNG.widthOffset), bytes.getUint32(PNG.heightOffset))
    && isStaticPng(bytes)
}

function skipJpegMarkerPrefix(bytes: DataView, offset: number): number {
  while (offset < bytes.byteLength && bytes.getUint8(offset) === JPEG.prefix) offset++
  return offset
}

function isJpegFrameMarker(marker: number): boolean {
  return marker >= JPEG.firstFrame && marker <= JPEG.lastFrame && marker !== JPEG.huffmanTable
    && marker !== JPEG.extension && marker !== JPEG.arithmeticTable
}

function isBoundedJpeg(bytes: DataView): boolean {
  let offset = Uint16Array.BYTES_PER_ELEMENT
  while (offset < bytes.byteLength && bytes.getUint8(offset) === JPEG.prefix) {
    const markerOffset = skipJpegMarkerPrefix(bytes, offset)
    offset = markerOffset + 1
    if (offset + Uint16Array.BYTES_PER_ELEMENT > bytes.byteLength) return false
    const marker = bytes.getUint8(markerOffset)
    if (marker === JPEG.scan || marker === JPEG.end) return false
    const length = bytes.getUint16(offset)
    if (length < Uint16Array.BYTES_PER_ELEMENT || offset + length > bytes.byteLength) return false
    if (isJpegFrameMarker(marker)) {
      return length >= JPEG.minFrameBytes
        && hasBoundedDimensions(bytes.getUint16(offset + JPEG.widthOffset), bytes.getUint16(offset + JPEG.heightOffset))
    }
    offset += length
  }
  return false
}

async function boundedImageType(file: File): Promise<string | undefined> {
  // WHY: Resizing the bitmap does not guarantee a bounded full-resolution decode.
  const bytes = new DataView(await file.slice(0, HEADER_MAX_BYTES).arrayBuffer())
  if (isBoundedPng(bytes)) return 'image/png'
  if (bytes.byteLength >= Uint16Array.BYTES_PER_ELEMENT && bytes.getUint16(0) === JPEG.signature
    && isBoundedJpeg(bytes)) return 'image/jpeg'
  return undefined
}

function luminance(pixels: Uint8ClampedArray, offset: number): number {
  return LUMA.red * pixels[offset] + LUMA.green * pixels[offset + 1] + LUMA.blue * pixels[offset + 2]
}

function differenceHash(pixels: Uint8ClampedArray): string {
  let hash = ZERO
  for (let row = 0; row < SAMPLE_HEIGHT; row++) {
    for (let col = 0; col < SAMPLE_WIDTH - 1; col++) {
      const offset = (row * SAMPLE_WIDTH + col) * RGBA_STRIDE
      const decreases = luminance(pixels, offset) > luminance(pixels, offset + RGBA_STRIDE)
      hash = (hash << ONE) | (decreases ? ONE : ZERO)
    }
  }
  return hash.toString(HEX_RADIX).padStart(VISUAL_HASH_LENGTH, '0')
}

function hashBitmap(bitmap: ImageBitmap): string | undefined {
  const context = new OffscreenCanvas(SAMPLE_WIDTH, SAMPLE_HEIGHT).getContext('2d')
  if (!context) return undefined
  context.fillStyle = '#fff'
  context.fillRect(0, 0, SAMPLE_WIDTH, SAMPLE_HEIGHT)
  context.drawImage(bitmap, 0, 0, SAMPLE_WIDTH, SAMPLE_HEIGHT)
  return differenceHash(context.getImageData(0, 0, SAMPLE_WIDTH, SAMPLE_HEIGHT).data)
}

export async function hashImageAppearance(file: File): Promise<string | undefined> {
  if (typeof createImageBitmap !== 'function' || file.size > IMAGE_MAX_BYTES) return undefined
  try {
    const type = await boundedImageType(file)
    if (type === undefined) return undefined
    const bitmap = await createImageBitmap(file.slice(0, file.size, type), { imageOrientation: 'from-image' })
    try {
      return hashBitmap(bitmap)
    } finally {
      bitmap.close()
    }
  } catch {
    return undefined
  }
}
