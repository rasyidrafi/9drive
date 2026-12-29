const GIF_HEADER_BYTES = 13
const SIGNATURE_BYTES = 6
const WIDTH_OFFSET = 6
const HEIGHT_OFFSET = 8
const SCREEN_PACKED_OFFSET = 10
const COLOR_TABLE_FLAG = 0x80
const COLOR_TABLE_SIZE_MASK = 7
const COLOR_ENTRY_BYTES = 3
const EXTENSION = 0x21
const IMAGE = 0x2c
const CONTROL_LABEL = 0xf9
const CONTROL_BYTES = 7
const CONTROL_DATA_SIZE = 4
const CONTROL_TERMINATOR_OFFSET = 6
const CONTROL_PACKED_OFFSET = 2
const CONTROL_RESERVED_MASK = 0xe2
const DISPOSAL_SHIFT = 2
const DISPOSAL_MASK = 7
const MAX_DISPOSAL = 3
const DESCRIPTOR_BYTES = 9
const IMAGE_WIDTH_OFFSET = 4
const IMAGE_HEIGHT_OFFSET = 6
const IMAGE_PACKED_OFFSET = 8
const DESCRIPTOR_RESERVED_MASK = 0x18
const MIN_CODE_SIZE = 2
const MAX_CODE_SIZE = 8
const MIN_PREFIX_FRAMES = 2

type Scan = {
  bytes: Buffer
  position: number
  canvasWidth: number
  canvasHeight: number
  globalColors: number
  frames: number
  prefixEnd: number
  pendingControl: boolean
}
type Prefix = { end: number; frames: number }

function colorCount(packed: number): number {
  return packed & COLOR_TABLE_FLAG ? 1 << ((packed & COLOR_TABLE_SIZE_MASK) + 1) : 0
}

function beginScan(bytes: Buffer): Scan | null {
  if (
    bytes.length < GIF_HEADER_BYTES ||
    !['GIF87a', 'GIF89a'].includes(bytes.toString('ascii', 0, SIGNATURE_BYTES))
  )
    return null
  const canvasWidth = bytes.readUInt16LE(WIDTH_OFFSET)
  const canvasHeight = bytes.readUInt16LE(HEIGHT_OFFSET)
  const globalColors = colorCount(bytes.readUInt8(SCREEN_PACKED_OFFSET))
  const position = GIF_HEADER_BYTES + COLOR_ENTRY_BYTES * globalColors
  if (!canvasWidth || !canvasHeight || position > bytes.length) return null
  return {
    bytes,
    position,
    canvasWidth,
    canvasHeight,
    globalColors,
    frames: 0,
    prefixEnd: 0,
    pendingControl: false,
  }
}

function control(scan: Scan): boolean {
  const { bytes, position } = scan
  if (
    scan.pendingControl ||
    position + CONTROL_BYTES > bytes.length ||
    bytes.readUInt8(position) !== CONTROL_LABEL ||
    bytes.readUInt8(position + 1) !== CONTROL_DATA_SIZE ||
    bytes.readUInt8(position + CONTROL_TERMINATOR_OFFSET) !== 0
  )
    return false
  const packed = bytes.readUInt8(position + CONTROL_PACKED_OFFSET)
  if (
    (packed & CONTROL_RESERVED_MASK) !== 0 ||
    ((packed >> DISPOSAL_SHIFT) & DISPOSAL_MASK) > MAX_DISPOSAL
  )
    return false
  scan.pendingControl = true
  scan.position += CONTROL_BYTES
  return true
}

function imageDescriptor(scan: Scan): boolean {
  const { bytes, position } = scan
  if (position + DESCRIPTOR_BYTES > bytes.length) return false
  const left = bytes.readUInt16LE(position)
  const top = bytes.readUInt16LE(position + 2)
  const width = bytes.readUInt16LE(position + IMAGE_WIDTH_OFFSET)
  const height = bytes.readUInt16LE(position + IMAGE_HEIGHT_OFFSET)
  const packed = bytes.readUInt8(position + IMAGE_PACKED_OFFSET)
  const localColors = colorCount(packed)
  if (
    !width ||
    !height ||
    left + width > scan.canvasWidth ||
    top + height > scan.canvasHeight ||
    (packed & DESCRIPTOR_RESERVED_MASK) !== 0 ||
    (!localColors && !scan.globalColors)
  )
    return false
  scan.position += DESCRIPTOR_BYTES + COLOR_ENTRY_BYTES * localColors
  return true
}

function imageStart(scan: Scan): boolean {
  if (!imageDescriptor(scan)) return false
  const { bytes } = scan
  if (scan.position >= bytes.length) return false
  const codeSize = bytes.readUInt8(scan.position++)
  return codeSize >= MIN_CODE_SIZE && codeSize <= MAX_CODE_SIZE
}

function imageData(scan: Scan): 'complete' | 'truncated' | 'invalid' {
  let hasData = false
  const { bytes } = scan
  while (scan.position < bytes.length) {
    const length = bytes.readUInt8(scan.position++)
    if (length === 0) return 'complete'
    if (scan.position + length > bytes.length) return 'truncated'
    scan.position += length
    hasData = true
  }
  return hasData ? 'truncated' : 'invalid'
}

function nextBlock(scan: Scan): 'complete' | 'truncated' | 'invalid' {
  const kind = scan.bytes.readUInt8(scan.position++)
  if (kind === EXTENSION) return control(scan) ? 'complete' : 'invalid'
  if (kind !== IMAGE || !imageStart(scan)) return 'invalid'
  const data = imageData(scan)
  if (data !== 'complete') return data
  scan.frames++
  scan.prefixEnd = scan.position
  scan.pendingControl = false
  return 'complete'
}

// WHY: EOF at an image boundary or inside its data cannot prove completeness.
// WHY: Ambiguous extensions are rejected; loop extensions invent continuity.
export function truncatedGifPrefix(bytes: Buffer): Prefix | null {
  const scan = beginScan(bytes)
  if (!scan) return null
  while (scan.position < bytes.length) {
    const block = nextBlock(scan)
    if (block === 'invalid') return null
    if (block === 'truncated')
      return scan.frames >= MIN_PREFIX_FRAMES ? { end: scan.prefixEnd, frames: scan.frames } : null
  }
  return scan.frames >= MIN_PREFIX_FRAMES && !scan.pendingControl && scan.prefixEnd === bytes.length
    ? { end: scan.prefixEnd, frames: scan.frames }
    : null
}
