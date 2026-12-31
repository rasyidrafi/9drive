import { test } from 'bun:test'
import assert from 'node:assert/strict'
import sharp from 'sharp'
import { animationFrames } from '../src/modules/media-frames/animation.js'
import { limitAdaptiveTargets, planAdaptiveTargets } from '../src/modules/media-frames/timeline.js'

type GifPart = { x: number; y: number; width: number; height: number; pixels: number[]; delay: number; disposal?: number }

function gif(width: number, height: number, parts: GifPart[]): Buffer {
  const palette = [0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255]
  const header = Buffer.from([...Buffer.from('GIF89a'), width, 0, height, 0, 0x81, 3, 0, ...palette])
  const frames = parts.map(part => {
    const control = Buffer.from([0x21, 0xf9, 4, (part.disposal ?? 0) << 2, part.delay / 10, 0, 0, 0])
    const descriptor = Buffer.alloc(10)
    descriptor[0] = 0x2c
    descriptor.writeUInt16LE(part.x, 1)
    descriptor.writeUInt16LE(part.y, 3)
    descriptor.writeUInt16LE(part.width, 5)
    descriptor.writeUInt16LE(part.height, 7)
    let bits = 0
    let pending = 0
    const bytes: number[] = []
    for (const code of [...part.pixels.flatMap(pixel => [4, pixel]), 5]) {
      bits |= code << pending
      pending += 3
      while (pending >= 8) { bytes.push(bits & 255); bits >>= 8; pending -= 8 }
    }
    if (pending) bytes.push(bits)
    const blocks: number[] = [2]
    for (let index = 0; index < bytes.length; index += 255) {
      const data = bytes.slice(index, index + 255)
      blocks.push(data.length, ...data)
    }
    blocks.push(0)
    return Buffer.concat([control, descriptor, Buffer.from(blocks)])
  })
  return Buffer.concat([header, ...frames, Buffer.from([0x3b])])
}

const animationOptions = (onReachableDisplays?: (count: number) => void) => ({
  edge: 384 as const,
  requireComplete: false,
  adaptiveFace: true,
  onReachableDisplays,
})

test('adaptive timeline anchors span the full duration at spaced targets', () => {
  const frames = Array.from({ length: 30 }, (_, index) => ({ start: index * 100, duration: 100 }))
  const full = planAdaptiveTargets({ frames })
  assert.deepEqual(full.anchors, [0, 2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 22, 24, 26, 28, 29])
  assert.equal(full.duration, 3000)

  const short = planAdaptiveTargets({ frames: frames.slice(0, 4) })
  assert.deepEqual(short.anchors, [0, 1, 2, 3])
  assert.equal(short.duration, 400)
  assert.deepEqual(limitAdaptiveTargets(full.anchors, 2), [0, 29])
  assert.deepEqual(limitAdaptiveTargets(full.anchors, 4), [0, 10, 20, 29])
})

test('adaptive sampling returns each short display and reports its reachable count', async () => {
  const delays = [100, 300, 50, 100, 250, 200]
  const input = gif(3, 3, delays.map((delay, index) => ({ x: 0, y: 0, width: 3, height: 3,
    pixels: Array(9).fill(index % 4), delay })))
  let reachable = 0
  const frames = await animationFrames(input, { mime: 'image/gif', signal: new AbortController().signal,
    options: animationOptions(count => { reachable = count }) })
  const starts = delays.map((_delay, index) => delays.slice(0, index).reduce((sum, value) => sum + value, 0))
  const duration = delays.reduce((sum, value) => sum + value, 0)
  assert.equal(reachable, delays.length)
  assert.deepEqual(frames.map(frame => frame.timestampMs), starts)
  assert.deepEqual(frames.map(frame => frame.time), starts.map(start => start / duration))
})

test('adaptive change ranking keeps local changes, exact holds and the final display', async () => {
  const parts: GifPart[] = [{ x: 0, y: 0, width: 3, height: 3, pixels: Array(9).fill(3), delay: 100 }]
  for (const pixel of [1, 2, 1, 1, 2, 1, ...Array(11).fill(1)]) {
    parts.push({ x: 2, y: 2, width: 1, height: 1, pixels: [pixel], delay: 100 })
  }
  let reachable = 0
  const frames = await animationFrames(gif(3, 3, parts), { mime: 'image/gif', signal: new AbortController().signal,
    options: animationOptions(count => { reachable = count }) })
  const expectedIndices = [0, 1, 2, 3, 4, 6, 7, 8, 9, 10, 12, 13, 14, 15, 16, 17]
  assert.equal(reachable, 18)
  assert.deepEqual(frames.map(frame => frame.timestampMs), expectedIndices.map(index => index * 100))
  assert.deepEqual([...frames[2]!.rgba.subarray(32, 36)], [0, 255, 0, 255])
  assert.deepEqual([...frames[3]!.rgba.subarray(32, 36)], [255, 0, 0, 255])
  assert.deepEqual([...frames.at(-1)!.rgba.subarray(32, 36)], [255, 0, 0, 255])
})

test('adaptive GIF composition applies restore-previous and background disposal', async () => {
  const parts: GifPart[] = [
    { x: 0, y: 0, width: 8, height: 8, pixels: Array(64).fill(3), delay: 100 },
    { x: 2, y: 2, width: 1, height: 1, pixels: [1], delay: 100, disposal: 3 },
    { x: 7, y: 7, width: 1, height: 1, pixels: [2], delay: 100, disposal: 2 },
    ...Array.from({ length: 11 }, () => ({ x: 0, y: 0, width: 1, height: 1, pixels: [3], delay: 100 })),
  ]
  const frames = await animationFrames(gif(8, 8, parts), { mime: 'image/gif',
    signal: new AbortController().signal, options: animationOptions() })
  const restored = frames.find(frame => frame.timestampMs === 200)
  const backgroundCleared = frames.find(frame => frame.timestampMs === 300)
  assert.ok(restored)
  assert.ok(backgroundCleared)
  assert.deepEqual([...restored.rgba.subarray((2 * 8 + 2) * 4, (2 * 8 + 3) * 4)], [0, 0, 255, 255])
  assert.deepEqual([...restored.rgba.subarray((7 * 8 + 7) * 4, (7 * 8 + 8) * 4)], [0, 255, 0, 255])
  assert.deepEqual([...backgroundCleared.rgba.subarray((7 * 8 + 7) * 4, (7 * 8 + 8) * 4)], [0, 0, 255, 255])
})

test('adaptive timestamps normalize over the full parsed duration', async () => {
  const parts = Array.from({ length: 300 }, () => ({ x: 0, y: 0, width: 1, height: 1,
    pixels: [3], delay: 100 }))
  let reachable = 0
  const frames = await animationFrames(gif(1, 1, parts), { mime: 'image/gif', signal: new AbortController().signal,
    options: animationOptions(count => { reachable = count }) })
  assert.equal(reachable, 300)
  assert.equal(frames.at(-1)?.timestampMs, 29_900)
  assert.equal(frames.at(-1)?.time, 29_900 / 30_000)
})

test('adaptive decoding does not return a partial timeline for a corrupt delta', async () => {
  const input = gif(3, 3, Array.from({ length: 14 }, (_unused, index) => ({ x: 0, y: 0, width: 3, height: 3,
    pixels: Array(9).fill(index % 4), delay: 100 })))
  const damaged = Buffer.from(input)
  const firstControl = damaged.indexOf(Buffer.from([0x21, 0xf9]))
  const secondControl = damaged.indexOf(Buffer.from([0x21, 0xf9]), firstControl + 2)
  const compressedStart = secondControl + 8 + 10 + 2
  const compressedLength = damaged[compressedStart - 1] ?? 0
  damaged.fill(0xff, compressedStart, compressedStart + compressedLength)
  await assert.rejects(animationFrames(damaged, { mime: 'image/gif', signal: new AbortController().signal,
    options: animationOptions() }))
})

type WebpPart = { x: number; y: number; width: number; height: number; rgba: number[]; delay: number;
  noBlend?: boolean; dispose?: boolean }

const u24 = (value: number) => {
  const result = Buffer.alloc(3)
  result.writeUIntLE(value, 0, 3)
  return result
}

function webpChunk(tag: string, payload: Buffer): Buffer {
  const result = Buffer.alloc(8 + payload.length + (payload.length & 1))
  result.write(tag, 0, 4, 'ascii')
  result.writeUInt32LE(payload.length, 4)
  payload.copy(result, 8)
  return result
}

function webpChunks(input: Buffer): Buffer[] {
  const result: Buffer[] = []
  for (let at = 12; at < input.length;) {
    const length = input.readUInt32LE(at + 4)
    const next = at + 8 + length + (length & 1)
    result.push(input.subarray(at, next))
    at = next
  }
  return result
}

async function animatedWebp(parts: WebpPart[]): Promise<Buffer> {
  const extended = Buffer.alloc(10)
  extended[0] = 0x12
  u24(3).copy(extended, 4)
  u24(3).copy(extended, 7)
  const animation = Buffer.from([0, 0, 0, 0, 0, 0])
  const frames = await Promise.all(parts.map(async part => {
    const image = await sharp(Buffer.from(part.rgba), { raw: { width: part.width, height: part.height, channels: 4 } })
      .webp({ lossless: true }).toBuffer()
    const chunks = webpChunks(image).filter(chunk => ['ALPH', 'VP8 ', 'VP8L'].includes(chunk.toString('ascii', 0, 4)))
    const header = Buffer.concat([u24(part.x / 2), u24(part.y / 2), u24(part.width - 1),
      u24(part.height - 1), u24(part.delay), Buffer.from([(part.noBlend ? 2 : 0) | (part.dispose ? 1 : 0)])])
    return webpChunk('ANMF', Buffer.concat([header, ...chunks]))
  }))
  const body = Buffer.concat([Buffer.from('WEBP'), webpChunk('VP8X', extended), webpChunk('ANIM', animation), ...frames])
  const header = Buffer.alloc(8)
  header.write('RIFF', 0, 4, 'ascii')
  header.writeUInt32LE(body.length, 4)
  return Buffer.concat([header, body])
}

test('adaptive WebP snapshots blended displays before disposal and subsequent painting', async () => {
  const parts: WebpPart[] = [
    { x: 0, y: 0, width: 4, height: 4, rgba: Array(16).fill([255, 0, 0, 255]).flat(), delay: 100 },
    { x: 0, y: 0, width: 2, height: 2, rgba: Array(4).fill([0, 0, 255, 128]).flat(),
      delay: 100, dispose: true },
    { x: 2, y: 2, width: 2, height: 2, rgba: Array(4).fill([0, 255, 0, 255]).flat(),
      delay: 100, noBlend: true },
    ...Array.from({ length: 10 }, () => ({ x: 0, y: 0, width: 2, height: 2,
      rgba: Array(4).fill([0, 0, 0, 0]).flat(), delay: 100 })),
  ]
  const frames = await animationFrames(await animatedWebp(parts), { mime: 'image/webp',
    signal: new AbortController().signal, options: animationOptions() })
  const firstBlend = frames.find(frame => frame.timestampMs === 100)
  const localChange = frames.find(frame => frame.timestampMs === 200)
  assert.ok(firstBlend)
  assert.ok(localChange)
  assert.deepEqual([...firstBlend.rgba.subarray(0, 4)], [127, 0, 128, 255])
  assert.deepEqual([...localChange.rgba.subarray((2 * 4 + 2) * 4, (2 * 4 + 3) * 4)], [0, 255, 0, 255])
})
