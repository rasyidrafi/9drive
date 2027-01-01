import { maxAnimationParseFrames } from './raster-budget.js'
import { unsafe } from './validate-io.js'

const GIF_SIGNATURE_BYTES = 6
const GIF_MIN_BYTES = 14
const GIF_SIGNATURE_OFFSET = 0
const GIF_WIDTH_OFFSET = 6
const GIF_HEIGHT_OFFSET = 8
const GIF_SCREEN_PACKED_OFFSET = 10
const GIF_SCREEN_DESCRIPTOR_END = 13
const GIF_TRAILER = 0x3b
const GIF_IMAGE_SEPARATOR = 0x2c
const GIF_EXTENSION_INTRODUCER = 0x21
const GIF_CONTROL_LABEL = 0xf9
const GIF_APPLICATION_LABEL = 0xff
const GIF_COLOR_TABLE_FLAG = 0x80
const GIF_COLOR_TABLE_SIZE_MASK = 0x07
const GIF_COLOR_TABLE_ENTRY_BYTES = 3
const GIF_IMAGE_DESCRIPTOR_BYTES = 9
const GIF_DESCRIPTOR_X_OFFSET = 0
const GIF_DESCRIPTOR_Y_OFFSET = 2
const GIF_DESCRIPTOR_WIDTH_OFFSET = 4
const GIF_DESCRIPTOR_HEIGHT_OFFSET = 6
const GIF_DESCRIPTOR_PACKED_OFFSET = 8
const GIF_DESCRIPTOR_RESERVED_MASK = 0x18
const GIF_MIN_LZW_CODE_SIZE = 2
const GIF_MAX_LZW_CODE_SIZE = 8
const GIF_CONTROL_CHUNK_BYTES = 6
const GIF_CONTROL_BLOCK_SIZE = 4
const GIF_CONTROL_PACKED_INDEX = 1
const GIF_CONTROL_TERMINATOR_INDEX = 5
const GIF_CONTROL_FLAGS_MASK = 0xe2
const GIF_DISPOSAL_SHIFT = 2
const GIF_DISPOSAL_MASK = 0x07
const GIF_MAX_DISPOSAL_METHOD = 3
const GIF_APP_CHUNK_BYTES = 17
const GIF_APP_BLOCK_SIZE = 11
const GIF_APP_SIGNATURE_OFFSET = 1
const GIF_APP_SIGNATURE_END = 12
const GIF_APP_SUBBLOCK_SIZE_OFFSET = 12
const GIF_APP_SUBBLOCK_ID_OFFSET = 13
const GIF_APP_TERMINATOR_OFFSET = 16
const GIF_APP_SUBBLOCK_SIZE = 3
const GIF_APP_SUBBLOCK_ID = 1
const GIF_APP_SIGNATURES = new Set(['NETSCAPE2.0', 'ANIMEXTS1.0'])
const GIF_SIGNATURES = new Set(['GIF87a', 'GIF89a'])

type GifState = {
  bytes: Buffer
  position: number
  width: number
  height: number
  hasGlobalColorTable: boolean
  frames: number
  pending: boolean
  loop: boolean
  inImage: boolean
}

type GifImageDescriptor = {
  offsetX: number
  offsetY: number
  width: number
  height: number
  packed: number
}

function colorTableBytes(packed: number): number {
  return GIF_COLOR_TABLE_ENTRY_BYTES * 2 ** ((packed & GIF_COLOR_TABLE_SIZE_MASK) + 1)
}

function skipGifColorTable(state: GifState, packed: number): void {
  if ((packed & GIF_COLOR_TABLE_FLAG) !== 0) state.position += colorTableBytes(packed)
}

function finishGif(state: GifState): number {
  if (
    state.position !== state.bytes.length ||
    state.frames === 0 ||
    state.pending ||
    (state.frames === 1 && state.loop)
  )
    unsafe()
  return state.frames
}

function readGifImageDescriptor(state: GifState): GifImageDescriptor {
  const { bytes } = state
  if (state.position + GIF_IMAGE_DESCRIPTOR_BYTES > bytes.length) unsafe()
  const start = state.position
  const descriptor = {
    offsetX: bytes.readUInt16LE(start + GIF_DESCRIPTOR_X_OFFSET),
    offsetY: bytes.readUInt16LE(start + GIF_DESCRIPTOR_Y_OFFSET),
    width: bytes.readUInt16LE(start + GIF_DESCRIPTOR_WIDTH_OFFSET),
    height: bytes.readUInt16LE(start + GIF_DESCRIPTOR_HEIGHT_OFFSET),
    packed: bytes.readUInt8(start + GIF_DESCRIPTOR_PACKED_OFFSET),
  }
  state.position += GIF_IMAGE_DESCRIPTOR_BYTES
  return descriptor
}

function validateGifImageDescriptor(state: GifState, descriptor: GifImageDescriptor): void {
  if (
    descriptor.width === 0 ||
    descriptor.height === 0 ||
    descriptor.offsetX + descriptor.width > state.width ||
    descriptor.offsetY + descriptor.height > state.height ||
    (descriptor.packed & GIF_DESCRIPTOR_RESERVED_MASK) !== 0 ||
    (!state.hasGlobalColorTable && (descriptor.packed & GIF_COLOR_TABLE_FLAG) === 0)
  )
    unsafe()
}

function validateGifLzwStart(state: GifState): void {
  const { bytes } = state
  if (state.position >= bytes.length) unsafe()
  const codeSize = bytes.readUInt8(state.position)
  if (codeSize < GIF_MIN_LZW_CODE_SIZE || codeSize > GIF_MAX_LZW_CODE_SIZE) unsafe()
  state.position++
}

function parseGifImage(state: GifState): void {
  const descriptor = readGifImageDescriptor(state)
  validateGifImageDescriptor(state, descriptor)
  skipGifColorTable(state, descriptor.packed)
  validateGifLzwStart(state)
  state.inImage = true
  state.frames++
  state.pending = false
}

function parseGifControlExtension(state: GifState): void {
  const { bytes } = state
  if (state.pending || state.position + GIF_CONTROL_CHUNK_BYTES > bytes.length) unsafe()
  const packed = bytes.readUInt8(state.position + GIF_CONTROL_PACKED_INDEX)
  if (
    bytes.readUInt8(state.position) !== GIF_CONTROL_BLOCK_SIZE ||
    bytes.readUInt8(state.position + GIF_CONTROL_TERMINATOR_INDEX) !== 0 ||
    (packed & GIF_CONTROL_FLAGS_MASK) !== 0 ||
    ((packed >> GIF_DISPOSAL_SHIFT) & GIF_DISPOSAL_MASK) > GIF_MAX_DISPOSAL_METHOD
  )
    unsafe()
  state.pending = true
  state.position += GIF_CONTROL_CHUNK_BYTES
}

function parseGifApplicationExtension(state: GifState): void {
  const { bytes } = state
  if (
    state.loop ||
    state.position + GIF_APP_CHUNK_BYTES > bytes.length ||
    bytes.readUInt8(state.position) !== GIF_APP_BLOCK_SIZE ||
    !GIF_APP_SIGNATURES.has(
      bytes.toString(
        'ascii',
        state.position + GIF_APP_SIGNATURE_OFFSET,
        state.position + GIF_APP_SIGNATURE_END,
      ),
    ) ||
    bytes.readUInt8(state.position + GIF_APP_SUBBLOCK_SIZE_OFFSET) !== GIF_APP_SUBBLOCK_SIZE ||
    bytes.readUInt8(state.position + GIF_APP_SUBBLOCK_ID_OFFSET) !== GIF_APP_SUBBLOCK_ID ||
    bytes.readUInt8(state.position + GIF_APP_TERMINATOR_OFFSET) !== 0
  )
    unsafe()
  state.loop = true
  state.position += GIF_APP_CHUNK_BYTES
}

// WHY: Comments, text and unrecognised application extensions are rejected rather than silently dropped.
function parseGifExtension(state: GifState): void {
  const { bytes } = state
  if (state.position >= bytes.length) unsafe()
  const label = bytes.readUInt8(state.position++)
  if (label === GIF_CONTROL_LABEL) {
    parseGifControlExtension(state)
    return
  }
  if (label === GIF_APPLICATION_LABEL) {
    parseGifApplicationExtension(state)
    return
  }
  unsafe()
}

function applyGifBlock(state: GifState, kind: number): void {
  if (kind === GIF_IMAGE_SEPARATOR) {
    parseGifImage(state)
    return
  }
  if (kind === GIF_EXTENSION_INTRODUCER) {
    parseGifExtension(state)
    return
  }
  unsafe()
}

function startGif(bytes: Buffer): GifState {
  if (
    bytes.length < GIF_MIN_BYTES ||
    !GIF_SIGNATURES.has(bytes.toString('ascii', GIF_SIGNATURE_OFFSET, GIF_SIGNATURE_BYTES))
  )
    unsafe()
  const width = bytes.readUInt16LE(GIF_WIDTH_OFFSET)
  const height = bytes.readUInt16LE(GIF_HEIGHT_OFFSET)
  if (width === 0 || height === 0) unsafe()
  const packed = bytes.readUInt8(GIF_SCREEN_PACKED_OFFSET)
  const state: GifState = {
    bytes,
    position: GIF_SCREEN_DESCRIPTOR_END,
    width,
    height,
    hasGlobalColorTable: (packed & GIF_COLOR_TABLE_FLAG) !== 0,
    frames: 0,
    pending: false,
    loop: false,
    inImage: false,
  }
  skipGifColorTable(state, packed)
  return state
}

// WHY: A descriptor and its largest color table fit in one lookahead. Image sub-blocks
// WHY: fit too, so a partial block can be carried across arbitrary stream boundaries.
const lookahead = 1024

function skipImageData(state: GifState, length: number) {
  if (length === 0) state.inImage = false
  else state.position += length
}

function parseGifBlocks(state: GifState, final: boolean) {
  const { bytes } = state
  while (state.position < bytes.length) {
    if (!final && bytes.length - state.position < lookahead) return
    const kind = bytes.readUInt8(state.position++)
    if (state.inImage) {
      skipImageData(state, kind)
      continue
    }
    if (kind === GIF_TRAILER) {
      return final ? finishGif(state) : unsafe()
    }
    applyGifBlock(state, kind)
    if (state.frames > maxAnimationParseFrames) unsafe()
  }
  if (final) unsafe()
}

export function parseGif(bytes: Buffer): number {
  return parseGifBlocks(startGif(bytes), true) ?? unsafe()
}

export async function parseGifStream(input: AsyncIterable<Buffer>): Promise<number> {
  let state: GifState | undefined
  let tail = Buffer.alloc(0)
  for await (const chunk of input) {
    const bytes = tail.length === 0 ? chunk : Buffer.concat([tail, chunk])
    if (!state && bytes.length < lookahead) {
      tail = Buffer.from(bytes)
      continue
    }
    state = state ? { ...state, bytes, position: 0 } : startGif(bytes)
    parseGifBlocks(state, false)
    tail = Buffer.from(bytes.subarray(state.position))
  }
  return state ? parseGifBlocks({ ...state, bytes: tail, position: 0 }, true) ?? unsafe() : parseGif(tail)
}
