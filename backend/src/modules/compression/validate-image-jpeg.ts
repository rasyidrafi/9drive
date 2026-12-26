import { unsafe } from './validate-io.js'
import type { ImageFacts } from './validate-image-types.js'

const JPEG_MARKER_PREFIX = 0xff
const JPEG_STUFFED_BYTE = 0
const JPEG_SOI = 0xd8
const JPEG_EOI = 0xd9
const JPEG_SOS = 0xda
const JPEG_RESTART_FIRST = 0xd0
const JPEG_RESTART_LAST = 0xd7
const JPEG_APP0 = 0xe0
const JPEG_APP1 = 0xe1
const JPEG_APP2 = 0xe2
const JPEG_RESERVED_APP_FIRST = 0xe3
const JPEG_APP14 = 0xee
const JPEG_RESERVED_APP_LAST = 0xef
const JPEG_COMMENT = 0xfe
const JPEG_MIN_BYTES = 4
const JPEG_SOI_OFFSET = 0
const JPEG_MARKER_OFFSET = 1
const JPEG_STREAM_START = 2
const JPEG_SEGMENT_LENGTH_BYTES = 2
const JFIF_SIGNATURE = 'JFIF\0'
const JFIF_PAYLOAD_BYTES = 14
const JFIF_DENSITY_UNITS_INDEX = 7
const JFIF_X_DENSITY_INDEX = 8
const JFIF_Y_DENSITY_INDEX = 10
const JFIF_THUMBNAIL_WIDTH_INDEX = 12
const JFIF_THUMBNAIL_HEIGHT_INDEX = 13
const EXIF_SIGNATURE = 'Exif\0\0'
const XMP_SIGNATURE = 'http://ns.adobe.com/xap/1.0/\0'
const HDR_XMP_PATTERN =
  /hdrgm|hdrgainmap|gain.?map|hdr.?headroom|hdr.?capacity|smpte.?2084|rec.?2100/i
const ICC_SIGNATURE = 'ICC_PROFILE\0'
const ICC_PART_INDEX = 12
const ICC_TOTAL_INDEX = 13
const ICC_MIN_PAYLOAD_BYTES = 14
const ADOBE_SIGNATURE = 'Adobe'
const ADOBE_PAYLOAD_BYTES = 12

type JpegSegment = { marker: number; payload: Buffer }
type JpegState = {
  bytes: Buffer
  position: number
  exif: boolean
  xmp: boolean
  iccTotal: number
  iccParts: Set<number>
  sawScan: boolean
}

function isJpegRestartMarker(marker: number): boolean {
  return marker >= JPEG_RESTART_FIRST && marker <= JPEG_RESTART_LAST
}

function isDisallowedJpegSegment(marker: number): boolean {
  return (
    marker === JPEG_COMMENT ||
    (marker >= JPEG_RESERVED_APP_FIRST && marker <= JPEG_RESERVED_APP_LAST)
  )
}

function startsWithBytes(payload: Buffer, signature: string): boolean {
  return payload.toString('binary', 0, signature.length) === signature
}

function validateJpegStart(bytes: Buffer): void {
  if (
    bytes.length < JPEG_MIN_BYTES ||
    bytes.readUInt8(JPEG_SOI_OFFSET) !== JPEG_MARKER_PREFIX ||
    bytes.readUInt8(JPEG_MARKER_OFFSET) !== JPEG_SOI
  )
    unsafe()
}

function skipJpegEntropyData(state: JpegState): void {
  const { bytes } = state
  while (state.position < bytes.length) {
    if (bytes.readUInt8(state.position++) !== JPEG_MARKER_PREFIX) continue
    while (state.position < bytes.length && bytes.readUInt8(state.position) === JPEG_MARKER_PREFIX)
      state.position++
    if (state.position >= bytes.length) unsafe()
    const marker = bytes.readUInt8(state.position)
    if (marker === JPEG_STUFFED_BYTE || isJpegRestartMarker(marker)) {
      state.position++
      continue
    }
    state.position--
    return
  }
  unsafe()
}

function readJpegMarker(state: JpegState): number {
  const { bytes } = state
  if (state.position >= bytes.length || bytes.readUInt8(state.position++) !== JPEG_MARKER_PREFIX)
    unsafe()
  while (state.position < bytes.length && bytes.readUInt8(state.position) === JPEG_MARKER_PREFIX)
    state.position++
  if (state.position >= bytes.length) unsafe()
  return bytes.readUInt8(state.position++)
}

function validateJpegMarkerPosition(state: JpegState, marker: number): void {
  if (
    marker === JPEG_SOI ||
    marker === JPEG_STUFFED_BYTE ||
    isJpegRestartMarker(marker) ||
    state.position + JPEG_SEGMENT_LENGTH_BYTES > state.bytes.length
  )
    unsafe()
}

// WHY: Reject embedded JFIF thumbnails and non-default physical density.
function validateJfif(payload: Buffer): void {
  if (
    payload.length !== JFIF_PAYLOAD_BYTES ||
    !startsWithBytes(payload, JFIF_SIGNATURE) ||
    payload.readUInt8(JFIF_DENSITY_UNITS_INDEX) !== 0 ||
    payload.readUInt16BE(JFIF_X_DENSITY_INDEX) === 0 ||
    payload.readUInt16BE(JFIF_X_DENSITY_INDEX) !== payload.readUInt16BE(JFIF_Y_DENSITY_INDEX) ||
    payload.readUInt8(JFIF_THUMBNAIL_WIDTH_INDEX) !== 0 ||
    payload.readUInt8(JFIF_THUMBNAIL_HEIGHT_INDEX) !== 0
  )
    unsafe()
}

function validateXmp(state: JpegState, payload: Buffer): void {
  if (state.xmp || HDR_XMP_PATTERN.test(payload.toString('utf8'))) unsafe()
  state.xmp = true
}

function validateApp1(state: JpegState, payload: Buffer): void {
  if (startsWithBytes(payload, EXIF_SIGNATURE)) {
    if (state.exif) unsafe()
    state.exif = true
    return
  }
  if (startsWithBytes(payload, XMP_SIGNATURE)) {
    validateXmp(state, payload)
    return
  }
  unsafe()
}

function validateIcc(state: JpegState, payload: Buffer): void {
  if (payload.length < ICC_MIN_PAYLOAD_BYTES || !startsWithBytes(payload, ICC_SIGNATURE)) unsafe()
  const part = payload.readUInt8(ICC_PART_INDEX)
  const total = payload.readUInt8(ICC_TOTAL_INDEX)
  if (
    part === 0 ||
    total === 0 ||
    part > total ||
    (state.iccTotal !== 0 && state.iccTotal !== total) ||
    state.iccParts.has(part)
  )
    unsafe()
  state.iccTotal = total
  state.iccParts.add(part)
}

function validateAdobe(payload: Buffer): void {
  if (payload.length !== ADOBE_PAYLOAD_BYTES || !startsWithBytes(payload, ADOBE_SIGNATURE)) unsafe()
}

function validateJpegSegment(state: JpegState, segment: JpegSegment): void {
  if (segment.marker === JPEG_APP0) {
    validateJfif(segment.payload)
    return
  }
  if (segment.marker === JPEG_APP1) {
    validateApp1(state, segment.payload)
    return
  }
  if (segment.marker === JPEG_APP2) {
    validateIcc(state, segment.payload)
    return
  }
  if (segment.marker === JPEG_APP14) {
    validateAdobe(segment.payload)
    return
  }
  if (isDisallowedJpegSegment(segment.marker)) unsafe()
}

function readJpegSegment(state: JpegState, marker: number): number {
  const length = state.bytes.readUInt16BE(state.position)
  const end = state.position + length
  if (length < JPEG_SEGMENT_LENGTH_BYTES || end > state.bytes.length) unsafe()
  const payload = state.bytes.subarray(state.position + JPEG_SEGMENT_LENGTH_BYTES, end)
  validateJpegSegment(state, { marker, payload })
  return end
}

function finishJpeg(state: JpegState): ImageFacts {
  if (
    !state.sawScan ||
    state.position !== state.bytes.length ||
    state.iccParts.size !== state.iccTotal
  )
    unsafe()
  return { exif: state.exif, xmp: state.xmp, icc: state.iccTotal > 0 }
}

function parseJpegSegments(state: JpegState): ImageFacts {
  let scanning = false
  while (state.position < state.bytes.length) {
    if (scanning) {
      skipJpegEntropyData(state)
      scanning = false
    }
    const marker = readJpegMarker(state)
    if (marker === JPEG_EOI) return finishJpeg(state)
    validateJpegMarkerPosition(state, marker)
    const end = readJpegSegment(state, marker)
    if (marker === JPEG_SOS) {
      state.sawScan = true
      scanning = true
    }
    state.position = end
  }
  unsafe()
}

export function parseJpeg(bytes: Buffer): ImageFacts {
  validateJpegStart(bytes)
  const state: JpegState = {
    bytes,
    position: JPEG_STREAM_START,
    exif: false,
    xmp: false,
    iccTotal: 0,
    iccParts: new Set(),
    sawScan: false,
  }
  return parseJpegSegments(state)
}
