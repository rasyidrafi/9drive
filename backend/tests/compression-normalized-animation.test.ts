import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { bestEffort, localAsset } from '../src/modules/compressor/normalize.js'
import { validateNormalized } from '../src/modules/compression/validate-normalized.js'

for (const frames of [3, 226]) test('normalization verifies every frame of a ' + frames + '-frame WebP', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'normal-animation-'))
  try {
    const width = 128, height = 96
    const pixels = Buffer.alloc(width * height * frames * 4)
    let random = 12345
    for (let i = 0; i < pixels.length; i += 4) {
      const pixel = i / 4
      random = (Math.imul(random, 1664525) + 1013904223) >>> 0
      const value = 40 + (pixel % width) + (random >>> 28)
      pixels[i] = value
      pixels[i + 1] = value
      pixels[i + 2] = value
      pixels[i + 3] = pixel % 17 === 0 ? 100 : 255
    }
    const sourcePath = join(dir, 'source.webp')
    const outputPath = join(dir, 'output.webp')
    const source = await sharp(pixels, { raw: { width, height: height * frames, channels: 4, pageHeight: height } })
      .webp({ lossless: true, loop: 2, delay: Array.from({ length: frames }, (_, index) => (index % 3 + 1) * 100) }).toBuffer()
    await writeFile(sourcePath, source)
    const signal = AbortSignal.timeout(60_000)
    const result = await bestEffort('image')(sourcePath, { output: outputPath, signal })
    assert.deepEqual(result, { normalized: 'image/webp' })
    const output = await readFile(outputPath)
    const after = await sharp(output, { animated: true }).metadata()
    assert.equal(after.pages, frames)
    assert.deepEqual(after.delay, (await sharp(source, { animated: true }).metadata()).delay)
    await validateNormalized({ source: await localAsset(sourcePath, 'image/webp'), output: await localAsset(outputPath, 'image/webp'), expectedHash: createHash('sha256').update(output).digest('hex'), signal })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}, 60_000)

test('normalization encodes and verifies animated GIF', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'normal-gif-'))
  try {
    const width = 128, height = 96, frames = 3
    const pixels = Buffer.alloc(width * height * frames * 3)
    let random = 12345
    for (let offset = 0; offset < pixels.length; offset += 3) {
      random = (Math.imul(random, 1664525) + 1013904223) >>> 0
      const value = 40 + (Math.floor(offset / 3) % width) + (random >>> 28)
      pixels[offset] = value
      pixels[offset + 1] = value
      pixels[offset + 2] = value
    }
    const input = await sharp(pixels, { raw: { width, height: height * frames, channels: 3, pageHeight: height } })
      .gif({ loop: 2, delay: [100, 200, 300], dither: 0 }).toBuffer()
    const sourcePath = join(dir, 'source.gif')
    const outputPath = join(dir, 'output.webp')
    await writeFile(sourcePath, input)
    const signal = AbortSignal.timeout(60_000)
    assert.deepEqual(await bestEffort('image')(sourcePath, { output: outputPath, signal }), { normalized: 'image/webp' })
    const output = await readFile(outputPath)
    await validateNormalized({ source: await localAsset(sourcePath, 'image/gif'), output: await localAsset(outputPath, 'image/webp'), expectedHash: createHash('sha256').update(output).digest('hex'), signal })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

function chunk(name: string, payload: Buffer): Buffer {
  const header = Buffer.alloc(8)
  header.write(name)
  header.writeUInt32LE(payload.length, 4)
  return Buffer.concat([header, payload, Buffer.alloc(payload.length % 2)])
}

test('normalizes and verifies an animation exceeding 64 million pixels', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'normal-large-animation-'))
  try {
    const width = 720, height = 1280, frames = 81
    const pixels = Buffer.alloc(width * height * 3)
    let random = 12345
    for (let offset = 0; offset < pixels.length; offset += 3) {
      random = (Math.imul(random, 1664525) + 1013904223) >>> 0
      const value = 80 + (random >>> 28)
      pixels[offset] = value
      pixels[offset + 1] = value
      pixels[offset + 2] = value
    }
    const still = await sharp(pixels, { raw: { width, height, channels: 3 } }).webp({ lossless: true }).toBuffer()
    const extended = Buffer.alloc(10)
    extended[0] = 2
    extended.writeUIntLE(width - 1, 4, 3)
    extended.writeUIntLE(height - 1, 7, 3)
    const frameHeader = Buffer.alloc(16)
    frameHeader.writeUIntLE(width - 1, 6, 3)
    frameHeader.writeUIntLE(height - 1, 9, 3)
    frameHeader.writeUIntLE(100, 12, 3)
    frameHeader[15] = 2
    const frame = chunk('ANMF', Buffer.concat([frameHeader, still.subarray(12)]))
    const body = Buffer.concat([Buffer.from('WEBP'), chunk('VP8X', extended), chunk('ANIM', Buffer.alloc(6)), ...Array(frames).fill(frame)])
    const header = Buffer.alloc(8)
    header.write('RIFF')
    header.writeUInt32LE(body.length, 4)
    const sourcePath = join(dir, 'source.webp')
    const outputPath = join(dir, 'output.webp')
    await writeFile(sourcePath, Buffer.concat([header, body]))
    const signal = AbortSignal.timeout(240_000)
    assert.deepEqual(await bestEffort('image')(sourcePath, { output: outputPath, signal }), { normalized: 'image/webp' })
    const output = await readFile(outputPath)
    await validateNormalized({ source: await localAsset(sourcePath, 'image/webp'), output: await localAsset(outputPath, 'image/webp'), expectedHash: createHash('sha256').update(output).digest('hex'), signal })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}, 240_000)


test('pixel and frame limits apply before decoding long sequences', async () => {
  const { withinRasterBudget } = await import('../src/modules/compression/raster-budget.js')
  assert.equal(withinRasterBudget(540 * 540, 226), true)
  assert.equal(withinRasterBudget(1, 513), false)
  assert.equal(withinRasterBudget(2_000_000, 226), false)
  assert.equal(withinRasterBudget(64_000_001, 1), false)
})

test('tries a smaller encoding for an already lossy animation and verifies every frame', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'normal-lossy-webp-'))
  try {
    const width = 160, height = 96, frames = 8
    const pixels = Buffer.alloc(width * height * frames * 3)
    let state = 0x13579
    for (let offset = 0; offset < pixels.length; offset += 3) {
      state = (Math.imul(1664525, state) + 1013904223) >>> 0
      pixels.fill((state >>> 26) + 60 + Math.floor(offset / 3) % 100, offset, offset + 3)
    }
    const delay = Array.from({ length: frames }, (_, index) => (index + 1) * 20)
    const input = await sharp(pixels, { raw: { width, height: height * frames, channels: 3, pageHeight: height } })
      .webp({ quality: 64, effort: 6, loop: 3, delay }).toBuffer()
    const sourcePath = join(dir, 'input')
    const outputPath = join(dir, 'output')
    await writeFile(sourcePath, input)
    const signal = AbortSignal.timeout(30_000)
    const source = await localAsset(sourcePath, 'image/webp')
    assert.deepEqual(await bestEffort('image')(sourcePath, { output: outputPath, signal }), { normalized: 'image/webp' })
    const output = await readFile(outputPath)
    assert.ok(output.length * 100 <= input.length * 95)
    const meta = await sharp(output, { animated: true }).metadata()
    assert.equal(meta.loop, 3)
    assert.deepEqual(meta.delay, delay)
    await validateNormalized({ source, output: await localAsset(outputPath, 'image/webp'),
      expectedHash: createHash('sha256').update(output).digest('hex'), signal })
    assert.deepEqual(await readFile(sourcePath), input)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}, 30_000)
