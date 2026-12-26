import sharp from 'sharp'
import { crc32, deflate } from 'node:zlib'
import { promisify } from 'node:util'
import { type Bounds, checkAbort, cooperate, dimensions, invalid, RGBA, rowOffset, SHARP_TIMEOUT_SECONDS, type Tile, validatePixels } from './animation-guards.js'
import type { Render, WebpAnimation } from './animation.js'
import { maxAnimationFrames } from './timeline.js'

const MAX_ICC_BYTES = 0x40_0000
const MAX_ICC_TILE_PIXELS = 1_000_000
const deflateAsync = promisify(deflate)
const DEFAULT_DELAY_MS = 100
const RIFF = { headerBytes: 8, tagBytes: 4, bodyOffset: 12 }
const EXTENDED = { bytes: 10, reserved: 0xc1, animation: 2, alpha: 0x10, width: 4, height: 7 }
const ANIMATION_BYTES = 6
const FRAME = { headerBytes: 16, top: 3, width: 6, height: 9, delay: 12, flags: 15, reserved: 0xfc, replace: 2 }
const FIELD_BYTES = 3

function chunk(input: Buffer, at: number) {
  const start = at + RIFF.headerBytes
  if (start > input.length) invalid()
  const length = input.readUInt32LE(at + RIFF.tagBytes)
  const next = start + length + (length & 1)
  if (next > input.length) invalid()
  return { tag: input.toString('ascii', at, at + RIFF.tagBytes), payload: input.subarray(start, start + length),
    next, whole: input.subarray(at, next) }
}

type WebpState = WebpAnimation & { extended: boolean; animationFlag: boolean; started: boolean }

function readExtended(state: WebpState, payload: Buffer): void {
  if (state.extended || payload.length !== EXTENDED.bytes || (payload[0] & EXTENDED.reserved) !== 0 ||
      payload[1] !== 0 || payload[2] !== 0 || payload[3] !== 0) invalid()
  state.extended = true
  state.animationFlag = (payload[0] & EXTENDED.animation) !== 0
  state.width = payload.readUIntLE(EXTENDED.width, FIELD_BYTES) + 1
  state.height = payload.readUIntLE(EXTENDED.height, FIELD_BYTES) + 1
  dimensions(state.width, state.height)
}

function startAnimation(state: WebpState, payload: Buffer): void {
  if (!state.extended || !state.animationFlag || state.started || payload.length !== ANIMATION_BYTES || state.count !== 0) invalid()
  state.started = true
}

function readFrame(payload: Buffer, canvas: Bounds) {
  const left = payload.readUIntLE(0, FIELD_BYTES) * 2
  const top = payload.readUIntLE(FRAME.top, FIELD_BYTES) * 2
  const width = payload.readUIntLE(FRAME.width, FIELD_BYTES) + 1
  const height = payload.readUIntLE(FRAME.height, FIELD_BYTES) + 1
  const duration = payload.readUIntLE(FRAME.delay, FIELD_BYTES)
  const flags = payload[FRAME.flags]
  dimensions(width, height)
  if ((flags & FRAME.reserved) !== 0 || left + width > canvas.width || top + height > canvas.height) invalid()
  return { left, top, width, height, duration: duration === 0 ? DEFAULT_DELAY_MS : duration,
    disposal: flags & 1 ? 2 : 0, blend: (flags & FRAME.replace) === 0 }
}

function finishWebp(state: WebpState): WebpAnimation | null {
  if (!state.animationFlag) {
    if (state.started || state.count !== 0) invalid()
    return null
  }
  if (!state.started || state.count === 0 || !Number.isSafeInteger(state.duration)) invalid()
  if (state.icc && (state.icc.length === 0 || state.icc.length > MAX_ICC_BYTES)) invalid()
  return state
}

function checkRiff(input: Buffer): void {
  if (input.length < RIFF.bodyOffset || input.toString('ascii', 0, RIFF.tagBytes) !== 'RIFF' ||
      input.toString('ascii', RIFF.headerBytes, RIFF.bodyOffset) !== 'WEBP' ||
      input.readUInt32LE(RIFF.tagBytes) + RIFF.headerBytes !== input.length) invalid()
}

function startFrame(state: WebpState, payload: Buffer) {
  if (!state.extended || !state.animationFlag || !state.started || payload.length < FRAME.headerBytes) invalid()
  return readFrame(payload, state)
}

// DESIGN: Keep nested probing inline so a frame adds no extra async boundary.
export async function parseWebp(input: Buffer, signal: AbortSignal): Promise<WebpAnimation | null> {
  checkRiff(input)
  const state: WebpState = { kind: 'webp', width: 0, height: 0, count: 0, duration: 0, frames: [],
    transparent: true, extended: false, animationFlag: false, started: false }
  let steps = 0
  for (let at = RIFF.bodyOffset; at < input.length;) {
    await cooperate(++steps, signal)
    const item = chunk(input, at)
    at = item.next
    if (item.tag !== 'ANMF') {
      readMetadata(state, item)
      continue
    }
    const { payload } = item
    const frame = startFrame(state, payload)
    const image: ImageChunks = {}
    for (let nestedAt = FRAME.headerBytes; nestedAt < payload.length;) {
      await cooperate(++steps, signal)
      const nested = chunk(payload, nestedAt)
      nestedAt = nested.next
      readImageChunk(image, nested)
    }
    recordFrame(state, { frame, image })
  }
  return finishWebp(state)
}

function readMetadata(state: WebpState, { tag, payload }: ReturnType<typeof chunk>): void {
  if (tag === 'VP8X') readExtended(state, payload)
  if (tag === 'ANIM') startAnimation(state, payload)
  if (tag === 'ICCP') {
    if (state.icc || state.started) invalid()
    state.icc = payload
  }
}

type ImageChunks = { alpha?: Buffer; pixels?: Buffer }
function readImageChunk(image: ImageChunks, { tag, whole }: ReturnType<typeof chunk>): void {
  if (tag === 'ALPH') {
    if (image.alpha || image.pixels) invalid()
    image.alpha = whole
  } else if (tag === 'VP8 ' || tag === 'VP8L') {
    if (image.pixels || (image.alpha && tag === 'VP8L')) invalid()
    image.pixels = whole
  }
}

function recordFrame(state: WebpState, { frame, image: { alpha, pixels } }: { frame: ReturnType<typeof readFrame>; image: ImageChunks }): void {
  if (!pixels) invalid()
  if (state.frames.length < maxAnimationFrames) state.frames.push({ ...frame, start: state.duration,
    transparent: false, transparentIndex: 0, image: alpha ? Buffer.concat([alpha, pixels]) : pixels })
  state.duration += frame.duration
  state.count++
}

function webpChunk(tag: string, payload: Buffer): Buffer {
  const result = Buffer.alloc(RIFF.headerBytes + payload.length + (payload.length & 1))
  result.write(tag, 0, RIFF.tagBytes, 'ascii')
  result.writeUInt32LE(payload.length, RIFF.tagBytes)
  payload.copy(result, RIFF.headerBytes)
  return result
}

// WHY: Decode one frame, without ICC; blend in the source colour space first.
export function webpFrameInput(frame: Bounds & { image: Buffer }): Buffer {
  const parts: Buffer[] = [Buffer.from('WEBP')]
  if (frame.image.toString('ascii', 0, RIFF.tagBytes) === 'ALPH') {
    const vp8x = Buffer.alloc(EXTENDED.bytes)
    vp8x[0] = EXTENDED.alpha
    vp8x.writeUIntLE(frame.width - 1, EXTENDED.width, FIELD_BYTES)
    vp8x.writeUIntLE(frame.height - 1, EXTENDED.height, FIELD_BYTES)
    parts.push(webpChunk('VP8X', vp8x))
  }
  parts.push(frame.image)
  const body = Buffer.concat(parts)
  const header = Buffer.alloc(RIFF.headerBytes)
  header.write('RIFF', 0, RIFF.tagBytes, 'ascii')
  header.writeUInt32LE(body.length, RIFF.tagBytes)
  return Buffer.concat([header, body])
}

const PNG_CHUNK = { overhead: 12, tag: 4, payload: 8, afterIhdr: 33 }
export async function iccPngChunk(icc: Buffer): Promise<Buffer> {
  const payload = Buffer.concat([Buffer.from('ICC\0\0'), await deflateAsync(icc)])
  const result = Buffer.alloc(PNG_CHUNK.overhead + payload.length)
  const crcOffset = PNG_CHUNK.payload + payload.length
  result.writeUInt32BE(payload.length, 0)
  result.write('iCCP', PNG_CHUNK.tag, PNG_CHUNK.tag, 'ascii')
  payload.copy(result, PNG_CHUNK.payload)
  result.writeUInt32BE(crc32(result.subarray(PNG_CHUNK.tag, crcOffset)), crcOffset)
  return result
}

function tilePixels({ canvas, animation }: Render, tile: Tile): Buffer {
  const rowBytes = tile.width * RGBA
  if (tile.width === animation.width) return canvas.subarray(tile.top * rowBytes, (tile.top + tile.height) * rowBytes)
  const pixels = Buffer.allocUnsafe(rowBytes * tile.height)
  for (let row = 0; row < tile.height; row++) {
    const at = rowOffset(tile, { row, width: animation.width })
    canvas.copy(pixels, row * rowBytes, at, at + rowBytes)
  }
  return pixels
}

function storeTile(output: Buffer, { data, tile, width }: { data: Buffer; tile: Tile; width: number }): void {
  const rowBytes = tile.width * RGBA
  if (tile.width === width) data.copy(output, tile.top * rowBytes)
  else for (let row = 0; row < tile.height; row++) data.copy(output, rowOffset(tile, { row, width }),
    row * rowBytes, (row + 1) * rowBytes)
}

// WHY: Sharp cannot tag raw input; lossless tiles bound the extra encoded ICC canvas.
export async function convertIcc(render: Render, profile: Buffer): Promise<Buffer> {
  const { canvas, animation: { width, height }, signal, stopAt } = render
  const output = Buffer.allocUnsafe(canvas.length)
  const tileWidth = Math.min(width, MAX_ICC_TILE_PIXELS)
  const tileHeight = Math.max(1, Math.floor(MAX_ICC_TILE_PIXELS / tileWidth))
  for (let top = 0; top < height; top += tileHeight) {
    for (let left = 0; left < width; left += tileWidth) {
      checkAbort(signal)
      if (performance.now() >= stopAt) throw new Error('Animation budget')
      const tile = { left, top, width: Math.min(tileWidth, width - left), height: Math.min(tileHeight, height - top) }
      const png = await sharp(tilePixels(render, tile), { raw: { width: tile.width, height: tile.height, channels: RGBA },
        limitInputPixels: MAX_ICC_TILE_PIXELS }).png({ compressionLevel: 1 }).timeout({ seconds: SHARP_TIMEOUT_SECONDS }).toBuffer()
      checkAbort(signal)
      const tagged = Buffer.concat([png.subarray(0, PNG_CHUNK.afterIhdr), profile, png.subarray(PNG_CHUNK.afterIhdr)])
      const { data, info } = await sharp(tagged, { limitInputPixels: MAX_ICC_TILE_PIXELS })
        .toColourspace('srgb').ensureAlpha().raw().timeout({ seconds: SHARP_TIMEOUT_SECONDS }).toBuffer({ resolveWithObject: true })
      checkAbort(signal)
      validatePixels({ data, info }, tile)
      storeTile(output, { data, tile, width })
    }
  }
  return output
}
