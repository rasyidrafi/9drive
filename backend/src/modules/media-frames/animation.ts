import { maxImageBytes, maxAnimationFrames, maxDecodedPixels, previewEdge, planTimeline } from './timeline.js'
import sharp from 'sharp'
import { setImmediate as yieldToEventLoop } from 'node:timers/promises'
import { promisify } from 'node:util'
import { crc32, deflate } from 'node:zlib'
import { MAX_INPUT_PIXELS } from './still.js'
import type { Frame } from './types.js'
import { sequenceFrames } from './sequence.js'

// These limits cover the entire logical cycle, not each requested candidate.
// In particular, never ask libvips for a vertical stack of animation pages.
const MAX_ICC_BYTES = 4 * 1024 * 1024
const MAX_ICC_TILE_PIXELS = 1_000_000
const DEFAULT_DELAY_MS = 100
const SHARP_TIMEOUT_SECONDS = 5
// Leave time for the caller to score, encode and clean up. The caller's
// absolute attempt/lease deadline remains authoritative.
const SAMPLING_TIME_MS = 35_000
const deflateAsync = promisify(deflate)

type DeltaFrame = {
  x: number
  y: number
  width: number
  height: number
  start: number
  duration: number
  // GIF: 0/1 keep, 2 background, 3 previous. WebP: 0 keep, 2 background.
  disposal: number
  blend: boolean
  transparent: boolean
  transparentIndex: number
  // GIF descriptor and data, or the individual encoded WebP image chunks.
  image: Buffer
}

type Animation = {
  kind: 'gif' | 'webp'
  width: number
  height: number
  frames: DeltaFrame[] // At most maxAnimationFrames; the rest are only probed.
  count: number
  duration: number
  transparent: boolean
  gifHeader?: Buffer
  gifPalette?: Buffer
  background?: Buffer
  icc?: Buffer // WebP ICCP payload (not its RIFF header).
  orientation?: number
}

function invalid(): never { throw new Error('Invalid animation') }

function checkAbort(signal: AbortSignal): void {
  if (signal.aborted) throw new Error('Animation cancelled')
}

function dimensions(width: number, height: number): void {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0 ||
      width * height > MAX_INPUT_PIXELS) invalid()
}

// Also yields while probing adversarially fragmented metadata. Input bytes and
// stored frame descriptors are bounded independently of this work counter.
async function cooperate(counter: number, signal: AbortSignal): Promise<void> {
  if ((counter & 0x3fff) === 0) {
    checkAbort(signal)
    await yieldToEventLoop()
    checkAbort(signal)
  }
}

async function parseGif(input: Buffer, signal: AbortSignal): Promise<Animation> {
  if (input.length < 13 || !['GIF87a', 'GIF89a'].includes(input.toString('ascii', 0, 6))) invalid()
  const width = input.readUInt16LE(6)
  const height = input.readUInt16LE(8)
  dimensions(width, height)
  const paletteSize = input[10] & 0x80 ? 3 * (1 << ((input[10] & 7) + 1)) : 0
  if (13 + paletteSize > input.length) invalid()
  const palette = input.subarray(13, 13 + paletteSize)
  const backgroundIndex = input[11]
  const background = backgroundIndex * 3 + 2 < palette.length
    ? Buffer.from([palette[backgroundIndex * 3], palette[backgroundIndex * 3 + 1], palette[backgroundIndex * 3 + 2], 255])
    : Buffer.from([0, 0, 0, 255])
  const frames: DeltaFrame[] = []
  let at = 13 + paletteSize
  let count = 0
  let duration = 0
  let transparent = false
  let gce = { disposal: 0, delay: DEFAULT_DELAY_MS, transparent: false, index: 0 }
  let steps = 0

  // Skip GIF's length-prefixed data sub-blocks without interpreting the
  // compressed image data. The terminating zero is mandatory.
  const subBlocks = async () => {
    for (;;) {
      await cooperate(++steps, signal)
      if (at >= input.length) invalid()
      const length = input[at++]
      if (length === 0) return
      if (length > input.length - at) invalid()
      at += length
    }
  }

  let trailer = false
  while (at < input.length) {
    await cooperate(++steps, signal)
    const tag = input[at++]
    if (tag === 0x3b) { trailer = true; break }
    if (tag === 0x21) {
      if (at >= input.length) invalid()
      const label = input[at++]
      if (label === 0xf9) {
        if (at + 6 > input.length || input[at] !== 4 || input[at + 5] !== 0) invalid()
        const packed = input[at + 1]
        const disposal = (packed >> 2) & 7
        if (disposal > 3 || (packed & 0xe0) !== 0) invalid()
        const delay = input.readUInt16LE(at + 2) * 10
        gce = { disposal, delay: delay || DEFAULT_DELAY_MS, transparent: (packed & 1) !== 0, index: input[at + 4] }
        at += 6
      } else {
        // Plain-text extensions are rendering blocks, not metadata. We do not
        // silently skip something that can change the displayed canvas.
        if (label === 0x01) invalid()
        await subBlocks()
      }
      continue
    }
    if (tag !== 0x2c || at + 9 > input.length) invalid()
    const imageStart = at - 1
    const x = input.readUInt16LE(at)
    const y = input.readUInt16LE(at + 2)
    const frameWidth = input.readUInt16LE(at + 4)
    const frameHeight = input.readUInt16LE(at + 6)
    const packed = input[at + 8]
    at += 9
    dimensions(frameWidth, frameHeight)
    if (x + frameWidth > width || y + frameHeight > height || (packed & 0x18) !== 0) invalid()
    const localPaletteSize = packed & 0x80 ? 3 * (1 << ((packed & 7) + 1)) : 0
    if ((!localPaletteSize && !paletteSize) || localPaletteSize > input.length - at) invalid()
    const activePaletteSize = localPaletteSize || paletteSize
    if (gce.transparent && gce.index * 3 >= activePaletteSize) invalid()
    at += localPaletteSize
    if (at >= input.length || input[at] < 2 || input[at] > 8) invalid()
    at++ // LZW minimum code size
    await subBlocks()
    if (frames.length < maxAnimationFrames) frames.push({
      x, y, width: frameWidth, height: frameHeight, start: duration, duration: gce.delay,
      disposal: gce.disposal, blend: true, transparent: gce.transparent, transparentIndex: gce.index,
      image: input.subarray(imageStart, at),
    })
    transparent ||= gce.transparent
    duration += gce.delay
    count++
    gce = { disposal: 0, delay: DEFAULT_DELAY_MS, transparent: false, index: 0 }
  }
  if (!trailer || count === 0 || !Number.isSafeInteger(duration)) invalid()
  return { kind: 'gif', width, height, frames, count, duration, transparent,
    gifHeader: input.subarray(0, 13), gifPalette: palette, background }
}

function chunk(input: Buffer, at: number, end: number): { tag: string; payload: Buffer; next: number; whole: Buffer } {
  if (at + 8 > end) invalid()
  const length = input.readUInt32LE(at + 4)
  const next = at + 8 + length + (length & 1)
  if (next > end) invalid()
  return { tag: input.toString('ascii', at, at + 4), payload: input.subarray(at + 8, at + 8 + length),
    next, whole: input.subarray(at, next) }
}

async function parseWebp(input: Buffer, signal: AbortSignal): Promise<Animation | null> {
  if (input.length < 12 || input.toString('ascii', 0, 4) !== 'RIFF' ||
      input.toString('ascii', 8, 12) !== 'WEBP' || input.readUInt32LE(4) + 8 !== input.length) invalid()
  let at = 12
  let width = 0
  let height = 0
  let animationFlag = false
  let extended = false
  let anim = false
  let icc: Buffer | undefined
  let count = 0
  let duration = 0
  let steps = 0
  const frames: DeltaFrame[] = []
  while (at < input.length) {
    await cooperate(++steps, signal)
    const c = chunk(input, at, input.length)
    at = c.next
    if (c.tag === 'VP8X') {
      if (extended || c.payload.length !== 10 || (c.payload[0] & 0xc1) !== 0 ||
          c.payload[1] || c.payload[2] || c.payload[3]) invalid()
      extended = true
      animationFlag = (c.payload[0] & 2) !== 0
      width = c.payload.readUIntLE(4, 3) + 1
      height = c.payload.readUIntLE(7, 3) + 1
      dimensions(width, height)
    } else if (c.tag === 'ICCP') {
      if (icc || anim) invalid()
      icc = c.payload
    } else if (c.tag === 'ANIM') {
      if (!extended || !animationFlag || anim || c.payload.length !== 6 || count) invalid()
      anim = true
    } else if (c.tag === 'ANMF') {
      if (!extended || !animationFlag || !anim || c.payload.length < 16) invalid()
      const x = c.payload.readUIntLE(0, 3) * 2
      const y = c.payload.readUIntLE(3, 3) * 2
      const frameWidth = c.payload.readUIntLE(6, 3) + 1
      const frameHeight = c.payload.readUIntLE(9, 3) + 1
      const delay = c.payload.readUIntLE(12, 3) || DEFAULT_DELAY_MS
      const flags = c.payload[15]
      dimensions(frameWidth, frameHeight)
      if ((flags & 0xfc) !== 0 || x + frameWidth > width || y + frameHeight > height) invalid()
      let nestedAt = 16
      let image: Buffer | undefined
      let alpha: Buffer | undefined
      while (nestedAt < c.payload.length) {
        await cooperate(++steps, signal)
        const nested = chunk(c.payload, nestedAt, c.payload.length)
        nestedAt = nested.next
        if (nested.tag === 'ALPH') {
          if (alpha || image) invalid()
          alpha = nested.whole
        } else if (nested.tag === 'VP8 ' || nested.tag === 'VP8L') {
          if (image || (alpha && nested.tag === 'VP8L')) invalid()
          image = nested.whole
        }
      }
      if (!image) invalid()
      if (frames.length < maxAnimationFrames) frames.push({
        x, y, width: frameWidth, height: frameHeight, start: duration, duration: delay,
        disposal: flags & 1 ? 2 : 0, blend: (flags & 2) === 0, transparent: false, transparentIndex: 0,
        image: alpha ? Buffer.concat([alpha, image]) : image,
      })
      duration += delay
      count++
    }
  }
  if (!animationFlag) {
    if (anim || count) invalid()
    return null
  }
  if (!anim || count === 0 || !Number.isSafeInteger(duration)) invalid()
  if (icc && (icc.length === 0 || icc.length > MAX_ICC_BYTES)) invalid()
  return { kind: 'webp', width, height, frames, count, duration, transparent: true, icc }
}

function webpChunk(tag: string, payload: Buffer): Buffer {
  const result = Buffer.alloc(8 + payload.length + (payload.length & 1))
  result.write(tag, 0, 4, 'ascii')
  result.writeUInt32LE(payload.length, 4)
  payload.copy(result, 8)
  return result
}

function frameInput(animation: Animation, frame: DeltaFrame): Buffer {
  if (animation.kind === 'gif') {
    const header = Buffer.from(animation.gifHeader!)
    header.writeUInt16LE(frame.width, 6)
    header.writeUInt16LE(frame.height, 8)
    const gce = Buffer.from([0x21, 0xf9, 4, frame.transparent ? 1 : 0, 0, 0, frame.transparentIndex, 0])
    const descriptor = Buffer.from(frame.image.subarray(0, 10))
    descriptor.writeUInt16LE(0, 1)
    descriptor.writeUInt16LE(0, 3)
    return Buffer.concat([header, animation.gifPalette!, gce, descriptor, frame.image.subarray(10), Buffer.from([0x3b])])
  }

  // Repackage only this frame, never an ANMF stack. Do not attach the global
  // ICC here: WebP blends in source colour space, before ICC conversion.
  // VP8X is needed for an ALPH chunk; VP8L can use simple WebP.
  const hasAlphaChunk = frame.image.toString('ascii', 0, 4) === 'ALPH'
  const parts: Buffer[] = [Buffer.from('WEBP')]
  if (hasAlphaChunk) {
    const vp8x = Buffer.alloc(10)
    vp8x[0] = 0x10
    vp8x.writeUIntLE(frame.width - 1, 4, 3)
    vp8x.writeUIntLE(frame.height - 1, 7, 3)
    parts.push(webpChunk('VP8X', vp8x))
  }
  parts.push(frame.image)
  const body = Buffer.concat(parts)
  const header = Buffer.alloc(8)
  header.write('RIFF', 0, 4, 'ascii')
  header.writeUInt32LE(body.length, 4)
  return Buffer.concat([header, body])
}

async function paint(canvas: Buffer, canvasWidth: number, frame: DeltaFrame, pixels: Buffer,
  kind: Animation['kind'], signal: AbortSignal): Promise<void> {
  for (let y = 0; y < frame.height; y++) {
    let dst = ((frame.y + y) * canvasWidth + frame.x) * 4
    let src = y * frame.width * 4
    const end = src + frame.width * 4
    for (; src < end; src += 4, dst += 4) {
      // A maliciously wide, one-row image must not monopolize the event loop.
      if ((src & 0x3ffff) === 0) { checkAbort(signal); await yieldToEventLoop() }
      const a = pixels[src + 3]
      if (kind === 'webp' && !frame.blend) {
        canvas[dst] = pixels[src]; canvas[dst + 1] = pixels[src + 1]
        canvas[dst + 2] = pixels[src + 2]; canvas[dst + 3] = a
      } else if (a === 255) {
        canvas[dst] = pixels[src]; canvas[dst + 1] = pixels[src + 1]
        canvas[dst + 2] = pixels[src + 2]; canvas[dst + 3] = 255
      } else if (a !== 0) {
        // Straight-alpha source-over, with the same integer weighting used by
        // libwebp's animation decoder (no gamma-space or premultiplied leak).
        const destAlpha = Math.floor(canvas[dst + 3] * (255 - a) / 255)
        const outAlpha = a + destAlpha
        for (let channel = 0; channel < 3; channel++) {
          canvas[dst + channel] = Math.floor((pixels[src + channel] * a + canvas[dst + channel] * destAlpha) / outAlpha)
        }
        canvas[dst + 3] = outAlpha
      }
    }
  }
}

async function rectangle(canvas: Buffer, canvasWidth: number, frame: DeltaFrame, signal: AbortSignal): Promise<Buffer> {
  const rowBytes = frame.width * 4
  if (frame.width === canvasWidth) {
    const at = frame.y * rowBytes
    return Buffer.from(canvas.subarray(at, at + rowBytes * frame.height))
  }
  const saved = Buffer.allocUnsafe(rowBytes * frame.height)
  for (let y = 0; y < frame.height; y++) {
    if ((y & 0x3fff) === 0) { checkAbort(signal); await yieldToEventLoop() }
    canvas.copy(saved, y * rowBytes, ((frame.y + y) * canvasWidth + frame.x) * 4,
      ((frame.y + y) * canvasWidth + frame.x) * 4 + rowBytes)
  }
  return saved
}

async function dispose(canvas: Buffer, canvasWidth: number, frame: DeltaFrame, saved: Buffer | undefined,
  animation: Animation, signal: AbortSignal): Promise<void> {
  if (frame.disposal !== 2 && frame.disposal !== 3) return
  const rowBytes = frame.width * 4
  const color = animation.kind === 'gif' && !frame.transparent ? animation.background! : Buffer.alloc(4)
  if (frame.width === canvasWidth) {
    const at = frame.y * rowBytes
    const end = at + frame.height * rowBytes
    if (frame.disposal === 2) canvas.fill(color, at, end)
    else saved!.copy(canvas, at)
    return
  }
  const fill = frame.disposal === 2
    ? Buffer.alloc(rowBytes, color)
    : undefined
  for (let y = 0; y < frame.height; y++) {
    if ((y & 0x3fff) === 0) { checkAbort(signal); await yieldToEventLoop() }
    const at = ((frame.y + y) * canvasWidth + frame.x) * 4
    if (fill) fill.copy(canvas, at)
    else saved!.copy(canvas, at, y * rowBytes, (y + 1) * rowBytes)
  }
}

async function iccPngChunk(icc: Buffer): Promise<Buffer> {
  const payload = Buffer.concat([Buffer.from('ICC\0\0'), await deflateAsync(icc)])
  const result = Buffer.alloc(12 + payload.length)
  result.writeUInt32BE(payload.length, 0)
  result.write('iCCP', 4, 4, 'ascii')
  payload.copy(result, 8)
  result.writeUInt32BE(crc32(result.subarray(4, 8 + payload.length)), 8 + payload.length)
  return result
}

async function convertIcc(canvas: Buffer, width: number, height: number, profile: Buffer,
  signal: AbortSignal, stopAt: number): Promise<Buffer> {
  // The Sharp raw-input API has no embedded profile. Tag bounded lossless
  // tiles instead, convert each to sRGB, and reassemble before resampling.
  // ICC transforms are per-pixel; no tile can allocate an entire extra
  // encoded full-resolution canvas. Every tile decode is charged below.
  const output = Buffer.allocUnsafe(canvas.length)
  const tileWidth = Math.min(width, MAX_ICC_TILE_PIXELS)
  const tileHeight = Math.max(1, Math.floor(MAX_ICC_TILE_PIXELS / tileWidth))
  for (let y = 0; y < height; y += tileHeight) {
    const h = Math.min(tileHeight, height - y)
    for (let x = 0; x < width; x += tileWidth) {
      checkAbort(signal)
      if (performance.now() >= stopAt) throw new Error('Animation budget')
      const w = Math.min(tileWidth, width - x)
      const rowBytes = w * 4
      let tile: Buffer
      if (w === width) {
        tile = canvas.subarray(y * width * 4, (y + h) * width * 4)
      } else {
        tile = Buffer.allocUnsafe(rowBytes * h)
        for (let row = 0; row < h; row++) {
          const at = ((y + row) * width + x) * 4
          canvas.copy(tile, row * rowBytes, at, at + rowBytes)
        }
      }
      const png = await sharp(tile, { raw: { width: w, height: h, channels: 4 }, limitInputPixels: MAX_ICC_TILE_PIXELS })
        .png({ compressionLevel: 1 }).timeout({ seconds: SHARP_TIMEOUT_SECONDS }).toBuffer()
      checkAbort(signal)
      const tagged = Buffer.concat([png.subarray(0, 33), profile, png.subarray(33)])
      const { data, info } = await sharp(tagged, { limitInputPixels: MAX_ICC_TILE_PIXELS })
        .toColourspace('srgb').ensureAlpha().raw().timeout({ seconds: SHARP_TIMEOUT_SECONDS })
        .toBuffer({ resolveWithObject: true })
      checkAbort(signal)
      if (info.width !== w || info.height !== h || info.channels !== 4 || data.length !== rowBytes * h) invalid()
      if (w === width) data.copy(output, y * width * 4)
      else for (let row = 0; row < h; row++) data.copy(output, ((y + row) * width + x) * 4,
        row * rowBytes, (row + 1) * rowBytes)
    }
  }
  return output
}

async function candidate(canvas: Buffer, animation: Animation, frame: DeltaFrame, profile: Buffer | undefined,
  signal: AbortSignal, stopAt: number, edge: number): Promise<Frame> {
  const pixels = profile ? await convertIcc(canvas, animation.width, animation.height, profile, signal, stopAt) : canvas
  let pipeline = sharp(pixels, { raw: { width: animation.width, height: animation.height, channels: 4 },
    limitInputPixels: MAX_INPUT_PIXELS })
  // Sharp applies flip/flop before rotation. EXIF 5 and 7 are the two
  // transpositions; orientation is applied to the logical canvas, not deltas.
  switch (animation.orientation) {
    case 2: pipeline = pipeline.flop(); break
    case 3: pipeline = pipeline.rotate(180); break
    case 4: pipeline = pipeline.flip(); break
    case 5: pipeline = pipeline.flip().rotate(90); break
    case 6: pipeline = pipeline.rotate(90); break
    case 7: pipeline = pipeline.flop().rotate(90); break
    case 8: pipeline = pipeline.rotate(270); break
  }
  const { data, info } = await pipeline.resize(edge, edge, { fit: 'inside', withoutEnlargement: true })
    .toColourspace('srgb').ensureAlpha().raw().timeout({ seconds: SHARP_TIMEOUT_SECONDS })
    .toBuffer({ resolveWithObject: true })
  if (info.channels !== 4 || info.width > edge || info.height > edge || data.length !== info.width * info.height * 4) invalid()
  return { rgba: data, width: info.width, height: info.height, time: frame.start / animation.duration }
}

/** Decode one logical GIF/WebP cycle in order. An empty result means a still. */
export type AnimationOptions = { edge: 384 | 1536; requireComplete: boolean }
export async function animationFrames(input: Buffer, mime: string, signal: AbortSignal, options?: AnimationOptions): Promise<Frame[]> {
  checkAbort(signal)
  mime = mime.toLowerCase()
  if (mime === 'image/png' || mime === 'image/avif') return sequenceFrames(input, mime, signal)
  if (mime !== 'image/gif' && mime !== 'image/webp') return []
  if (input.length > maxImageBytes) invalid()
  const stopAt = performance.now() + SAMPLING_TIME_MS
  const animation = mime === 'image/gif' ? await parseGif(input, signal) : await parseWebp(input, signal)
  checkAbort(signal)
  if (!animation || animation.count === 1) return []
  if (animation.kind === 'webp') {
    // Metadata only, with a single page. Rotation is applied after composition.
    const metadata = await sharp(input, { pages: 1, limitInputPixels: MAX_INPUT_PIXELS }).metadata()
    checkAbort(signal)
    animation.orientation = metadata.orientation
  }
  const profile = animation.icc ? await iccPngChunk(animation.icc) : undefined
  checkAbort(signal)

  // Charge a full logical canvas for each decoded frame, which bounds both
  // native decoding and compositing work even for tiny delta rectangles.
  const canvasPixels = animation.width * animation.height
  const pixelUnits = Math.floor(maxDecodedPixels / canvasPixels)
  // Keep room for conversion of at least two candidates when a profile is
  // present. Ordinary images reserve up to six for better temporal coverage.
  const reserve = profile ? Math.min(6, Math.max(2, Math.floor(pixelUnits / 10))) : 0
  const reachable = Math.min(animation.frames.length, maxAnimationFrames,
    pixelUnits - reserve)
  if (!reachable) invalid()
  let wanted = new Set(planTimeline(animation.frames, animation.duration, reachable))
  if (profile && wanted.size > pixelUnits - reachable) {
    // Preserve the beginning and the furthest reachable target, then spread
    // the remaining choices between them without charging extra decodes.
    const choices = [...wanted].sort((a, b) => a - b)
    const count = pixelUnits - reachable
    wanted = new Set(Array.from({ length: count }, (_, i) =>
      choices[count === 1 ? 0 : Math.round(i * (choices.length - 1) / (count - 1))]))
  }
  const lastWanted = Math.max(...wanted)
  const base = animation.kind === 'gif' && !animation.transparent
    ? Buffer.from([0, 0, 0, 255]) : Buffer.alloc(4)
  const canvas = Buffer.alloc(animation.width * animation.height * 4, base)
  const result: Frame[] = []
  for (let i = 0; i <= lastWanted; i++) {
    checkAbort(signal)
    if (performance.now() >= stopAt) {
      if (options?.requireComplete) invalid()
      break
    }
    const frame = animation.frames[i]
    try {
      const { data, info } = await sharp(frameInput(animation, frame), {
        pages: 1, limitInputPixels: MAX_INPUT_PIXELS, failOn: 'warning', sequentialRead: true,
      }).toColourspace('srgb').ensureAlpha().raw().timeout({ seconds: SHARP_TIMEOUT_SECONDS })
        .toBuffer({ resolveWithObject: true })
      checkAbort(signal)
      if (info.width !== frame.width || info.height !== frame.height || info.channels !== 4 ||
          data.length !== frame.width * frame.height * 4) invalid()
      const saved = frame.disposal === 3 && i < lastWanted ? await rectangle(canvas, animation.width, frame, signal) : undefined
      await paint(canvas, animation.width, frame, data, animation.kind, signal)
      checkAbort(signal)
      if (wanted.has(i)) {
        // Resize directly from the composited canvas, without a second cycle.
        result.push(await candidate(canvas, animation, frame, profile, signal, stopAt,
          options?.edge === 1536 ? 1536 : previewEdge))
        checkAbort(signal)
      }
      if (i < lastWanted) await dispose(canvas, animation.width, frame, saved, animation, signal)
    } catch (error) {
      checkAbort(signal)
      // A decoded opening remains useful if a later compressed delta fails or
      // times out. With no valid candidate, fail rather than inventing one.
      if (!result.length || options?.requireComplete) throw error
      break
    }
  }
  checkAbort(signal)
  if (!result.length) invalid()
  return result
}
