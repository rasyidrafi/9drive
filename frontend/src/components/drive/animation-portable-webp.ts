import { Binary, blockBudget, invalid, joinBytes, LIMIT, type Bounds, type PortableAnimation, validateDimensions, validateFrame } from './animation-portable-binary'

const WEBP = { riffHeader: 12, riffSize: 4, riffTag: 8, tagSize: 4, chunkHeader: 8, extendedSize: 10,
  extendedFlags: 0, extendedReserved: 0xc1, animated: 2, alpha: 0x10, canvasWidth: 4, canvasHeight: 7,
  animationSize: 6, frameHeader: 16, frameTop: 3, frameWidth: 6, frameHeight: 9, frameDelay: 12, frameFlags: 15,
  reservedFlags: 0xfc, replace: 2, dispose: 1, pixelMask: 0x3fff, lossyHeader: 10, lossySignature: 3,
  lossyWidth: 6, lossyHeight: 8, losslessHeader: 5, losslessSignature: 0x2f, losslessVersion: 0xe0,
  losslessHeightShift: 14, alphaOffset: 3, channelMax: 255, reservedByte: 3, signatureFirst: 0x9d, signatureLast: 0x2a, wordMask: 0xffff, wordBits: 16 }
type Chunk = { name: string; start: number; size: number; next: number; whole: Uint8Array }
type WebpState = { input: Binary; animation: PortableAnimation; budget: ReturnType<typeof blockBudget>; extended: boolean; started: boolean }
type Pixels = { alpha?: Uint8Array; image?: Uint8Array }

function readChunk(input: Binary, range: { offset: number; end: number }): Chunk {
  const { offset, end } = range
  if (offset + WEBP.chunkHeader > end) invalid()
  const size = input.uint32(offset + WEBP.riffSize), start = offset + WEBP.chunkHeader, next = start + size + (size & 1)
  if (next > end) invalid()
  return { name: input.text(offset, WEBP.tagSize), start, size, next, whole: input.slice(offset, next) }
}
function readExtended(state: WebpState, item: Chunk) {
  const { input, animation } = state, start = item.start
  if (state.extended || item.size !== WEBP.extendedSize || !(input.byte(start) & WEBP.animated) ||
      (input.byte(start) & WEBP.extendedReserved) || input.byte(start + 1) || input.byte(start + 2) || input.byte(start + WEBP.reservedByte)) invalid()
  state.extended = true
  animation.width = input.uint24(start + WEBP.canvasWidth) + 1
  animation.height = input.uint24(start + WEBP.canvasHeight) + 1
  validateDimensions(animation)
}
function startAnimation(state: WebpState, item: Chunk) {
  if (!state.extended || state.started || item.size !== WEBP.animationSize) invalid()
  state.started = true
  const input = state.input, start = item.start
  state.animation.background = `rgba(${input.byte(start + 2)}, ${input.byte(start + 1)}, ${input.byte(start)}, ${input.byte(start + WEBP.alphaOffset) / WEBP.channelMax})`
}
function frameBounds(input: Binary, start: number): Bounds {
  return { left: input.uint24(start) * 2, top: input.uint24(start + WEBP.frameTop) * 2,
    width: input.uint24(start + WEBP.frameWidth) + 1, height: input.uint24(start + WEBP.frameHeight) + 1 }
}
function lossyDimensions(input: Binary, item: Chunk) {
  const start = item.start
  if (item.size < WEBP.lossyHeader || (input.byte(start) & 1) ||
      input.byte(start + WEBP.lossySignature) !== WEBP.signatureFirst || input.byte(start + WEBP.lossySignature + 1) !== 1 || input.byte(start + WEBP.lossySignature + 2) !== WEBP.signatureLast) invalid()
  return { width: input.word(start + WEBP.lossyWidth) & WEBP.pixelMask, height: input.word(start + WEBP.lossyHeight) & WEBP.pixelMask }
}
function losslessDimensions(input: Binary, item: Chunk) {
  const start = item.start
  if (item.size < WEBP.losslessHeader || input.byte(start) !== WEBP.losslessSignature || (input.byte(start + WEBP.riffSize) & WEBP.losslessVersion)) invalid()
  const bits = input.uint32(start + 1)
  return { width: (bits & WEBP.pixelMask) + 1, height: ((bits >>> WEBP.losslessHeightShift) & WEBP.pixelMask) + 1 }
}
function validatePixelChunk(pixels: Pixels, item: Chunk) {
  if (pixels.image || (pixels.alpha && item.name === 'VP8L')) invalid()
}
function readPixels(state: WebpState, { pixels, item, bounds }: { pixels: Pixels; item: Chunk; bounds: Bounds }) {
  if (item.name === 'ALPH') {
    if (pixels.alpha || pixels.image) invalid()
    pixels.alpha = item.whole
    return
  }
  if (item.name !== 'VP8 ' && item.name !== 'VP8L') invalid()
  validatePixelChunk(pixels, item)
  const encoded = item.name === 'VP8 ' ? lossyDimensions(state.input, item) : losslessDimensions(state.input, item)
  if (encoded.width !== bounds.width || encoded.height !== bounds.height) invalid()
  pixels.image = item.whole
}
function putUint24(view: DataView, { offset, value }: { offset: number; value: number }) {
  view.setUint16(offset, value & WEBP.wordMask, true)
  view.setUint8(offset + 2, value >>> WEBP.wordBits)
}
function standaloneWebp(pixels: Pixels, bounds: Bounds) {
  if (!pixels.image) invalid()
  const payload = pixels.alpha ? joinBytes([pixels.alpha, pixels.image]) : pixels.image
  const extendedBytes = pixels.alpha ? WEBP.chunkHeader + WEBP.extendedSize : 0
  const header = new Uint8Array(WEBP.riffHeader + extendedBytes)
  const view = new DataView(header.buffer)
  header.set(new TextEncoder().encode('RIFF'), 0); header.set(new TextEncoder().encode('WEBP'), WEBP.riffTag)
  view.setUint32(WEBP.riffSize, header.length + payload.length - WEBP.chunkHeader, true)
  if (pixels.alpha) {
    header.set(new TextEncoder().encode('VP8X'), WEBP.riffHeader)
    view.setUint32(WEBP.riffHeader + WEBP.riffSize, WEBP.extendedSize, true)
    view.setUint8(WEBP.riffHeader + WEBP.chunkHeader, WEBP.alpha)
    putUint24(view, { offset: WEBP.riffHeader + WEBP.chunkHeader + WEBP.canvasWidth, value: bounds.width - 1 })
    putUint24(view, { offset: WEBP.riffHeader + WEBP.chunkHeader + WEBP.canvasHeight, value: bounds.height - 1 })
  }
  return joinBytes([header, payload])
}
function readFrame(state: WebpState, item: Chunk) {
  if (!state.started || item.size < WEBP.frameHeader) invalid()
  const { input, animation } = state, start = item.start
  const bounds = frameBounds(input, start), flags = input.byte(start + WEBP.frameFlags)
  if (flags & WEBP.reservedFlags) invalid()
  validateFrame(animation, bounds)
  const pixels: Pixels = {}
  const end = start + item.size
  for (let offset = start + WEBP.frameHeader; offset < end;) {
    state.budget.step()
    const sub = readChunk(input, { offset, end }); offset = sub.next
    readPixels(state, { pixels, item: sub, bounds })
  }
  animation.frames.push({ ...bounds, delay: input.uint24(start + WEBP.frameDelay) || LIMIT.defaultDelay,
    disposal: flags & WEBP.dispose ? 2 : 0, blend: !(flags & WEBP.replace), bytes: standaloneWebp(pixels, bounds), type: 'image/webp' })
}
function readItem(state: WebpState, item: Chunk) {
  if (item.name === 'VP8X') readExtended(state, item)
  else if (item.name === 'ANIM') startAnimation(state, item)
  else if (item.name === 'ANMF') readFrame(state, item)
}
export function parsePortableWebp(data: Uint8Array): PortableAnimation {
  const input = new Binary(data)
  if (data.length < WEBP.riffHeader || input.text(0, WEBP.tagSize) !== 'RIFF' || input.text(WEBP.riffTag, WEBP.tagSize) !== 'WEBP' || input.uint32(WEBP.riffSize) + WEBP.chunkHeader !== data.length) invalid()
  const state: WebpState = { input, animation: { width: 0, height: 0, frames: [] }, budget: blockBudget(), extended: false, started: false }
  for (let offset = WEBP.riffHeader; offset < data.length;) {
    state.budget.step()
    const item = readChunk(input, { offset, end: data.length }); offset = item.next
    readItem(state, item)
  }
  if (!state.started) invalid()
  return state.animation
}
