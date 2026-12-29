import { classify } from './identify.js'
import type { VerifiedType } from './verified-type.js'

const PREFIX_BYTES = 4096
const HANDLER_SPAN = 16
const BOX_TYPE_OFFSET = 4
const ID3_BYTES = 3
const BRAND_START = 8
const BRAND_END = 12

function hasVideoTrack(bytes: Buffer): boolean {
  let next = bytes.indexOf('hdlr')
  while (next >= 0) {
    if (bytes.toString('latin1', next + BRAND_END, next + HANDLER_SPAN) === 'vide') return true
    next = bytes.indexOf('hdlr', next + 1)
  }
  return false
}

function bmffType(bytes: Buffer, video: boolean): VerifiedType | undefined {
  const brand = bytes.toString('latin1', BRAND_START, BRAND_END)
  if (['avif', 'avis'].includes(brand)) return 'image/avif'
  if (['heic', 'heix', 'hevc', 'hevx'].includes(brand)) return 'image/heic'
  if (['mif1', 'msf1'].includes(brand)) return 'image/heif'
  if (video) return brand === 'qt  ' ? 'video/quicktime' : 'video/mp4'
  if (['M4A ', 'M4B ', 'M4P '].includes(brand)) return 'audio/mp4'
  return undefined
}

const unambiguousTypes = new Map<string, VerifiedType>([
  ['png', 'image/png'], ['gif', 'image/gif'], ['webp', 'image/webp'], ['jpeg', 'image/jpeg'],
  ['bmp', 'image/bmp'], ['tiff', 'image/tiff'], ['avi', 'video/x-msvideo'],
  ['wav', 'audio/wav'], ['pdf', 'application/pdf'], ['zip', 'application/zip'],
])

function typeOf(bytes: Buffer, video: boolean): VerifiedType | undefined {
  const { format } = classify(bytes)
  if (format === 'bmff') return bmffType(bytes, video)
  if (format === 'ebml') {
    const header = bytes.toString('latin1')
    if (!/V_(?:VP[89]|AV1|MPEG[124]|THEORA)/.test(header)) return undefined
    return header.includes('webm') ? 'video/webm' : 'video/x-matroska'
  }
  if (format === 'audio') return bytes.toString('ascii', 0, ID3_BYTES) === 'ID3' ? 'audio/mpeg' : 'audio/flac'
  return unambiguousTypes.get(format)
}

// WHY: A BMFF video handler may cross a chunk boundary or appear after the bounded prefix.
export function verificationFormat() {
  const prefix = Buffer.alloc(PREFIX_BYTES)
  let used = 0
  let video = false
  let tail = Buffer.alloc(0)
  return {
    update(chunk: Uint8Array) {
      const bytes = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
      if (used < prefix.length) used += bytes.copy(prefix, used)
      if (video || (used >= BRAND_START && prefix.toString('latin1', BOX_TYPE_OFFSET, BRAND_START) !== 'ftyp')) return
      const boundary = Buffer.concat([tail, bytes.subarray(0, HANDLER_SPAN)])
      video = hasVideoTrack(boundary) || hasVideoTrack(bytes)
      const ending = bytes.length < HANDLER_SPAN ? boundary : bytes
      tail = Buffer.from(ending.subarray(-HANDLER_SPAN))
    },
    result: () => typeOf(prefix.subarray(0, used), video),
  }
}
