import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import sharp from 'sharp'
import { renderManualFrame } from '../src/modules/renditions/manual-frame.js'
import { manualFrameKind } from '../src/modules/renditions/queue.js'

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
  delay: number; disposal?: number; transparent?: number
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
    descriptor[9] = 0
    const control = Buffer.from([0x21, 0xf9, 4, ((part.disposal ?? 0) << 2) |
      (part.transparent === undefined ? 0 : 1), part.delay / 10, 0, part.transparent ?? 0, 0])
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
    for (let i = 0; i < bytes.length; i += 255) {
      const data = bytes.slice(i, i + 255)
      blocks.push(data.length, ...data)
    }
    blocks.push(0)
    return Buffer.concat([control, descriptor, Buffer.from(blocks)])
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

async function temporary(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'animated-manual-frame-test-'))
  try { await fn(dir) } finally { await rm(dir, { recursive: true, force: true }) }
}

async function centerColor(image: Buffer): Promise<[number, number, number]> {
  const metadata = await sharp(image).metadata()
  assert.equal(metadata.format, 'webp')
  assert.equal(metadata.pages ?? 1, 1, 'still webp')
  const width = metadata.width!, height = metadata.height!
  const raw = await sharp(image).extract({
    left: Math.floor(width / 2), top: Math.floor(height / 2), width: 1, height: 1,
  }).raw().toBuffer()
  return [raw[0], raw[1], raw[2]]
}

function assertDominant([r, g, b]: [number, number, number], channel: 'red' | 'lime' | 'blue'): void {
  const values = { red: r, lime: g, blue: b }
  const others = Object.entries(values).filter(([name]) => name !== channel).map(([, v]) => v)
  assert.ok(values[channel] > 150, `${channel} dominant in rgb(${r},${g},${b})`)
  assert.ok(others.every(v => v < 100), `${channel} dominant in rgb(${r},${g},${b})`)
}

async function pixel(image: Buffer, x: number, y: number): Promise<[number, number, number, number]> {
  const raw = await sharp(image).extract({ left: x, top: y, width: 1, height: 1 }).raw().toBuffer()
  return [raw[0], raw[1], raw[2], raw[3]]
}

test('animated admission covers GIF/WebP by rendition kind and nothing else', () => {
  assert.equal(manualFrameKind({ mimeType: 'image/gif' }), 'animated-image')
  assert.equal(manualFrameKind({ mimeType: 'image/webp' }), 'animated-image')
  assert.equal(manualFrameKind({ mimeType: 'IMAGE/WEBP' }), 'animated-image')
  assert.equal(manualFrameKind({ mimeType: 'video/mp4' }), 'video')
  assert.equal(manualFrameKind({ mimeType: 'image/png' }), undefined)
  assert.equal(manualFrameKind({ mimeType: 'image/jpeg' }), undefined)
  assert.equal(manualFrameKind({ mimeType: 'video/x-matroska' }), 'video')
})

test('GIF selected frame honours variable delays and composites partial frames', async () => {
  await temporary(async dir => {
    // Variable delays: red 100ms, lime 300ms, blue 200ms (600ms cycle).
    // Frame 2 paints only the right half; frame 3 restores-to-previous.
    const source = gif(4, 2, [
      { x: 0, y: 0, width: 4, height: 2, pixels: Array(8).fill(1), delay: 100 },
      { x: 2, y: 0, width: 2, height: 2, pixels: [2, 2, 2, 2], delay: 300 },
      { x: 0, y: 0, width: 2, height: 2, pixels: [3, 3, 3, 3], disposal: 3, delay: 200 },
    ])
    const input = join(dir, 'anim.gif')
    await writeFile(input, source)
    const cases: [number, string][] = [
      [0, 'red'], [99, 'red'], [100, 'red-left-lime-right'], [399, 'red-left-lime-right'],
      [400, 'blue'], [599, 'blue'],
    ]
    for (const [timestampMs, expected] of cases) {
      const { thumbnail, poster } = await renderManualFrame(input, { timestampMs, signal: signal(), mimeType: 'image/gif' })
      assert.ok(Buffer.isBuffer(thumbnail) && Buffer.isBuffer(poster))
      if (expected === 'red-left-lime-right') {
        // Centre pixel (2,1) is inside the lime patch; left half stays red.
        assertDominant(await centerColor(thumbnail), 'lime')
        const [cr, , cb] = [await centerColor(thumbnail)][0]
        assert.ok(cr < 100 && cb < 100)
      } else if (expected === 'blue') {
        // Blue patch covers the left half only; centre (2,1) is still lime.
        assertDominant(await centerColor(thumbnail), 'lime')
        const [bl] = await pixel(thumbnail, 0, 0)
        assert.ok(bl < 100, 'blue patch on the left half')
      } else {
        assertDominant(await centerColor(thumbnail), expected as 'red' | 'lime' | 'blue')
        assertDominant(await centerColor(poster), expected as 'red' | 'lime' | 'blue')
      }
    }
    // Composite check at 250ms: left half stays red, right half is lime.
    const { poster } = await renderManualFrame(input, { timestampMs: 250, signal: signal(), mimeType: 'image/gif' })
    const [leftR, , leftB] = await pixel(poster, 0, 0)
    assert.ok(leftR > 150 && leftB < 100, `left remains red rgb(${leftR},0,${leftB})`)
    const meta = await sharp(poster).metadata()
    const [, rightG] = await pixel(poster, meta.width! - 1, 0)
    assert.ok(rightG > 150, 'right half composited lime')
    await assert.rejects(renderManualFrame(input, { timestampMs: 600, signal: signal(), mimeType: 'image/gif' }), /beyond animation duration/)
    await assert.rejects(renderManualFrame(input, { timestampMs: 12_345, signal: signal(), mimeType: 'image/gif' }), /beyond animation duration/)
  })
})

test('WebP selected frame honours variable delays, blend disposal and still outputs', async () => {
  await temporary(async dir => {
    const source = await webp(6, 4, [
      { x: 0, y: 0, width: 6, height: 4, rgba: solid(6, 4, [230, 30, 40, 255]), delay: 100 },
      { x: 2, y: 0, width: 2, height: 2, rgba: solid(2, 2, [20, 60, 240, 127]), delay: 300 },
      { x: 0, y: 0, width: 2, height: 2, rgba: solid(2, 2, [5, 220, 65, 80]), noBlend: true, dispose: true, delay: 200 },
      { x: 4, y: 2, width: 2, height: 2, rgba: solid(2, 2, [255, 255, 80, 255]), delay: 400 },
    ])
    const input = join(dir, 'anim.webp')
    await writeFile(input, source)
    const filesBefore = await readdir(dir)
    const first = await renderManualFrame(input, { timestampMs: 0, signal: signal(), mimeType: 'image/webp' })
    assertDominant(await centerColor(first.thumbnail), 'red')
    assertDominant(await centerColor(first.poster), 'red')
    // 100..399: semi-transparent blue blended over red on the top-right patch (x=2..3).
    const blended = await renderManualFrame(input, { timestampMs: 250, signal: signal(), mimeType: 'image/webp' })
    const meta = await sharp(blended.poster).metadata()
    assert.equal(meta.pages ?? 1, 1, 'still webp')
    const [br, , bb] = await pixel(blended.poster, 2, 0)
    assert.ok(bb > 100, `blended patch gained blue rgb(${br},0,${bb})`)
    const [or] = await pixel(blended.poster, 0, 0)
    assert.ok(or > 150, 'opening canvas untouched outside the patch')
    // 600..999: replacement patch disposed to transparent; bottom-right patch is yellow.
    const disposed = await renderManualFrame(input, { timestampMs: 700, signal: signal(), mimeType: 'image/webp' })
    const [, , , da] = await pixel(disposed.poster, 0, 0)
    assert.ok(da < 128, 'replacement patch disposed back to transparent')
    const [yr, yg] = await pixel(disposed.poster, meta.width! - 1, meta.height! - 1)
    assert.ok(yr > 150 && yg > 150, 'bottom-right patch yellow')
    await assert.rejects(renderManualFrame(input, { timestampMs: 1_000, signal: signal(), mimeType: 'image/webp' }), /beyond animation duration/)
    assert.deepEqual(await readdir(dir), filesBefore, 'input untouched, no side files')
    assert.ok((await readFile(input)).equals(source))
  })
})

test('animated renderer bounds edges, rejects static and malformed inputs and honours abort', async () => {
  await temporary(async dir => {
    // Oversized edges clamp like the video path (384 thumbnail, 1280 poster).
    const big = await webp(600, 300, [
      { x: 0, y: 0, width: 600, height: 300, rgba: solid(600, 300, [255, 0, 0, 255]), delay: 100 },
      { x: 0, y: 0, width: 2, height: 2, rgba: solid(2, 2, [0, 255, 0, 255]), delay: 100 },
    ])
    const bigPath = join(dir, 'big.webp')
    await writeFile(bigPath, big)
    const { thumbnail, poster } = await renderManualFrame(bigPath, { timestampMs: 150, signal: signal(), mimeType: 'image/webp' })
    const tm = await sharp(thumbnail).metadata()
    const pm = await sharp(poster).metadata()
    assert.deepEqual([tm.width, tm.height], [384, 192])
    assert.deepEqual([pm.width, pm.height], [600, 300], 'poster never enlarges')

    // Static GIF/WebP have no selected frame to extract; they must fail, not
    // silently fall through to the video probe.
    const staticGif = await sharp({ create: { width: 4, height: 2, channels: 4, background: 'red' } })
      .gif().toBuffer()
    const staticGifPath = join(dir, 'static.gif')
    await writeFile(staticGifPath, staticGif)
    await assert.rejects(renderManualFrame(staticGifPath, { timestampMs: 0, signal: signal(), mimeType: 'image/gif' }), /not an animated image/)
    const staticWebp = await sharp({ create: { width: 4, height: 2, channels: 4, background: 'red' } })
      .webp().toBuffer()
    const staticWebpPath = join(dir, 'static.webp')
    await writeFile(staticWebpPath, staticWebp)
    await assert.rejects(renderManualFrame(staticWebpPath, { timestampMs: 0, signal: signal(), mimeType: 'image/webp' }), /not an animated image/)

    // Truncated and garbage containers fail closed.
    const truncated = join(dir, 'truncated.gif')
    await writeFile(truncated, staticGifPath ? Buffer.from('GIF89a') : Buffer.alloc(0))
    await assert.rejects(renderManualFrame(truncated, { timestampMs: 0, signal: signal(), mimeType: 'image/gif' }))
    const garbage = join(dir, 'garbage.webp')
    await writeFile(garbage, Buffer.concat([Buffer.from('RIFF\x04\x00\x00\x00WEBP'), Buffer.from('junk')]))
    await assert.rejects(renderManualFrame(garbage, { timestampMs: 0, signal: signal(), mimeType: 'image/webp' }))

    for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      await assert.rejects(renderManualFrame(bigPath, { timestampMs: bad, signal: signal(), mimeType: 'image/webp' }), /invalid timestamp/)
    }
    const controller = new AbortController()
    controller.abort()
    await assert.rejects(renderManualFrame(bigPath, { timestampMs: 0, signal: controller.signal, mimeType: 'image/webp' }), (error: Error) =>
      error.name === 'AbortError' && /aborted/i.test(error.message))
  })
})
