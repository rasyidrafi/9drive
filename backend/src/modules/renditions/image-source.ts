import { open, stat } from 'node:fs/promises'
import sharp, { type Metadata } from 'sharp'
import { abortable } from '../media-frames/abortable.js'
import { MAX_INPUT_PIXELS } from '../media-frames/still.js'

export const PREVIEW_EDGE = 1600
export const MAX_INPUT_BYTES = 67_108_864
const MAX_REUSE_BYTES = 2_097_152
const SNIFF_PREFIX_BYTES = 1024
const SIGNATURE_SCAN_CHUNK_BYTES = 65_536
const MAX_PNG_CHUNKS = 10_000

const JPEG_SIGNATURE = Buffer.from('ffd8ff', 'hex')
const PNG_SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex')
const GIF_SIGNATURES = ['GIF87a', 'GIF89a'].map(signature => Buffer.from(signature))
const HEIF_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1'])
const HEVC_SAMPLE_ENTRIES = ['hvc1', 'hev1']
const SAMPLE_ENTRY_OVERLAP_BYTES = 'hvc1'.length - 1

const FOURCC_BYTES = 4
const BOX_TYPE_OFFSET = 4
const FTYP_MAJOR_BRAND_OFFSET = 8
const FTYP_FIXED_BYTES = 16
const RIFF_FORM_TYPE_OFFSET = 8
const PNG_CHUNK_TYPE_OFFSET = 4
const PNG_CHUNK_HEADER_BYTES = 8
const PNG_CHUNK_CRC_BYTES = 4

type ImageKind = 'jpeg' | 'png' | 'gif' | 'webp' | 'avif' | 'heif'
type Sniffed = { kind: ImageKind; animated?: boolean; requiresHevcSignature?: boolean }
type ImageSource = { kind: ImageKind; metadata?: Metadata }
type SourceBounds = { size: number; signal: AbortSignal }

export function abortReason(signal: AbortSignal): Error {
  const reason: unknown = signal.reason
  return reason instanceof Error ? reason : new DOMException('Aborted', 'AbortError')
}

export function checkAbort(signal: AbortSignal): void {
  if (signal.aborted) throw abortReason(signal)
}

function fourcc(bytes: Buffer, offset: number): string {
  return bytes.toString('latin1', offset, offset + FOURCC_BYTES)
}

function sniffFtyp(prefix: Buffer): Sniffed | null {
  if (prefix.length < FTYP_FIXED_BYTES || fourcc(prefix, BOX_TYPE_OFFSET) !== 'ftyp') return null
  const size = prefix.readUInt32BE(0)
  if (size < FTYP_FIXED_BYTES || size % FOURCC_BYTES !== 0 || size > prefix.length) return null
  const brands: string[] = []
  for (let at = FTYP_MAJOR_BRAND_OFFSET; at + FOURCC_BYTES <= size; at += FOURCC_BYTES) {
    brands.push(fourcc(prefix, at))
  }
  if (brands.includes('avif') || brands.includes('avis')) {
    return { kind: 'avif', animated: brands.includes('avis') }
  }
  // WHY: Generic ISO-BMFF brands require a separate HEVC sample signature.
  return { kind: 'heif', requiresHevcSignature: !brands.some(brand => HEIF_BRANDS.has(brand)) }
}

export function isWebp(prefix: Buffer): boolean {
  return fourcc(prefix, 0) === 'RIFF' && fourcc(prefix, RIFF_FORM_TYPE_OFFSET) === 'WEBP'
}

function startsWith(prefix: Buffer, signature: Buffer): boolean {
  return prefix.subarray(0, signature.length).equals(signature)
}

function sniff(prefix: Buffer): Sniffed | null {
  if (startsWith(prefix, JPEG_SIGNATURE)) return { kind: 'jpeg' }
  if (startsWith(prefix, PNG_SIGNATURE)) return { kind: 'png' }
  if (GIF_SIGNATURES.some(signature => startsWith(prefix, signature))) return { kind: 'gif' }
  if (isWebp(prefix)) return { kind: 'webp' }
  return sniffFtyp(prefix)
}

async function readPrefix(input: string, signal: AbortSignal): Promise<Buffer> {
  checkAbort(signal)
  const handle = await open(input, 'r')
  try {
    const buffer = Buffer.alloc(SNIFF_PREFIX_BYTES)
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
    checkAbort(signal)
    return buffer.subarray(0, bytesRead)
  } finally {
    await handle.close()
  }
}

async function fileHasHevcImageSignature(input: string, signal: AbortSignal): Promise<boolean> {
  const handle = await open(input, 'r')
  try {
    const chunk = Buffer.allocUnsafe(SIGNATURE_SCAN_CHUNK_BYTES)
    let tail = Buffer.alloc(0)
    let position = 0
    for (;;) {
      checkAbort(signal)
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, position)
      if (!bytesRead) return false
      const data = Buffer.concat([tail, chunk.subarray(0, bytesRead)])
      if (HEVC_SAMPLE_ENTRIES.some(entry => data.includes(entry))) return true
      // WHY: Preserve signatures split across reads.
      tail = Buffer.from(data.subarray(-SAMPLE_ENTRY_OVERLAP_BYTES))
      position += bytesRead
    }
  } finally {
    await handle.close()
  }
}

async function pngHasAnimationControl(input: string, { size, signal }: SourceBounds): Promise<boolean> {
  const handle = await open(input, 'r')
  try {
    const header = Buffer.alloc(PNG_CHUNK_HEADER_BYTES)
    let at = PNG_SIGNATURE.length
    for (let count = 0; count < MAX_PNG_CHUNKS; count++) {
      checkAbort(signal)
      if (at + header.length > size) return false
      const { bytesRead } = await handle.read(header, 0, header.length, at)
      if (bytesRead < header.length) return false
      const length = header.readUInt32BE(0)
      const type = fourcc(header, PNG_CHUNK_TYPE_OFFSET)
      if (type === 'acTL') return true
      if (type === 'IDAT' || type === 'IEND') return false
      const next = at + header.length + length + PNG_CHUNK_CRC_BYTES
      if (!Number.isSafeInteger(next) || next <= at || next > size) return false
      at = next
    }
    return false
  } finally {
    await handle.close()
  }
}

async function identifyStill(input: string, { size, signal }: SourceBounds): Promise<ImageKind | null> {
  const detected = sniff(await readPrefix(input, signal))
  if (!detected) return null
  if (detected.requiresHevcSignature && !(await fileHasHevcImageSignature(input, signal))) return null
  if (detected.animated) return null
  if (detected.kind === 'png' && await pngHasAnimationControl(input, { size, signal })) return null
  return detected.kind
}

function matchesSourceFormat(kind: ImageKind, format: string | undefined): boolean {
  if (kind === 'avif' || kind === 'heif') return format === 'heif' || format === 'avif'
  return format === kind
}

function hasPrivateMetadata(metadata: Metadata): boolean {
  const { exif, xmp, iptc, tifftagPhotoshop, icc, hasProfile, comments, subifds, levels, orientation } = metadata
  return [exif, xmp, iptc, tifftagPhotoshop, icc, hasProfile, comments?.length, levels?.length].some(Boolean) ||
    (subifds ?? 0) > 0 || (orientation !== undefined && orientation !== 1)
}

function canDecode(metadata: Metadata, kind: ImageKind): boolean {
  const { width, height, format, pages } = metadata
  if (!matchesSourceFormat(kind, format) || (pages ?? 1) !== 1) return false
  if (!width || !height || width * height > MAX_INPUT_PIXELS) return false
  return true
}

function canReuseOriginal(metadata: Metadata, { kind, size }: { kind: ImageKind; size: number }): boolean {
  // WHY: The same limit applies to both sides, so orientation cannot change reuse eligibility.
  return kind !== 'heif' && !hasPrivateMetadata(metadata) &&
    metadata.width <= PREVIEW_EDGE && metadata.height <= PREVIEW_EDGE && size <= MAX_REUSE_BYTES
}

export async function inspectImage(input: string, signal: AbortSignal): Promise<ImageSource | null> {
  checkAbort(signal)
  const file = await stat(input)
  if (!file.isFile() || file.size <= 0 || file.size > MAX_INPUT_BYTES) return null

  const kind = await identifyStill(input, { size: file.size, signal })
  if (!kind) return null

  let metadata: Metadata | undefined
  try {
    metadata = await abortable(signal, () =>
      sharp(input, { limitInputPixels: MAX_INPUT_PIXELS, pages: 1, sequentialRead: true }).metadata())
  } catch {
    checkAbort(signal)
    // WHY: The bounded FFmpeg fallback handles HEVC stills Sharp can't parse.
    if (kind !== 'heif') return null
  }
  checkAbort(signal)

  if (metadata && (!canDecode(metadata, kind) || canReuseOriginal(metadata, { kind, size: file.size }))) return null
  return { kind, metadata }
}
