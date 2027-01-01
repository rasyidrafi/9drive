import type { WebpFrameInput } from '../media-frames/webp-frame-input.js'
import { maxAnimationParseFrames } from './raster-budget.js'
import { unsafe } from './validate-io.js'
import type { WebpFacts } from './validate-image-types.js'

const WEBP_RIFF_SIGNATURE = 'RIFF'
const WEBP_FORMAT_SIGNATURE = 'WEBP'
const WEBP_RIFF_SIGNATURE_OFFSET = 0
const WEBP_RIFF_SIGNATURE_END = 4
const WEBP_RIFF_SIZE_OFFSET = 4
const WEBP_RIFF_SIZE_BIAS = 8
const WEBP_FORMAT_OFFSET = 8
const WEBP_FORMAT_END = 12
const WEBP_STREAM_START = 12
const WEBP_MIN_BYTES = 20
const WEBP_CHUNK_HEADER_BYTES = 8
const WEBP_CHUNK_TYPE_BYTES = 4
const WEBP_UINT24_BYTES = 3
const VP8_CHUNK = 'VP8 '
const VP8L_CHUNK = 'VP8L'
const VP8X_CHUNK = 'VP8X'
const ALPH_CHUNK = 'ALPH'
const ANIM_CHUNK = 'ANIM'
const ANMF_CHUNK = 'ANMF'
const ICCP_CHUNK = 'ICCP'
const EXIF_CHUNK = 'EXIF'
const XMP_CHUNK = 'XMP '
const WEBP_ALLOWED_CHUNKS = new Set([
  VP8_CHUNK, VP8L_CHUNK, VP8X_CHUNK, ALPH_CHUNK, ANIM_CHUNK, ANMF_CHUNK, ICCP_CHUNK, EXIF_CHUNK, XMP_CHUNK,
])
const WEBP_VP8X_PAYLOAD_BYTES = 10
const WEBP_VP8X_FLAGS_OFFSET = 8
const WEBP_VP8X_RESERVED_0_OFFSET = 9, WEBP_VP8X_RESERVED_1_OFFSET = 10, WEBP_VP8X_RESERVED_2_OFFSET = 11
const WEBP_VP8X_WIDTH_OFFSET = 12, WEBP_VP8X_HEIGHT_OFFSET = 15
const WEBP_VP8X_RESERVED_MASK = 0xc1
const WEBP_ANIM_PAYLOAD_BYTES = 6
const WEBP_ANMF_MIN_PAYLOAD_BYTES = 24
const WEBP_ANMF_FLAGS_OFFSET = 23
const WEBP_ANMF_RESERVED_MASK = 0xfc
const WEBP_ANMF_X_OFFSET = 8, WEBP_ANMF_Y_OFFSET = 11
const WEBP_ANMF_WIDTH_OFFSET = 14, WEBP_ANMF_HEIGHT_OFFSET = 17
const WEBP_ANMF_DELAY_OFFSET = 20
const WEBP_ANMF_DATA_OFFSET = 24
const WEBP_FRAME_OFFSET_SCALE = 2
const MAX_WEBP_FRAME_DELAY = 65_535
const WEBP_FLAG_ANIMATION = 0x02, WEBP_FLAG_XMP = 0x04, WEBP_FLAG_EXIF = 0x08, WEBP_FLAG_ICCP = 0x20

type WebpChunk = { type: string; length: number; start: number; end: number }
type WebpState = {
  framesForDecode?: WebpFrameInput[]
  bytes: Buffer
  position: number
  frames: number
  imageChunks: number
  animationChunks: number
  extendedChunks: number
  flags: number
  width: number
  height: number
  lossless: boolean
  seen: Set<string>
}
type WebpFrame = { width: number; height: number; subchunkStart: number; subchunkEnd: number }
type WebpFrameContext = {
  state: WebpState
  coded: number
  alpha: number
  position: number
  end: number
}
type WebpSubchunk = { type: string; length: number }

function validateWebpHeader(bytes: Buffer): void {
  if (bytes.length < WEBP_MIN_BYTES ||
      bytes.toString('ascii', WEBP_RIFF_SIGNATURE_OFFSET, WEBP_RIFF_SIGNATURE_END) !== WEBP_RIFF_SIGNATURE ||
      bytes.toString('ascii', WEBP_FORMAT_OFFSET, WEBP_FORMAT_END) !== WEBP_FORMAT_SIGNATURE ||
      bytes.readUInt32LE(WEBP_RIFF_SIZE_OFFSET) + WEBP_RIFF_SIZE_BIAS !== bytes.length) unsafe()
}

function readWebpChunk(state: WebpState): WebpChunk {
  const { bytes } = state
  const start = state.position
  if (start + WEBP_CHUNK_HEADER_BYTES > bytes.length) unsafe()
  const type = bytes.toString('ascii', start, start + WEBP_CHUNK_TYPE_BYTES)
  const length = bytes.readUInt32LE(start + WEBP_CHUNK_TYPE_BYTES)
  const end = start + WEBP_CHUNK_HEADER_BYTES + length + (length & 1)
  if (end > bytes.length || ((length & 1) !== 0 && bytes[end - 1] !== 0)) unsafe()
  if (!WEBP_ALLOWED_CHUNKS.has(type)) unsafe()
  if (type !== ANMF_CHUNK) {
    if (state.seen.has(type)) unsafe()
    state.seen.add(type)
  }
  return { type, length, start, end }
}

function applyWebpImageChunk(state: WebpState, chunk: WebpChunk): void {
  if (state.animationChunks !== 0 || (chunk.type === VP8L_CHUNK && state.seen.has(ALPH_CHUNK))) unsafe()
  if (chunk.type === VP8_CHUNK) state.lossless = false
  state.imageChunks++
}

function applyWebpExtendedChunk(state: WebpState, chunk: WebpChunk): void {
  const { bytes } = state
  const start = chunk.start
  if (chunk.length !== WEBP_VP8X_PAYLOAD_BYTES || start !== WEBP_STREAM_START ||
      (bytes[start + WEBP_VP8X_FLAGS_OFFSET] & WEBP_VP8X_RESERVED_MASK) !== 0 ||
      bytes[start + WEBP_VP8X_RESERVED_0_OFFSET] !== 0 ||
      bytes[start + WEBP_VP8X_RESERVED_1_OFFSET] !== 0 ||
      bytes[start + WEBP_VP8X_RESERVED_2_OFFSET] !== 0) unsafe()
  state.flags = bytes[start + WEBP_VP8X_FLAGS_OFFSET]
  state.width = bytes.readUIntLE(start + WEBP_VP8X_WIDTH_OFFSET, WEBP_UINT24_BYTES) + 1
  state.height = bytes.readUIntLE(start + WEBP_VP8X_HEIGHT_OFFSET, WEBP_UINT24_BYTES) + 1
  state.extendedChunks++
}

function validateWebpAlphaChunk(state: WebpState): void {
  if (state.imageChunks !== 0 || state.animationChunks !== 0) unsafe()
}

function applyWebpAnimationChunk(state: WebpState, chunk: WebpChunk): void {
  if (chunk.length !== WEBP_ANIM_PAYLOAD_BYTES || state.extendedChunks === 0 ||
      (state.flags & WEBP_FLAG_ANIMATION) === 0 || state.imageChunks !== 0) unsafe()
  state.animationChunks++
}

function validateWebpAnimationFrameHeader(state: WebpState, chunk: WebpChunk): WebpFrame {
  const { bytes } = state
  const start = chunk.start
  if (state.animationChunks === 0 || chunk.length < WEBP_ANMF_MIN_PAYLOAD_BYTES ||
      (bytes[start + WEBP_ANMF_FLAGS_OFFSET] & WEBP_ANMF_RESERVED_MASK) !== 0) unsafe()
  const offsetX = bytes.readUIntLE(start + WEBP_ANMF_X_OFFSET, WEBP_UINT24_BYTES) * WEBP_FRAME_OFFSET_SCALE
  const offsetY = bytes.readUIntLE(start + WEBP_ANMF_Y_OFFSET, WEBP_UINT24_BYTES) * WEBP_FRAME_OFFSET_SCALE
  const width = bytes.readUIntLE(start + WEBP_ANMF_WIDTH_OFFSET, WEBP_UINT24_BYTES) + 1
  const height = bytes.readUIntLE(start + WEBP_ANMF_HEIGHT_OFFSET, WEBP_UINT24_BYTES) + 1
  const delay = bytes.readUIntLE(start + WEBP_ANMF_DELAY_OFFSET, WEBP_UINT24_BYTES)
  if (offsetX + width > state.width || offsetY + height > state.height || delay === 0 || delay > MAX_WEBP_FRAME_DELAY) unsafe()
  return {
    width, height, subchunkStart: start + WEBP_ANMF_DATA_OFFSET,
    subchunkEnd: start + WEBP_CHUNK_HEADER_BYTES + chunk.length,
  }
}

function readWebpFrameSubchunk(context: WebpFrameContext): WebpSubchunk {
  const { bytes } = context.state
  if (context.position + WEBP_CHUNK_HEADER_BYTES > context.end) unsafe()
  const type = bytes.toString('ascii', context.position, context.position + WEBP_CHUNK_TYPE_BYTES)
  const length = bytes.readUInt32LE(context.position + WEBP_CHUNK_TYPE_BYTES)
  return { type, length }
}

function applyWebpFrameSubchunk(context: WebpFrameContext, subchunk: WebpSubchunk): void {
  const { state } = context
  if (subchunk.type === VP8_CHUNK || subchunk.type === VP8L_CHUNK) {
    if (context.coded !== 0 || (context.alpha !== 0 && subchunk.type === VP8L_CHUNK)) unsafe()
    if (subchunk.type === VP8_CHUNK) state.lossless = false
    context.coded++
    return
  }
  if (subchunk.type === ALPH_CHUNK) {
    if (context.coded !== 0 || context.alpha !== 0) unsafe()
    context.alpha++
    return
  }
  unsafe()
}

function validateWebpFrameContext(context: WebpFrameContext): void {
  if (context.position !== context.end || context.coded !== 1 || context.alpha > 1) unsafe()
}

function parseWebpFrameSubchunks(state: WebpState, frame: WebpFrame): void {
  const context: WebpFrameContext = {
    state,
    coded: 0,
    alpha: 0,
    position: frame.subchunkStart,
    end: frame.subchunkEnd,
  }
  while (context.position < context.end) {
    const subchunk = readWebpFrameSubchunk(context)
    applyWebpFrameSubchunk(context, subchunk)
    context.position += WEBP_CHUNK_HEADER_BYTES + subchunk.length + (subchunk.length & 1)
    if (context.position > context.end) unsafe()
  }
  validateWebpFrameContext(context)
}

function parseWebpAnimationFrame(state: WebpState, chunk: WebpChunk): void {
  const frame = validateWebpAnimationFrameHeader(state, chunk)
  parseWebpFrameSubchunks(state, frame)
  if (state.frames >= maxAnimationParseFrames) unsafe()
  state.framesForDecode?.push({ width: frame.width, height: frame.height, image: state.bytes.subarray(frame.subchunkStart, frame.subchunkEnd) })
  state.frames++
}

function applyWebpChunk(state: WebpState, chunk: WebpChunk): void {
  const { type } = chunk
  if (type === VP8_CHUNK || type === VP8L_CHUNK) {
    applyWebpImageChunk(state, chunk)
    return
  }
  if (type === VP8X_CHUNK) {
    applyWebpExtendedChunk(state, chunk)
    return
  }
  if (type === ALPH_CHUNK) {
    validateWebpAlphaChunk(state)
    return
  }
  if (type === ANIM_CHUNK) {
    applyWebpAnimationChunk(state, chunk)
    return
  }
  if (type === ANMF_CHUNK) {
    parseWebpAnimationFrame(state, chunk)
  }
}

function validateWebpLayout(state: WebpState): void {
  if (state.position !== state.bytes.length || state.frames > maxAnimationParseFrames) unsafe()
  if (state.frames > 0) {
    if (state.imageChunks !== 0 || state.animationChunks !== 1 || state.extendedChunks !== 1) unsafe()
    return
  }
  if (state.imageChunks !== 1 || state.animationChunks !== 0) unsafe()
}

function validateWebpFeatureFlags(state: WebpState): void {
  const { seen, flags } = state
  if (Boolean(flags & WEBP_FLAG_ICCP) !== seen.has(ICCP_CHUNK) ||
      Boolean(flags & WEBP_FLAG_EXIF) !== seen.has(EXIF_CHUNK) ||
      Boolean(flags & WEBP_FLAG_XMP) !== seen.has(XMP_CHUNK) ||
      Boolean(flags & WEBP_FLAG_ANIMATION) !== (state.frames > 0)) unsafe()
  if (state.extendedChunks === 0 &&
      (seen.has(ICCP_CHUNK) || seen.has(EXIF_CHUNK) || seen.has(XMP_CHUNK) || seen.has(ALPH_CHUNK))) unsafe()
}

function parseWebpChunks(state: WebpState): void {
  while (state.position < state.bytes.length) {
    const chunk = readWebpChunk(state)
    applyWebpChunk(state, chunk)
    state.position = chunk.end
  }
}

export function parseWebp(bytes: Buffer, framesForDecode?: WebpFrameInput[]): WebpFacts {
  validateWebpHeader(bytes)
  const state: WebpState = {
    bytes, framesForDecode,
    position: WEBP_STREAM_START,
    frames: 0,
    imageChunks: 0,
    animationChunks: 0,
    extendedChunks: 0,
    flags: 0,
    width: 0,
    height: 0,
    lossless: true,
    seen: new Set(),
  }
  parseWebpChunks(state)
  validateWebpLayout(state)
  validateWebpFeatureFlags(state)
  return {
    frames: state.frames === 0 ? 1 : state.frames,
    lossless: state.lossless,
    exif: state.seen.has(EXIF_CHUNK),
    icc: state.seen.has(ICCP_CHUNK),
    xmp: state.seen.has(XMP_CHUNK),
  }
}
