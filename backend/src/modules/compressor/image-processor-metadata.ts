import sharp, { type Metadata } from 'sharp'
import { MAX_FRAMES } from './image-processor-animation.ts'
import {
  DPI_DENOMINATOR,
  DPI_NUMERATOR,
  type Facts,
  hdrMetadata,
  unsupported,
} from './image-processor-stills.ts'

export const MAX_PIXELS = 30_000_000
const MAX_WEBP_EDGE = 16_383
const MAX_CHANNEL_BITS = 8

function checkIcc(profile: Buffer): void {
  const tableAt = 128
  const entriesAt = 132
  const entryBytes = 12
  const maxTags = 1024
  const signatureAt = 36
  const signature = 'acsp'
  if (
    profile.length < entriesAt ||
    profile.readUInt32BE(0) !== profile.length ||
    profile.toString('ascii', signatureAt, signatureAt + signature.length) !== signature ||
    hdrMetadata(profile)
  )
    unsupported()
  const tags = profile.readUInt32BE(tableAt)
  if (tags > maxTags || entriesAt + tags * entryBytes > profile.length) unsupported()
  for (let index = 0; index < tags; index++) {
    const at = entriesAt + index * entryBytes
    checkIccEntry(profile.subarray(at, at + entryBytes), profile.length)
  }
}

function checkIccEntry(entry: Buffer, profileLength: number): void {
  const offsetAt = 4
  const lengthAt = 8
  const tag = entry.toString('ascii', 0, offsetAt)
  const offset = entry.readUInt32BE(offsetAt)
  const length = entry.readUInt32BE(lengthAt)
  if (offset > profileLength || length > profileLength - offset || tag === 'cicp' || tag === 'lumi')
    unsupported()
}

type Geometry = { frames: number; width: number; height: number }
export type InspectedImage = { path: string; facts: Facts; metadata: Metadata; geometry: Geometry }

export async function readMetadata(path: string, facts: Facts): Promise<InspectedImage> {
  const metadata = await sharp(path, {
    animated: true,
    failOn: 'warning',
    limitInputPixels: MAX_PIXELS,
  }).metadata()
  checkMetadata(metadata, facts)
  return { path, facts, metadata, geometry: checkGeometry(metadata, facts) }
}

function checkMetadata(meta: Metadata, facts: Facts): void {
  if (
    meta.format !== facts.format ||
    meta.depth !== 'uchar' ||
    !['srgb', 'rgb', 'b-w'].includes(meta.space) ||
    (meta.bitsPerSample ?? 0) > MAX_CHANNEL_BITS
  )
    unsupported()
  if (
    [
      meta.iptc,
      meta.tifftagPhotoshop,
      meta.comments?.length,
      meta.subifds,
      meta.levels?.length,
    ].some(Boolean)
  )
    unsupported()
  checkOrientationAndProfile(meta)
  checkPreservedMetadata(meta, facts)
}

function checkOrientationAndProfile(meta: Metadata): void {
  const orientation = meta.orientation ?? 1
  const maxOrientation = 8
  if (orientation < 1 || orientation > maxOrientation || (meta.hasProfile && !meta.icc))
    unsupported()
}

function checkPreservedMetadata(meta: Metadata, facts: Facts): void {
  if (
    Boolean(meta.exif) !== Boolean(facts.exif) ||
    Boolean(meta.icc) !== Boolean(facts.icc) ||
    Boolean(meta.xmp) !== Boolean(facts.xmp)
  )
    unsupported()
  if (meta.xmp && hdrMetadata(meta.xmp)) unsupported()
  if (meta.icc) checkIcc(meta.icc)
}

function checkGeometry(meta: Metadata, facts: Facts): Geometry {
  const frames = checkFrameCount(meta.pages ?? 1, facts.frames)
  const width = meta.width
  const height = frames > 1 ? meta.pageHeight : meta.height
  if (!isValidEdge(width) || !isValidEdge(height)) unsupported()
  const stackedHeight = height * frames
  if (width * stackedHeight > MAX_PIXELS || meta.height !== stackedHeight) unsupported()
  if (frames > 1) checkTiming({ frames, meta }, facts)
  return { frames, width, height }
}

function checkFrameCount(frames: number, expected: number | undefined): number {
  if (
    !Number.isInteger(frames) ||
    frames < 1 ||
    frames > MAX_FRAMES ||
    frames !== (expected ?? frames)
  )
    unsupported()
  return frames
}

function isValidEdge(edge: number | undefined): edge is number {
  return edge !== undefined && Boolean(edge) && edge <= MAX_WEBP_EDGE
}

export function sameDelays(first: number[], second: number[]): boolean {
  return first.length === second.length && first.every((delay, index) => delay === second.at(index))
}

function checkTiming({ frames, meta }: { frames: number; meta: Metadata }, facts: Facts): void {
  if (
    !facts.delays ||
    !meta.delay ||
    facts.delays.length !== frames ||
    !sameDelays(facts.delays, meta.delay) ||
    facts.loop !== meta.loop
  )
    unsupported()
}

type ExifEntry = {
  tag: number
  type: number
  count: number
  inline: number
  readRational: () => { numerator: number; denominator: number }
}

function readTiff(exif: Buffer) {
  const prefix = 'Exif\0\0'
  const tiff = exif.subarray(
    exif.toString('latin1', 0, prefix.length) === prefix ? prefix.length : 0,
  )
  const headerBytes = 8
  if (tiff.length < headerBytes) unsupported()
  const endian = tiff.toString('ascii', 0, 2)
  if (endian !== 'II' && endian !== 'MM') unsupported()
  const u16 = (at: number) => (endian === 'II' ? tiff.readUInt16LE(at) : tiff.readUInt16BE(at))
  const u32 = (at: number) => (endian === 'II' ? tiff.readUInt32LE(at) : tiff.readUInt32BE(at))
  const tiffMagic = 42
  if (u16(2) !== tiffMagic) unsupported()
  return { tiff, u16, u32 }
}

function* exifEntries(exif: Buffer): Generator<ExifEntry> {
  const { tiff, u16, u32 } = readTiff(exif)
  const firstDirectoryAt = 4
  const entryBytes = 12
  const offset = u32(firstDirectoryAt)
  if (offset + 2 > tiff.length) unsupported()
  const count = u16(offset)
  const entriesAt = offset + 2
  const nextDirectoryBytes = 4
  if (entriesAt + count * entryBytes + nextDirectoryBytes > tiff.length) unsupported()
  const countAt = 4
  const valueAt = 8
  for (let index = 0; index < count; index++) {
    const at = entriesAt + entryBytes * index
    yield {
      tag: u16(at),
      type: u16(at + 2),
      count: u32(at + countAt),
      inline: u16(at + valueAt),
      readRational: () => {
        const start = u32(at + valueAt)
        const uint32Bytes = 4
        if (start + 2 * uint32Bytes > tiff.length) unsupported()
        return { numerator: u32(start), denominator: u32(start + uint32Bytes) }
      },
    }
  }
}

const RESOLUTION_UNIT = 0x128
const X_RESOLUTION = 0x11a
const Y_RESOLUTION = 0x11b
const DENSITY_TAGS = new Set([RESOLUTION_UNIT, X_RESOLUTION, Y_RESOLUTION])
type Density = NonNullable<Facts['density']>

// WHY: Verify exact EXIF resolution rationals instead of rounding to integer DPI.
export function checkDensity(exif: Buffer | undefined, density: Density): void {
  if (!exif) unsupported()
  const seen = new Set<number>()
  for (const entry of exifEntries(exif)) {
    if (!DENSITY_TAGS.has(entry.tag)) continue
    checkDensityEntry(entry, density)
    seen.add(entry.tag)
  }
  if (seen.size !== DENSITY_TAGS.size) unsupported()
}

function checkDensityEntry(entry: ExifEntry, density: Density): void {
  if (entry.tag === RESOLUTION_UNIT) {
    const shortType = 3
    if (entry.type !== shortType || entry.count !== 1 || entry.inline !== 2) unsupported()
  } else {
    checkResolution(entry, entry.tag === X_RESOLUTION ? density.horizontal : density.vertical)
  }
}

function checkResolution(entry: ExifEntry, pixelsPerMetre: number): void {
  const rationalType = 5
  if (entry.type !== rationalType || entry.count !== 1) unsupported()
  const { numerator, denominator } = entry.readRational()
  if (
    denominator === 0 ||
    BigInt(numerator) * BigInt(DPI_DENOMINATOR) !==
      BigInt(pixelsPerMetre) * BigInt(DPI_NUMERATOR) * BigInt(denominator)
  )
    unsupported()
}
