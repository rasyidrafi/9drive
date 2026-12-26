import { unsafe } from './validate-io.js'
import type { Density } from './validate-image-types.js'

const EXIF_HEADER_SIGNATURE = Buffer.from('Exif\0\0', 'binary')
const EXIF_HEADER_BYTES = 6
const EXIF_MIN_BYTES = 8
const EXIF_MAX_BYTES = 2048
const TIFF_ORDER_OFFSET = 0
const TIFF_ORDER_BYTES = 2
const TIFF_MAGIC_OFFSET = 2
const TIFF_MAGIC = 42
const TIFF_FIRST_IFD_OFFSET = 4
const TIFF_HEADER_BYTES = 8
const TYPE_SHORT = 3
const TYPE_LONG = 4
const TYPE_RATIONAL = 5
const TYPE_UNDEFINED = 7
const WORD_BYTES = 2
const LONG_BYTES = 4
const RATIONAL_BYTES = 8
const IFD_COUNT_BYTES = 2
const IFD_ENTRY_BYTES = 12
const IFD_NEXT_OFFSET_BYTES = 4
const IFD_MAX_ENTRIES = 16
const IFD_TAG_OFFSET = 0
const IFD_TYPE_OFFSET = 2
const IFD_COUNT_OFFSET = 4
const IFD_VALUE_OFFSET = 8
const TAG_ORIENTATION = 0x112
const TAG_X_RESOLUTION = 0x11a
const TAG_Y_RESOLUTION = 0x11b
const TAG_RESOLUTION_UNIT = 0x128
const TAG_YCBCR_POSITIONING = 0x213
const TAG_EXIF_IFD = 0x8769
const TAG_EXIF_VERSION = 0x9000
const TAG_FLASHPIX_VERSION = 0xa000
const TAG_COLOR_SPACE = 0xa001
const TAG_PIXEL_X_DIMENSION = 0xa002
const TAG_PIXEL_Y_DIMENSION = 0xa003
const TAG_COMPONENTS_CONFIGURATION = 0x9101
const TOP_IFD_TAGS = new Set([TAG_ORIENTATION, TAG_RESOLUTION_UNIT, TAG_YCBCR_POSITIONING])
const VERSION_IFD_TAGS = new Set([TAG_EXIF_VERSION, TAG_FLASHPIX_VERSION, TAG_COMPONENTS_CONFIGURATION])
const EXIF_VERSION_VALUES = new Set(['0210', '0220', '0230', '0231', '0232'])
const FLASHPIX_VERSION_VALUE = '0100'
const COMPONENTS_CONFIGURATION = Buffer.from('01020300', 'hex')
const COMPONENTS_CONFIGURATION_BYTES = 4
const RESOLUTION_UNIT_INCH = 2
const EXIF_COLOR_SPACE_SRGB = 1
const EXIF_COLOR_SPACE_UNCALIBRATED = 0xffff
const EXIF_DPI_TO_PPM_NUMERATOR = 5000n
const EXIF_DPI_TO_PPM_DENOMINATOR = 127n

type ExifOptions = {
  exif: Buffer
  width: number
  height: number
  density?: Density
  defaultDpi: number
}
type ExifReader = {
  bytes: Buffer
  littleEndian: boolean
  used: Uint8Array
  width: number
  height: number
  density: Density | undefined
  defaultDpi: number
}
type IfdEntry = { at: number; tag: number; type: number; count: number; sub: boolean }
type IfdPresence = { haveX: boolean; haveY: boolean; haveUnit: boolean }
type IfdTagResult = 'x' | 'y' | 'unit' | undefined
type ByteSpan = { start: number; length: number }

function markRange(reader: ExifReader, span: ByteSpan): void {
  const { start, length } = span
  const end = start + length
  if (!Number.isSafeInteger(start) || start < 0 || length < 0 || end > reader.bytes.length) unsafe()
  if (reader.used.subarray(start, end).includes(1)) unsafe()
  reader.used.fill(1, start, end)
}

function readUint16(reader: ExifReader, position: number): number {
  if (position + WORD_BYTES > reader.bytes.length) unsafe()
  return reader.littleEndian ? reader.bytes.readUInt16LE(position) : reader.bytes.readUInt16BE(position)
}

function readUint32(reader: ExifReader, position: number): number {
  if (position + LONG_BYTES > reader.bytes.length) unsafe()
  return reader.littleEndian ? reader.bytes.readUInt32LE(position) : reader.bytes.readUInt32BE(position)
}

function validateExifDensity(
  reader: ExifReader,
  values: { ppm: number | undefined; numerator: number; denominator: number },
): void {
  if (values.denominator === 0) unsafe()
  if (values.ppm !== undefined) {
    if (BigInt(values.numerator) * EXIF_DPI_TO_PPM_NUMERATOR !==
        BigInt(values.ppm) * EXIF_DPI_TO_PPM_DENOMINATOR * BigInt(values.denominator)) unsafe()
    return
  }
  if (BigInt(values.numerator) !== BigInt(reader.defaultDpi) * BigInt(values.denominator)) unsafe()
}

function validateRationalEntry(reader: ExifReader, entry: IfdEntry): void {
  if (entry.type !== TYPE_RATIONAL || entry.count !== 1) unsafe()
  const valueOffset = readUint32(reader, entry.at + IFD_VALUE_OFFSET)
  markRange(reader, { start: valueOffset, length: RATIONAL_BYTES })
  const numerator = readUint32(reader, valueOffset)
  const denominator = readUint32(reader, valueOffset + LONG_BYTES)
  const ppm = entry.tag === TAG_X_RESOLUTION ? reader.density?.horizontal : reader.density?.vertical
  validateExifDensity(reader, { ppm, numerator, denominator })
}

function validateTopLevelScalar(reader: ExifReader, entry: IfdEntry): IfdTagResult {
  if (entry.type !== TYPE_SHORT || entry.count !== 1) unsafe()
  const expected = entry.tag === TAG_RESOLUTION_UNIT ? RESOLUTION_UNIT_INCH : 1
  if (readUint16(reader, entry.at + IFD_VALUE_OFFSET) !== expected) unsafe()
  if (entry.tag === TAG_RESOLUTION_UNIT) return 'unit'
  return undefined
}

function validateTopLevelEntry(reader: ExifReader, entry: IfdEntry): IfdTagResult {
  if (entry.tag === TAG_X_RESOLUTION || entry.tag === TAG_Y_RESOLUTION) {
    validateRationalEntry(reader, entry)
    return entry.tag === TAG_X_RESOLUTION ? 'x' : 'y'
  }
  if (entry.tag === TAG_EXIF_IFD) {
    if (entry.type !== TYPE_LONG || entry.count !== 1) unsafe()
    parseExifDirectory(reader, { offset: readUint32(reader, entry.at + IFD_VALUE_OFFSET), sub: true })
    return undefined
  }
  if (TOP_IFD_TAGS.has(entry.tag)) return validateTopLevelScalar(reader, entry)
  unsafe()
}

function validateVersionEntry(reader: ExifReader, entry: IfdEntry): void {
  if (entry.type !== TYPE_UNDEFINED || entry.count !== COMPONENTS_CONFIGURATION_BYTES) unsafe()
  const raw = reader.bytes.subarray(entry.at + IFD_VALUE_OFFSET, entry.at + IFD_VALUE_OFFSET + COMPONENTS_CONFIGURATION_BYTES)
  const text = raw.toString('ascii')
  if (entry.tag === TAG_EXIF_VERSION && !EXIF_VERSION_VALUES.has(text)) unsafe()
  if (entry.tag === TAG_FLASHPIX_VERSION && text !== FLASHPIX_VERSION_VALUE) unsafe()
  if (entry.tag === TAG_COMPONENTS_CONFIGURATION && !raw.equals(COMPONENTS_CONFIGURATION)) unsafe()
}

function validateSubIfdEntry(reader: ExifReader, entry: IfdEntry): void {
  if (entry.tag === TAG_PIXEL_X_DIMENSION || entry.tag === TAG_PIXEL_Y_DIMENSION) {
    validateSubIfdDimension(reader, entry)
    return
  }
  if (entry.tag === TAG_COLOR_SPACE) {
    validateSubIfdColorSpace(reader, entry)
    return
  }
  if (VERSION_IFD_TAGS.has(entry.tag)) {
    validateVersionEntry(reader, entry)
    return
  }
  unsafe()
}

function validateSubIfdDimension(reader: ExifReader, entry: IfdEntry): void {
  if (entry.type !== TYPE_LONG || entry.count !== 1) unsafe()
  const expected = entry.tag === TAG_PIXEL_X_DIMENSION ? reader.width : reader.height
  if (readUint32(reader, entry.at + IFD_VALUE_OFFSET) !== expected) unsafe()
}

function validateSubIfdColorSpace(reader: ExifReader, entry: IfdEntry): void {
  if (entry.type !== TYPE_SHORT || entry.count !== 1) unsafe()
  const value = readUint16(reader, entry.at + IFD_VALUE_OFFSET)
  if (value !== EXIF_COLOR_SPACE_SRGB && value !== EXIF_COLOR_SPACE_UNCALIBRATED) unsafe()
}

function validateIfdEntry(reader: ExifReader, entry: IfdEntry): IfdTagResult {
  if (entry.sub) {
    validateSubIfdEntry(reader, entry)
    return undefined
  }
  return validateTopLevelEntry(reader, entry)
}

function applyIfdPresence(presence: IfdPresence, result: IfdTagResult): void {
  if (result === 'x') presence.haveX = true
  else if (result === 'y') presence.haveY = true
  else if (result === 'unit') presence.haveUnit = true
}

function parseExifDirectory(reader: ExifReader, options: { offset: number; sub: boolean }): IfdPresence {
  const entryCount = readUint16(reader, options.offset)
  if (entryCount > IFD_MAX_ENTRIES) unsafe()
  const directoryBytes = IFD_COUNT_BYTES + entryCount * IFD_ENTRY_BYTES + IFD_NEXT_OFFSET_BYTES
  markRange(reader, { start: options.offset, length: directoryBytes })
  const presence: IfdPresence = { haveX: false, haveY: false, haveUnit: false }
  const tags = new Set<number>()
  for (let index = 0; index < entryCount; index++) {
    const at = options.offset + IFD_COUNT_BYTES + index * IFD_ENTRY_BYTES
    const entry: IfdEntry = {
      at,
      tag: readUint16(reader, at + IFD_TAG_OFFSET),
      type: readUint16(reader, at + IFD_TYPE_OFFSET),
      count: readUint32(reader, at + IFD_COUNT_OFFSET),
      sub: options.sub,
    }
    if (tags.has(entry.tag)) unsafe()
    tags.add(entry.tag)
    applyIfdPresence(presence, validateIfdEntry(reader, entry))
  }
  if (readUint32(reader, options.offset + IFD_COUNT_BYTES + entryCount * IFD_ENTRY_BYTES) !== 0) unsafe()
  return presence
}

function stripExifHeader(exif: Buffer): Buffer {
  const offset = exif.subarray(0, EXIF_HEADER_BYTES).equals(EXIF_HEADER_SIGNATURE) ? EXIF_HEADER_BYTES : 0
  return exif.subarray(offset)
}

function readExifByteOrder(bytes: Buffer): boolean {
  const order = bytes.toString('ascii', TIFF_ORDER_OFFSET, TIFF_ORDER_BYTES)
  if (order !== 'II' && order !== 'MM') unsafe()
  return order === 'II'
}

function validateIfdPresence(presence: IfdPresence, density: Density | undefined): void {
  if ((presence.haveX || presence.haveY || presence.haveUnit || density !== undefined) &&
      !(presence.haveX && presence.haveY && presence.haveUnit)) unsafe()
}

function validateExifBytesUsed(reader: ExifReader): void {
  if (reader.used.some((used, index) => used === 0 && reader.bytes.readUInt8(index) !== 0)) unsafe()
}

// WHY: libvips may synthesize a small EXIF IFD even when the source has none.
// WHY: Only known derived fields and exact rational PNG density are accepted; unknown tags, thumbnails, IFDs and hidden nonzero bytes fail.
export function validateGeneratedExif(options: ExifOptions): void {
  const bytes = stripExifHeader(options.exif)
  if (bytes.length < EXIF_MIN_BYTES || bytes.length > EXIF_MAX_BYTES) unsafe()
  const reader: ExifReader = {
    bytes,
    littleEndian: readExifByteOrder(bytes),
    used: new Uint8Array(bytes.length),
    width: options.width,
    height: options.height,
    density: options.density,
    defaultDpi: options.defaultDpi,
  }
  markRange(reader, { start: TIFF_ORDER_OFFSET, length: TIFF_HEADER_BYTES })
  if (readUint16(reader, TIFF_MAGIC_OFFSET) !== TIFF_MAGIC) unsafe()
  const presence = parseExifDirectory(reader, { offset: readUint32(reader, TIFF_FIRST_IFD_OFFSET), sub: false })
  validateIfdPresence(presence, reader.density)
  validateExifBytesUsed(reader)
}
