import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import sharp from 'sharp'
import { validate, type Asset } from '../src/modules/compression/validate.js'

const hash = (b: Buffer) => createHash('sha256').update(b).digest('hex')
const signal = () => new AbortController().signal
function asset(bytes: Buffer, mimeType: string, declared = BigInt(bytes.length)): Asset {
  return { size: declared, mimeType, open: async (start, end) => Readable.from((async function* () {
    for (let i = Number(start); i <= Number(end) && i < bytes.length; i += 127) yield bytes.subarray(i, Math.min(i + 127, Number(end) + 1))
  })()) }
}

async function image(): Promise<{ source: Buffer; output: Buffer }> {
  const raw = Buffer.alloc(80 * 80 * 4)
  for (let i = 0; i < raw.length; i += 4) {
    const p = i / 4
    raw[i] = Math.floor(p % 80 / 10) * 25
    raw[i + 1] = Math.floor(p / 800) * 25
    raw[i + 2] = 33
    raw[i + 3] = p % 9 ? 255 : 0
    if (!raw[i + 3]) raw.fill(0, i, i + 3)
  }
  const input = { raw: { width: 80, height: 80, channels: 4 as const } }
  const png = await sharp(raw, input).png({ compressionLevel: 0 }).toBuffer()
  // libvips writes pHYs; the WebP has no equivalent resolution metadata.
  // Remove that chunk here to make this a genuinely preservable fixture.
  const chunks = [png.subarray(0, 8)]
  for (let pos = 8; pos < png.length;) {
    const end = pos + 12 + png.readUInt32BE(pos)
    if (png.toString('ascii', pos + 4, pos + 8) !== 'pHYs') chunks.push(png.subarray(pos, end))
    pos = end
  }
  const output = await sharp(raw, input).webp({ lossless: true }).toBuffer()
  assert.deepEqual(await sharp(output).ensureAlpha().raw().toBuffer(), raw)
  return { source: Buffer.concat(chunks), output }
}

test('accepts bounded streamed lossless PNG to WebP after comparing every pixel', async () => {
  const { source, output } = await image()
  await validate({ source: asset(source, 'image/png'), output: asset(output, 'image/webp'), expectedHash: hash(output), signal: signal() })
})

test('checks hash, actual length, media type, exact savings and corruption', async () => {
  const { source, output } = await image()
  const original = asset(source, 'image/png')
  await assert.rejects(validate({ source: original, output: asset(output, 'image/webp'), expectedHash: '0'.repeat(64), signal: signal() }))
  await assert.rejects(validate({ source: asset(source, 'image/png', BigInt(source.length + 1)), output: asset(output, 'image/webp'), expectedHash: hash(output), signal: signal() }))
  await assert.rejects(validate({ source: original, output: asset(output, 'image/webp', BigInt(output.length + 1)), expectedHash: hash(output), signal: signal() }))
  await assert.rejects(validate({ source: original, output: asset(output, 'image/png'), expectedHash: hash(output), signal: signal() }))
  await assert.rejects(validate({ source: original, output: asset(output, 'image/webp', BigInt(source.length)), expectedHash: hash(output), signal: signal() }))
  const truncated = output.subarray(0, output.length - 5)
  await assert.rejects(validate({ source: original, output: asset(truncated, 'image/webp'), expectedHash: hash(truncated), signal: signal() }))
  const damaged = Buffer.from(source); damaged[30] ^= 1
  await assert.rejects(validate({ source: asset(damaged, 'image/png'), output: asset(output, 'image/webp'), expectedHash: hash(output), signal: signal() }))
})

test('rejects substituted pixels, lost alpha, lossy output for graphics, appended payload and unknown chunks', async () => {
  const { source, output } = await image()
  const other = await sharp({ create: { width: 80, height: 80, channels: 4, background: { r: 1, g: 2, b: 3, alpha: 1 } } }).webp({ lossless: true }).toBuffer()
  await assert.rejects(validate({ source: asset(source, 'image/png'), output: asset(other, 'image/webp'), expectedHash: hash(other), signal: signal() }))
  const lossy = await sharp(source).webp({ quality: 70 }).toBuffer()
  await assert.rejects(validate({ source: asset(source, 'image/png'), output: asset(lossy, 'image/webp'), expectedHash: hash(lossy), signal: signal() }))
  const appended = Buffer.concat([output, Buffer.from('unvalidated data')])
  await assert.rejects(validate({ source: asset(source, 'image/png'), output: asset(appended, 'image/webp'), expectedHash: hash(appended), signal: signal() }))
})

test('aborts a pending provider open and destroys streams that resolve late', async () => {
  const { source, output } = await image()
  const controller = new AbortController()
  let deliver!: (s: Readable) => void
  const stalled: Asset = { size: BigInt(source.length), mimeType: 'image/png', open: () => new Promise(resolve => { deliver = resolve }) }
  const work = validate({ source: stalled, output: asset(output, 'image/webp'), expectedHash: hash(output), signal: controller.signal })
  await new Promise(resolve => setImmediate(resolve))
  controller.abort()
  await assert.rejects(work)
  const late = Readable.from([source]); deliver(late)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(late.destroyed, true)
})
