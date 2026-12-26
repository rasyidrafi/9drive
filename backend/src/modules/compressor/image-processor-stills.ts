import type { Buffer } from 'node:buffer'
import { readPngFacts } from './image-processor-png.ts'

export { DPI_DENOMINATOR, DPI_NUMERATOR, PNG_SIGNATURE } from './image-processor-png.ts'

export class UnsupportedImage extends Error {}
export function unsupported(): never {
  throw new UnsupportedImage()
}

export type Facts = {
  format: 'jpeg' | 'png' | 'gif' | 'webp'
  lossless: boolean
  exif?: boolean
  icc?: boolean
  xmp?: boolean
  frames?: number
  delays?: number[]
  loop?: number
  background?: number
  density?: { horizontal: number; vertical: number }
}

export function hdrMetadata(data: Buffer): boolean {
  // WHY: Removing NULs detects HDR indicators in UTF-16 profile descriptions too.
  const text = data.toString('utf8').replace(/\0/g, '')
  return /hdrgm|ultrahdr|hdrgainmap|gain.?map|hdr.?headroom|hdr.?capacity|(?:smpte|st).?2084|(?:rec|bt).?2100|\bhlg\b/i.test(
    text,
  )
}

const JPEG_MARKER_PREFIX = 0xff
const JPEG_START_OF_IMAGE = 0xd8
const JPEG_END_OF_IMAGE = 0xd9
const JPEG_START_OF_SCAN = 0xda
const JPEG_SOI_BYTES = 2
const JPEG_SEGMENT_LENGTH_BYTES = 2
const JPEG_APP_FIRST = 0xe0
const JPEG_APP_LAST = 0xef
const JPEG_COMMENT = 0xfe

const JFIF = {
  signature: 'JFIF\0',
  payloadBytes: 14,
  densityUnitOffset: 7,
  horizontalDensityOffset: 8,
  verticalDensityOffset: 10,
  thumbnailWidthOffset: 12,
  thumbnailHeightOffset: 13,
}

const ADOBE_APP = { marker: 0xee, signature: 'Adobe', payloadBytes: 12 }

function isRestart(marker: number): boolean {
  const restartFirst = 0xd0
  const restartLast = 0xd7
  return marker >= restartFirst && marker <= restartLast
}

function jpegMarkerOffset(data: Buffer, { at, inScan }: { at: number; inScan: boolean }): number {
  if (inScan) at = data.indexOf(JPEG_MARKER_PREFIX, at)
  if (at < 0 || data.readUInt8(at++) !== JPEG_MARKER_PREFIX) unsupported()
  while (at < data.length && data.readUInt8(at) === JPEG_MARKER_PREFIX) at++
  if (at >= data.length) unsupported()
  return at
}

function isStuffedOrRestart(marker: number): boolean {
  return marker === 0 || isRestart(marker)
}

function* jpegSegments(data: Buffer): Generator<{ marker: number; payload: Buffer }> {
  let at = JPEG_SOI_BYTES
  let inScan = false
  let hasScan = false
  while (at < data.length) {
    at = jpegMarkerOffset(data, { at, inScan })
    const marker = data.readUInt8(at++)
    if (inScan && isStuffedOrRestart(marker)) continue
    if (marker === JPEG_END_OF_IMAGE) {
      if (!hasScan || at !== data.length) unsupported()
      return
    }
    const payload = jpegPayload(data, { at, marker })
    at += payload.length + JPEG_SEGMENT_LENGTH_BYTES
    inScan = marker === JPEG_START_OF_SCAN
    if (inScan) hasScan = true
    else yield { marker, payload }
  }
  unsupported()
}

function jpegPayload(data: Buffer, { at, marker }: { at: number; marker: number }): Buffer {
  if (
    isStuffedOrRestart(marker) ||
    marker === JPEG_START_OF_IMAGE ||
    marker === 1 ||
    at + JPEG_SEGMENT_LENGTH_BYTES > data.length
  )
    unsupported()
  const length = data.readUInt16BE(at)
  if (length < JPEG_SEGMENT_LENGTH_BYTES || at + length > data.length) unsupported()
  return data.subarray(at + JPEG_SEGMENT_LENGTH_BYTES, at + length)
}

function checkJfif(payload: Buffer): void {
  // WHY: JFXX thumbnails and non-square or physical JFIF density have no direct WebP equivalent.
  if (
    payload.length !== JFIF.payloadBytes ||
    payload.toString('latin1', 0, JFIF.signature.length) !== JFIF.signature ||
    payload[JFIF.densityUnitOffset] !== 0
  )
    unsupported()
  const horizontalDensity = payload.readUInt16BE(JFIF.horizontalDensityOffset)
  if (
    horizontalDensity === 0 ||
    horizontalDensity !== payload.readUInt16BE(JFIF.verticalDensityOffset) ||
    payload[JFIF.thumbnailWidthOffset] !== 0 ||
    payload[JFIF.thumbnailHeightOffset] !== 0
  )
    unsupported()
}

function jpegExifOrXmp(payload: Buffer): 'exif' | 'xmp' {
  const exif = 'Exif\0\0'
  const xmp = 'http://ns.adobe.com/xap/1.0/\0'
  if (payload.toString('latin1', 0, exif.length) === exif) return 'exif'
  if (payload.toString('latin1', 0, xmp.length) === xmp && !hdrMetadata(payload)) return 'xmp'
  return unsupported()
}

type IccParts = { total: number; seen: Set<number> }
function collectIccPart(payload: Buffer, parts: IccParts): void {
  // WHY: APP2 may also carry MPF or Ultra HDR auxiliary images; only ICC is representable.
  const signature = 'ICC_PROFILE\0'
  if (
    payload.length < signature.length + 2 ||
    payload.toString('latin1', 0, signature.length) !== signature
  )
    unsupported()
  const part = payload.readUInt8(signature.length)
  const total = payload.readUInt8(signature.length + 1)
  if (
    part === 0 ||
    total === 0 ||
    part > total ||
    (parts.total !== 0 && parts.total !== total) ||
    parts.seen.has(part)
  )
    unsupported()
  parts.total = total
  parts.seen.add(part)
}

function isStartOfFrame(marker: number): boolean {
  const frameRangeFirst = 0xc0
  const frameRangeLast = 0xcf
  const defineHuffmanTables = 0xc4
  const jpegExtensions = 0xc8
  const defineArithmeticCoding = 0xcc
  const nonFrameMarkers = [defineHuffmanTables, jpegExtensions, defineArithmeticCoding]
  return marker >= frameRangeFirst && marker <= frameRangeLast && !nonFrameMarkers.includes(marker)
}

function checkOtherJpegSegment(marker: number, payload: Buffer): void {
  const frameHeaderBytes = 6
  const samplePrecisionBits = 8
  if (
    isStartOfFrame(marker) &&
    (payload.length < frameHeaderBytes || payload[0] !== samplePrecisionBits)
  )
    unsupported()
  if (marker === ADOBE_APP.marker) {
    if (
      payload.length !== ADOBE_APP.payloadBytes ||
      payload.toString('ascii', 0, ADOBE_APP.signature.length) !== ADOBE_APP.signature
    )
      unsupported()
    return
  }
  // WHY: WebP cannot preserve unknown APP metadata or JPEG comments.
  if ((marker >= JPEG_APP_FIRST && marker <= JPEG_APP_LAST) || marker === JPEG_COMMENT)
    unsupported()
}

export function inspectJpeg(data: Buffer): Facts {
  const metadata = new Set<'exif' | 'xmp'>()
  const icc: IccParts = { total: 0, seen: new Set() }
  const jfifApp = 0xe0
  const exifOrXmpApp = 0xe1
  const iccApp = 0xe2
  for (const { marker, payload } of jpegSegments(data)) {
    switch (marker) {
      case jfifApp:
        checkJfif(payload)
        break
      case exifOrXmpApp: {
        const kind = jpegExifOrXmp(payload)
        if (metadata.has(kind)) unsupported()
        metadata.add(kind)
        break
      }
      case iccApp:
        collectIccPart(payload, icc)
        break
      default:
        checkOtherJpegSegment(marker, payload)
    }
  }
  if (icc.seen.size !== icc.total) unsupported()
  return {
    format: 'jpeg',
    lossless: false,
    exif: metadata.has('exif'),
    xmp: metadata.has('xmp'),
    icc: icc.total > 0,
  }
}

export function inspectPng(data: Buffer): Facts {
  return readPngFacts(data) ?? unsupported()
}
