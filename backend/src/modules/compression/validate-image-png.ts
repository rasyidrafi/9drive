import { crc32 } from 'node:zlib'
import { unsafe } from './validate-io.js'
import type { Density, PngFacts } from './validate-image-types.js'

const PNG_SIGNATURE_HEX = '89504e470d0a1a0a'
const PNG_SIGNATURE = Buffer.from(PNG_SIGNATURE_HEX, 'hex')
const PNG_SIGNATURE_BYTES = 8
const PNG_MIN_BYTES = 33
const PNG_CHUNK_CRC_BYTES = 4
const PNG_CHUNK_OVERHEAD_BYTES = 12
const PNG_CHUNK_TYPE_OFFSET = 4
const PNG_CHUNK_DATA_OFFSET = 8
const PNG_HEADER_PAYLOAD_BYTES = 13
const PNG_HEADER_BIT_DEPTH_OFFSET = 16
const PNG_MAX_BIT_DEPTH = 8
const PNG_SRGB_PAYLOAD_BYTES = 1
const PNG_MAX_SRGB_INTENT = 3
const PNG_GAMMA_PAYLOAD_BYTES = 4
const PNG_SRGB_GAMMA = 45455
const PNG_CHRM_PAYLOAD_BYTES = 32
const SRGB_CHROMATICITIES_HEX = '00007a26000080840000fa00000080e8000075300000ea6000003a9800001770'
const PNG_PHYS_PAYLOAD_BYTES = 9
const PNG_PHYS_X_OFFSET = 0
const PNG_PHYS_Y_OFFSET = 4
const PNG_PHYS_UNIT_OFFSET = 8
const PNG_PHYS_UNIT_UNKNOWN = 0
const PNG_PHYS_UNIT_METRE = 1
const PNG_MAX_PHYS_VALUE = 33_818_640
// WHY: APNG, textual metadata, non-sRGB colour/gamma information and unknown private chunks must not be silently discarded.
const PNG_PASSTHROUGH_CHUNKS = new Set(['PLTE', 'tRNS', 'iCCP', 'eXIf'])

type PngChunk = { type: string; length: number; start: number; end: number }
type PngState = {
  bytes: Buffer
  position: number
  headerSeen: boolean
  dataSeen: boolean
  afterData: boolean
  ended: boolean
  density: Density | undefined
  seen: Set<string>
}

function readPngChunk(state: PngState): PngChunk {
  const { bytes } = state
  const start = state.position
  if (start + PNG_CHUNK_OVERHEAD_BYTES > bytes.length) unsafe()
  const length = bytes.readUInt32BE(start)
  const end = start + PNG_CHUNK_OVERHEAD_BYTES + length
  if (end > bytes.length || end < start) unsafe()
  const type = bytes.toString('ascii', start + PNG_CHUNK_TYPE_OFFSET, start + PNG_CHUNK_DATA_OFFSET)
  const crcStart = start + PNG_CHUNK_TYPE_OFFSET
  if (
    crc32(bytes.subarray(crcStart, end - PNG_CHUNK_CRC_BYTES)) !==
    bytes.readUInt32BE(end - PNG_CHUNK_CRC_BYTES)
  )
    unsafe()
  if (type !== 'IDAT') {
    if (state.seen.has(type)) unsafe()
    state.seen.add(type)
  }
  return { type, length, start, end }
}

function finishPng(state: PngState, chunk: PngChunk): void {
  if (chunk.length !== 0 || !state.dataSeen || chunk.end !== state.bytes.length) unsafe()
  state.ended = true
}

function validatePngHeader(state: PngState, chunk: PngChunk): void {
  if (
    chunk.type !== 'IHDR' ||
    chunk.length !== PNG_HEADER_PAYLOAD_BYTES ||
    state.bytes.readUInt8(chunk.start + PNG_HEADER_BIT_DEPTH_OFFSET) > PNG_MAX_BIT_DEPTH
  )
    unsafe()
}

function validatePngSrgb(state: PngState, chunk: PngChunk): void {
  const dataStart = chunk.start + PNG_CHUNK_DATA_OFFSET
  if (
    chunk.length !== PNG_SRGB_PAYLOAD_BYTES ||
    state.bytes.readUInt8(dataStart) > PNG_MAX_SRGB_INTENT
  )
    unsafe()
}

function validatePngGamma(state: PngState, chunk: PngChunk): void {
  const dataStart = chunk.start + PNG_CHUNK_DATA_OFFSET
  if (
    chunk.length !== PNG_GAMMA_PAYLOAD_BYTES ||
    state.bytes.readUInt32BE(dataStart) !== PNG_SRGB_GAMMA
  )
    unsafe()
}

function validatePngChromaticities(state: PngState, chunk: PngChunk): void {
  const dataStart = chunk.start + PNG_CHUNK_DATA_OFFSET
  if (
    chunk.length !== PNG_CHRM_PAYLOAD_BYTES ||
    state.bytes.toString('hex', dataStart, dataStart + PNG_CHRM_PAYLOAD_BYTES) !==
      SRGB_CHROMATICITIES_HEX
  )
    unsafe()
}

function validatePngColorChunk(state: PngState, chunk: PngChunk): boolean {
  if (chunk.type === 'sRGB') {
    validatePngSrgb(state, chunk)
    return true
  }
  if (chunk.type === 'gAMA') {
    validatePngGamma(state, chunk)
    return true
  }
  if (chunk.type === 'cHRM') {
    validatePngChromaticities(state, chunk)
    return true
  }
  if (chunk.type === 'pHYs') {
    validatePngPhysicalDensity(state, chunk)
    return true
  }
  return false
}

function validatePngPhysicalDensity(state: PngState, chunk: PngChunk): void {
  const dataStart = chunk.start + PNG_CHUNK_DATA_OFFSET
  if (chunk.length !== PNG_PHYS_PAYLOAD_BYTES) unsafe()
  const densityX = state.bytes.readUInt32BE(dataStart + PNG_PHYS_X_OFFSET)
  const densityY = state.bytes.readUInt32BE(dataStart + PNG_PHYS_Y_OFFSET)
  const unit = state.bytes.readUInt8(dataStart + PNG_PHYS_UNIT_OFFSET)
  if (
    densityX === 0 ||
    densityY === 0 ||
    unit > PNG_PHYS_UNIT_METRE ||
    (unit === PNG_PHYS_UNIT_UNKNOWN && densityX !== densityY) ||
    densityX > PNG_MAX_PHYS_VALUE ||
    densityY > PNG_MAX_PHYS_VALUE
  )
    unsafe()
  if (unit === PNG_PHYS_UNIT_METRE) state.density = { horizontal: densityX, vertical: densityY }
}

function validatePngMetadataChunk(state: PngState, chunk: PngChunk): void {
  if (validatePngColorChunk(state, chunk)) return
  if (!PNG_PASSTHROUGH_CHUNKS.has(chunk.type)) unsafe()
}

function handlePngChunk(state: PngState, chunk: PngChunk): void {
  if (!state.headerSeen) {
    validatePngHeader(state, chunk)
    state.headerSeen = true
    return
  }
  if (chunk.type === 'IDAT') {
    if (state.afterData) unsafe()
    state.dataSeen = true
    return
  }
  if (state.dataSeen) state.afterData = true
  if (chunk.type === 'IEND') {
    finishPng(state, chunk)
    return
  }
  if (state.dataSeen) unsafe()
  validatePngMetadataChunk(state, chunk)
}

export function parsePng(bytes: Buffer): PngFacts {
  if (bytes.length < PNG_MIN_BYTES || !bytes.subarray(0, PNG_SIGNATURE_BYTES).equals(PNG_SIGNATURE))
    unsafe()
  const state: PngState = {
    bytes,
    position: PNG_SIGNATURE_BYTES,
    headerSeen: false,
    dataSeen: false,
    afterData: false,
    ended: false,
    density: undefined,
    seen: new Set(),
  }
  while (state.position < bytes.length) {
    const chunk = readPngChunk(state)
    handlePngChunk(state, chunk)
    state.position = chunk.end
  }
  if (!state.ended) unsafe()
  if (state.density !== undefined && state.seen.has('eXIf')) unsafe()
  return {
    density: state.density,
    exif: state.seen.has('eXIf'),
    icc: state.seen.has('iCCP'),
    xmp: false,
  }
}
