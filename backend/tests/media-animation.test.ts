import { test } from 'bun:test'
import { animationDelaysMs } from '../src/modules/media-frames/animation-timing.js'
import assert from 'node:assert/strict'
import sharp from 'sharp'
import { animationFrames } from '../src/modules/media-frames/animation.js'

const signal = () => new AbortController().signal
const u24 = (value: number) => {
  const b = Buffer.alloc(3)
  b.writeUIntLE(value, 0, 3)
  return b
}

function chunk(tag: string, payload: Buffer): Buffer {
  const b = Buffer.alloc(8 + payload.length + (payload.length & 1))
  b.write(tag, 0, 4, 'ascii')
  b.writeUInt32LE(payload.length, 4)
  payload.copy(b, 8)
  return b
}

function riff(chunks: Buffer[]): Buffer {
  const body = Buffer.concat([Buffer.from('WEBP'), ...chunks])
  const header = Buffer.alloc(8)
  header.write('RIFF', 0, 4, 'ascii')
  header.writeUInt32LE(body.length, 4)
  return Buffer.concat([header, body])
}

function riffChunks(input: Buffer): Buffer[] {
  const result: Buffer[] = []
  let at = 12
  while (at < input.length) {
    const length = input.readUInt32LE(at + 4)
    const next = at + 8 + length + (length & 1)
    result.push(input.subarray(at, next))
    at = next
  }
  assert.equal(at, input.length)
  return result
}

type GifPart = {
  x: number; y: number; width: number; height: number; pixels: number[]
  delay: number; disposal?: number; transparent?: number; localPalette?: number[]; interlaced?: boolean
}

// A tiny deterministic GIF writer. A clear code before each pixel keeps all
// codes three bits wide, independent of LZW dictionary growth.
function gif(width: number, height: number, parts: GifPart[], background = 3): Buffer {
  const palette = [0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255]
  const header = Buffer.from([...Buffer.from('GIF89a'), width, 0, height, 0, 0x81, background, 0, ...palette])
  const frames = parts.map(part => {
    const descriptor = Buffer.alloc(10)
    descriptor[0] = 0x2c
    descriptor.writeUInt16LE(part.x, 1); descriptor.writeUInt16LE(part.y, 3)
    descriptor.writeUInt16LE(part.width, 5); descriptor.writeUInt16LE(part.height, 7)
    descriptor[9] = (part.localPalette ? 0x81 : 0) | (part.interlaced ? 0x40 : 0)
    const control = Buffer.from([0x21, 0xf9, 4, ((part.disposal ?? 0) << 2) |
      (part.transparent === undefined ? 0 : 1), part.delay / 10, 0, part.transparent ?? 0, 0])
    let pixels = part.pixels
    if (part.interlaced) {
      const rows: number[] = []
      for (const [start, step] of [[0, 8], [4, 8], [2, 4], [1, 2]]) {
        for (let y = start; y < part.height; y += step) rows.push(y)
      }
      pixels = rows.flatMap(y => part.pixels.slice(y * part.width, (y + 1) * part.width))
    }
    let bits = 0
    let pending = 0
    const bytes: number[] = []
    for (const code of [...pixels.flatMap(pixel => [4, pixel]), 5]) {
      bits |= code << pending
      pending += 3
      while (pending >= 8) { bytes.push(bits & 255); bits >>= 8; pending -= 8 }
    }
    if (pending) bytes.push(bits)
    const blocks: number[] = [2]
    for (let i = 0; i < bytes.length; i += 255) {
      const data = bytes.slice(i, i + 255)
      blocks.push(data.length, ...data)
    }
    blocks.push(0)
    return Buffer.concat([control, descriptor, Buffer.from(part.localPalette ?? []), Buffer.from(blocks)])
  })
  return Buffer.concat([header, ...frames, Buffer.from([0x3b])])
}

type WebpPart = {
  x: number; y: number; width: number; height: number; rgba: number[] | Buffer
  delay: number; noBlend?: boolean; dispose?: boolean; lossy?: boolean
}

async function webp(width: number, height: number, parts: WebpPart[]): Promise<Buffer> {
  const vp8x = Buffer.alloc(10)
  vp8x[0] = 0x12
  u24(width - 1).copy(vp8x, 4); u24(height - 1).copy(vp8x, 7)
  // Non-transparent background is deliberate: libwebp initializes and clears
  // the animation canvas to transparent, rather than trusting this hint.
  const anim = Buffer.from([13, 29, 47, 191, 0, 0])
  const frames = await Promise.all(parts.map(async part => {
    assert.equal(part.rgba.length, part.width * part.height * 4)
    const source = await sharp(Buffer.from(part.rgba), { raw: { width: part.width, height: part.height, channels: 4 } })
      .webp({ lossless: !part.lossy, quality: 95 }).toBuffer()
    const header = Buffer.concat([u24(part.x / 2), u24(part.y / 2), u24(part.width - 1), u24(part.height - 1),
      u24(part.delay), Buffer.from([(part.noBlend ? 2 : 0) | (part.dispose ? 1 : 0)])])
    const image = riffChunks(source).filter(c => ['ALPH', 'VP8 ', 'VP8L'].includes(c.toString('ascii', 0, 4)))
    return chunk('ANMF', Buffer.concat([header, ...image]))
  }))
  return riff([chunk('VP8X', vp8x), chunk('ANIM', anim), ...frames])
}

function solid(width: number, height: number, rgba: number[]): number[] {
  return Array.from({ length: width * height }, () => rgba).flat()
}

async function reference(input: Buffer): Promise<{ frames: Buffer[]; width: number; height: number }> {
  const meta = await sharp(input, { animated: true }).metadata()
  assert.ok(meta.width && meta.pageHeight && meta.pages)
  const raw = await sharp(input, { animated: true }).toColourspace('srgb').ensureAlpha().raw().toBuffer()
  const size = meta.width * meta.pageHeight * 4
  return { width: meta.width, height: meta.pageHeight,
    frames: Array.from({ length: meta.pages }, (_, i) => raw.subarray(i * size, (i + 1) * size)) }
}

function equalPixels(actual: Buffer, expected: Buffer, tolerance = 0): void {
  assert.equal(actual.length, expected.length)
  for (let i = 0; i < actual.length; i += 4) {
    assert.ok(Math.abs(actual[i + 3] - expected[i + 3]) <= tolerance,
      `alpha at pixel ${i / 4}: ${actual[i + 3]} != ${expected[i + 3]}`)
    // Fully transparent RGB is immaterial (encoders may discard it).
    if (actual[i + 3] === 0 && expected[i + 3] === 0) continue
    for (let channel = 0; channel < 3; channel++) {
      assert.ok(Math.abs(actual[i + channel] - expected[i + channel]) <= tolerance,
        `channel ${channel} at pixel ${i / 4}: ${actual[i + channel]} != ${expected[i + channel]}`)
    }
  }
}

async function matchesReference(input: Buffer, mime: string, starts: number[], total: number, tolerance = 0) {
  const expected = await reference(input)
  const selected = await animationFrames(input, { mime, signal: signal() })
  assert.equal(selected.length, starts.length)
  for (const [index, frame] of selected.entries()) {
    assert.equal(frame.time, starts[index] / total)
    assert.equal(frame.timestampMs, starts[index])
    assert.equal(frame.width, expected.width)
    assert.equal(frame.height, expected.height)
    equalPixels(frame.rgba, expected.frames[index], tolerance)
  }
}

test('GIF composes interlacing, local palettes, transparency, background and previous disposal', async () => {
  const yellowPalette = [0, 0, 0, 255, 255, 0, 0, 255, 255, 255, 0, 255]
  const source = gif(6, 4, [
    { x: 0, y: 0, width: 6, height: 4, pixels: Array(24).fill(0), transparent: 0, delay: 100 },
    { x: 0, y: 0, width: 6, height: 4, pixels: [1, 1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 1,
      1, 2, 3, 3, 2, 1, 1, 1, 1, 1, 1, 1], interlaced: true, delay: 300 },
    { x: 2, y: 0, width: 2, height: 2, pixels: [1, 0, 1, 1], localPalette: yellowPalette,
      transparent: 0, disposal: 3, delay: 200 },
    { x: 0, y: 2, width: 2, height: 2, pixels: [2, 2, 2, 2], disposal: 2, delay: 400 },
    { x: 4, y: 2, width: 2, height: 2, pixels: [3, 3, 3, 3], delay: 500 },
  ])
  assert.deepEqual(await animationDelaysMs('image/gif', source), [100, 300, 200, 400, 500])
  await matchesReference(source, 'image/gif', [0, 100, 400, 600, 1000], 1500)
})

test('GIF without alpha clears disposed rectangles to its global background', async () => {
  const source = gif(4, 4, [
    { x: 0, y: 0, width: 4, height: 4, pixels: Array(16).fill(1), delay: 100 },
    { x: 0, y: 0, width: 2, height: 2, pixels: Array(4).fill(2), disposal: 2, delay: 300 },
    { x: 2, y: 2, width: 2, height: 2, pixels: Array(4).fill(1), delay: 200 },
    { x: 0, y: 2, width: 2, height: 2, pixels: Array(4).fill(2), delay: 400 },
    { x: 2, y: 0, width: 2, height: 2, pixels: Array(4).fill(1), delay: 500 },
  ])
  await matchesReference(source, 'image/gif', [0, 100, 400, 600, 1000], 1500)
})

test('WebP composes alpha blend, source replacement and background disposal', async () => {
  const source = await webp(6, 4, [
    { x: 0, y: 0, width: 6, height: 4, rgba: solid(6, 4, [230, 30, 40, 127]), delay: 100 },
    { x: 2, y: 0, width: 2, height: 2, rgba: [20, 60, 240, 127, 40, 200, 50, 42,
      150, 210, 100, 200, 255, 0, 50, 1], delay: 300 },
    { x: 0, y: 0, width: 2, height: 2, rgba: solid(2, 2, [5, 220, 65, 80]), noBlend: true,
      dispose: true, delay: 200 },
    { x: 4, y: 2, width: 2, height: 2, rgba: solid(2, 2, [255, 255, 80, 200]), delay: 400 },
    { x: 0, y: 2, width: 2, height: 2, rgba: solid(2, 2, [80, 50, 240, 255]), delay: 500 },
  ])
  assert.deepEqual(await animationDelaysMs('image/webp', source), [100, 300, 200, 400, 500])
  await matchesReference(source, 'image/webp', [0, 100, 400, 600, 1000], 1500, 1)
})

test('WebP composites before ICC conversion and emits straight sRGB', async () => {
  const colors = [[200, 80, 50, 160], [60, 200, 150, 128], [100, 100, 180, 100],
    [200, 20, 30, 200], [40, 20, 200, 120]]
  const delays = [100, 300, 200, 400, 500]
  const input = await webp(2, 2, colors.map((color, i) => ({ x: 0, y: 0, width: 2, height: 2,
    rgba: solid(2, 2, color), delay: delays[i] })))
  const profileSource = await sharp({ create: { width: 2, height: 2, channels: 4, background: 'red' } })
    .withIccProfile('p3').webp({ lossless: true }).toBuffer()
  const profile = riffChunks(profileSource).find(c => c.toString('ascii', 0, 4) === 'ICCP')
  assert.ok(profile)
  const chunks = riffChunks(input)
  chunks[0] = Buffer.from(chunks[0])
  chunks[0][8] |= 0x20
  const source = riff([chunks[0], profile, ...chunks.slice(1)])
  assert.equal((await sharp(source).metadata()).hasProfile, true)
  await matchesReference(source, 'image/webp', [0, 100, 400, 600, 1000], 1500, 2)
})

test('small profiled canvases are colour-converted before downscaling', async () => {
  const colors = Array.from({ length: 600 * 4 }, (_, i) => i % 2
    ? [250, 20, 40, 255] : [20, 240, 120, 255]).flat()
  const input = await webp(600, 4, [
    { x: 0, y: 0, width: 600, height: 4, rgba: colors, delay: 100 },
    { x: 2, y: 0, width: 2, height: 2, rgba: solid(2, 2, [40, 20, 230, 128]), delay: 100 },
  ])
  const profileSource = await sharp({ create: { width: 2, height: 2, channels: 4, background: 'red' } })
    .withIccProfile('p3').webp({ lossless: true }).toBuffer()
  const profile = riffChunks(profileSource).find(c => c.toString('ascii', 0, 4) === 'ICCP')!
  const chunks = riffChunks(input)
  chunks[0] = Buffer.from(chunks[0]); chunks[0][8] |= 0x20
  const source = riff([chunks[0], profile, ...chunks.slice(1)])
  const frames = await animationFrames(source, { mime: 'image/webp', signal: signal() })
  assert.equal(frames.length, 2)
  for (const [index, frame] of frames.entries()) {
    const expected = await sharp(source, { page: index, pages: 1 }).toColourspace('srgb')
      .resize(384, 384, { fit: 'inside', withoutEnlargement: true }).ensureAlpha().raw().toBuffer()
    equalPixels(frame.rgba, expected, 2)
  }
})

test('large profiled canvases convert across bounded ICC tile boundaries', async () => {
  const pixels = Buffer.alloc(1200 * 1000 * 4, Buffer.from([220, 45, 80, 180]))
  pixels.fill(Buffer.from([20, 210, 130, 90]), 800 * 1200 * 4)
  const input = await webp(1200, 1000, [
    { x: 0, y: 0, width: 1200, height: 1000, rgba: pixels, delay: 100 },
    { x: 2, y: 998, width: 2, height: 2, rgba: solid(2, 2, [40, 20, 230, 128]), delay: 100 },
  ])
  const profileSource = await sharp({ create: { width: 2, height: 2, channels: 4, background: 'red' } })
    .withIccProfile('p3').webp({ lossless: true }).toBuffer()
  const profile = riffChunks(profileSource).find(c => c.toString('ascii', 0, 4) === 'ICCP')!
  const chunks = riffChunks(input)
  chunks[0] = Buffer.from(chunks[0]); chunks[0][8] |= 0x20
  const source = riff([chunks[0], profile, ...chunks.slice(1)])
  const frames = await animationFrames(source, { mime: 'image/webp', signal: signal() })
  assert.equal(frames.length, 2)
  for (const [index, frame] of frames.entries()) {
    const expected = await sharp(source, { page: index, pages: 1 }).toColourspace('srgb')
      .resize(384, 384, { fit: 'inside', withoutEnlargement: true, fastShrinkOnLoad: false }).ensureAlpha().raw().toBuffer()
    equalPixels(frame.rgba, expected, 2)
  }
})

test('WebP decodes lossy VP8 frames with a separate ALPH chunk', async () => {
  const source = await webp(8, 8, [
    { x: 0, y: 0, width: 8, height: 8, rgba: solid(8, 8, [200, 10, 30, 255]), delay: 100, lossy: true },
    { x: 2, y: 2, width: 4, height: 4, rgba: solid(4, 4, [20, 40, 230, 128]), delay: 300, lossy: true },
    { x: 4, y: 4, width: 4, height: 4, rgba: solid(4, 4, [180, 240, 20, 77]), delay: 200, lossy: true },
    { x: 0, y: 0, width: 4, height: 4, rgba: solid(4, 4, [50, 230, 150, 130]), delay: 400, lossy: true },
    { x: 2, y: 0, width: 2, height: 2, rgba: solid(2, 2, [70, 30, 240, 210]), delay: 500, lossy: true },
  ])
  assert.ok(source.includes(Buffer.from('ALPH')))
  await matchesReference(source, 'image/webp', [0, 100, 400, 600, 1000], 1500, 1)
})

function oriented(pixels: Buffer, width: number, height: number, orientation: number): Buffer {
  const outputWidth = orientation >= 5 ? height : width
  const output = Buffer.alloc(pixels.length)
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    let ox = x
    let oy = y
    if (orientation === 2) ox = width - 1 - x
    if (orientation === 3) { ox = width - 1 - x; oy = height - 1 - y }
    if (orientation === 4) oy = height - 1 - y
    if (orientation === 5) { ox = y; oy = x }
    if (orientation === 6) { ox = height - 1 - y; oy = x }
    if (orientation === 7) { ox = height - 1 - y; oy = width - 1 - x }
    if (orientation === 8) { ox = y; oy = width - 1 - x }
    pixels.copy(output, (oy * outputWidth + ox) * 4, (y * width + x) * 4, (y * width + x + 1) * 4)
  }
  return output
}

test('animated WebP applies all EXIF orientations to the composed canvas', async () => {
  const colors = Array.from({ length: 6 * 4 }, (_, i) => [i * 9, 200 - i * 6, i * 7, 255]).flat()
  const source = await webp(6, 4, [
    { x: 0, y: 0, width: 6, height: 4, rgba: colors, delay: 100 },
    { x: 2, y: 0, width: 2, height: 2, rgba: solid(2, 2, [32, 64, 128, 255]), delay: 100 },
  ])
  const expected = await reference(source)
  for (let orientation = 1; orientation <= 8; orientation++) {
    const exifSource = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'red' } })
      .withMetadata({ orientation }).webp({ lossless: true }).toBuffer()
    const exif = riffChunks(exifSource).find(c => c.toString('ascii', 0, 4) === 'EXIF')
    assert.ok(exif)
    const chunks = riffChunks(source)
    chunks[0] = Buffer.from(chunks[0])
    chunks[0][8] |= 0x08
    const tagged = riff([...chunks, exif])
    assert.equal((await sharp(tagged).metadata()).orientation, orientation)
    const frames = await animationFrames(tagged, { mime: 'image/webp', signal: signal() })
    assert.equal(frames.length, 2)
    assert.deepEqual([frames[0].width, frames[0].height], orientation >= 5 ? [4, 6] : [6, 4])
    equalPixels(frames[0].rgba, oriented(expected.frames[0], 6, 4, orientation))
    equalPixels(frames[1].rgba, oriented(expected.frames[1], 6, 4, orientation))
  }
})

test('animation candidates are downsized without enlargement', async () => {
  const input = await webp(600, 300, [
    { x: 0, y: 0, width: 600, height: 300, rgba: solid(600, 300, [255, 0, 0, 255]), delay: 100 },
    { x: 0, y: 0, width: 2, height: 2, rgba: solid(2, 2, [0, 255, 0, 255]), delay: 100 },
  ])
  const frames = await animationFrames(input, { mime: 'image/webp', signal: signal() })
  assert.equal(frames.length, 2)
  for (const frame of frames) {
    assert.deepEqual([frame.width, frame.height, frame.rgba.length], [384, 192, 384 * 192 * 4])
  }
})

test('static GIF/WebP use the existing still path; unsupported MIME is never parsed', async () => {
  for (const format of ['gif', 'webp'] as const) {
    const input = await sharp({ create: { width: 3, height: 2, channels: 4, background: 'red' } })
      .toFormat(format).toBuffer()
    assert.deepEqual(await animationFrames(input, { mime: `image/${format}`, signal: signal() }), [])
  }
  assert.deepEqual(await animationFrames(Buffer.from('not an image'), { mime: 'image/jpeg', signal: signal() }), [])
  assert.deepEqual(await animationFrames(Buffer.from('not an image'), { mime: 'image/apng', signal: signal() }), [])
  await assert.rejects(animationFrames(Buffer.from('not a gif'), { mime: 'image/gif', signal: signal() }))
  await assert.rejects(animationFrames(Buffer.from('not webp'), { mime: 'image/webp', signal: signal() }))
})

test('PNG and AVIF are dispatched to the timed-sequence implementation', async () => {
  for (const format of ['png', 'avif'] as const) {
    const source = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'red' } })
      .toFormat(format).toBuffer()
    assert.deepEqual(await animationFrames(source, { mime: `image/${format}`, signal: signal() }), [])
    // A dedicated parser must reject the wrong container, not merely ignore it.
    await assert.rejects(animationFrames(Buffer.from('not the container'), { mime: `image/${format}`, signal: signal() }))
  }
})

test('zero GIF delay becomes 100ms while valid short delays remain unchanged', async () => {
  const source = gif(1, 1, [
    { x: 0, y: 0, width: 1, height: 1, pixels: [1], delay: 0 },
    { x: 0, y: 0, width: 1, height: 1, pixels: [2], delay: 10 },
    { x: 0, y: 0, width: 1, height: 1, pixels: [3], delay: 100 },
  ])
  const frames = await animationFrames(source, { mime: 'image/gif', signal: signal() })
  assert.deepEqual(frames.map(f => f.time), [0, 100 / 210, 110 / 210])
  assert.deepEqual(frames.map(f => f.timestampMs), [0, 100, 110])
})

test('frame budget still samples the reachable prefix and preserves actual timeline times', async () => {
  const source = gif(1, 1, Array.from({ length: 300 }, (_, i) => ({
    x: 0, y: 0, width: 1, height: 1, pixels: [1 + i % 3], delay: 100,
  })))
  const frames = await animationFrames(source, { mime: 'image/gif', signal: signal() })
  assert.ok(frames.length >= 5 && frames.length <= 8)
  assert.equal(frames[0].time, 0)
  assert.equal(frames[0].timestampMs, 0)
  assert.ok(frames.at(-1)!.time >= 0.7 && frames.at(-1)!.time < 0.8)
  for (const frame of frames) assert.equal(frame.time * 300, Math.round(frame.time * 300))
  for (const frame of frames) assert.equal(frame.timestampMs, Math.round(frame.time * 300) * 100)
})

test('rejects malformed animation and canvas bounds and honors cancellation', async () => {
  const source = gif(2, 2, [
    { x: 0, y: 0, width: 2, height: 2, pixels: [1, 1, 1, 1], delay: 100 },
    { x: 0, y: 0, width: 2, height: 2, pixels: [2, 2, 2, 2], delay: 100 },
  ])
  await assert.rejects(animationFrames(source.subarray(0, source.length - 1), { mime: 'image/gif', signal: signal() }))
  const huge = Buffer.from(source)
  huge.writeUInt16LE(65535, 6); huge.writeUInt16LE(65535, 8)
  await assert.rejects(animationFrames(huge, { mime: 'image/gif', signal: signal() }))
  const aborted = new AbortController()
  aborted.abort()
  await assert.rejects(animationFrames(source, { mime: 'image/gif', signal: aborted.signal }))
  const during = new AbortController()
  setImmediate(() => during.abort())
  await assert.rejects(animationFrames(source, { mime: 'image/gif', signal: during.signal }))
})

test('rejects WebP animation markers and frame rectangles that contradict the container', async () => {
  const input = await webp(4, 4, [
    { x: 0, y: 0, width: 4, height: 4, rgba: solid(4, 4, [1, 2, 3, 255]), delay: 100 },
    { x: 2, y: 2, width: 2, height: 2, rgba: solid(2, 2, [3, 4, 5, 255]), delay: 100 },
  ])
  const chunks = riffChunks(input)
  const noFlag = chunks.map(Buffer.from)
  noFlag[0][8] &= ~2
  await assert.rejects(animationFrames(riff(noFlag), { mime: 'image/webp', signal: signal() }))
  const overflow = chunks.map(Buffer.from)
  const last = [...overflow].reverse().find(c => c.toString('ascii', 0, 4) === 'ANMF')!
  u24(2).copy(last, 8) // x=4 after the mandated factor of two, outside the canvas
  await assert.rejects(animationFrames(riff(overflow), { mime: 'image/webp', signal: signal() }))
  await assert.rejects(animationFrames(input.subarray(0, input.length - 1), { mime: 'image/webp', signal: signal() }))
})

test('a corrupt later compressed GIF frame retains the valid opening candidate', async () => {
  const source = gif(2, 2, [
    { x: 0, y: 0, width: 2, height: 2, pixels: [1, 1, 1, 1], delay: 100 },
    { x: 0, y: 0, width: 2, height: 2, pixels: [2, 2, 2, 2], delay: 100 },
  ])
  const damaged = Buffer.from(source)
  const secondControl = damaged.indexOf(Buffer.from([0x21, 0xf9]), damaged.indexOf(Buffer.from([0x21, 0xf9])) + 2)
  const secondLzwData = secondControl + 8 + 10 + 2
  damaged.fill(0xff, secondLzwData, damaged.length - 2)
  const frames = await animationFrames(damaged, { mime: 'image/gif', signal: signal() })
  assert.equal(frames.length, 1)
  assert.equal(frames[0].time, 0)
  assert.deepEqual([...frames[0].rgba.subarray(0, 4)], [255, 0, 0, 255])
})
