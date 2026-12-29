import { test } from 'bun:test'
import assert from 'node:assert/strict'
import sharp from 'sharp'
import { decodeImage, decodeImageBatch } from '../src/modules/compression/validate-image-decode.js'

function chunk(name: string, data: Buffer): Buffer {
  const header = Buffer.alloc(8)
  header.write(name)
  header.writeUInt32LE(data.length, 4)
  return Buffer.concat([header, data, Buffer.alloc(data.length % 2)])
}

test('large animated WebP is decoded one composed frame at a time', async () => {
  const width = 720, height = 1280, frames = 81
  const still = await sharp({ create: { width, height, channels: 3, background: '#456789' } }).webp({ lossless: true }).toBuffer()
  const extended = Buffer.alloc(10)
  extended[0] = 2
  extended.writeUIntLE(width - 1, 4, 3)
  extended.writeUIntLE(height - 1, 7, 3)
  const frameHeader = Buffer.alloc(16)
  frameHeader.writeUIntLE(width - 1, 6, 3)
  frameHeader.writeUIntLE(height - 1, 9, 3)
  frameHeader.writeUIntLE(100, 12, 3)
  const frame = chunk('ANMF', Buffer.concat([frameHeader, still.subarray(12)]))
  const body = Buffer.concat([Buffer.from('WEBP'), chunk('VP8X', extended), chunk('ANIM', Buffer.alloc(6)), ...Array(frames).fill(frame)])
  const header = Buffer.alloc(8)
  header.write('RIFF')
  header.writeUInt32LE(body.length, 4)
  const signal = AbortSignal.timeout(60_000)
  const image = await decodeImage({ bytes: Buffer.concat([header, body]), expected: 'webp', frames, signal })
  const first = await decodeImageBatch(image, { page: 0, pages: 1, signal })
  const last = await decodeImageBatch(image, { page: frames - 1, pages: 1, signal })
  assert.equal(first.length, width * height * 4)
  assert.ok(first.equals(last))
  const differentStill = await sharp({ create: { width, height, channels: 3, background: '#ffffff' } }).webp({ lossless: true }).toBuffer()
  const differentFrame = chunk('ANMF', Buffer.concat([frameHeader, differentStill.subarray(12)]))
  const changedBody = Buffer.concat([body.subarray(0, body.length - frame.length), differentFrame])
  header.writeUInt32LE(changedBody.length, 4)
  const changed = await decodeImage({ bytes: Buffer.concat([header, changedBody]), expected: 'webp', frames, signal })
  const changedLast = await decodeImageBatch(changed, { page: frames - 1, pages: 1, signal })
  assert.ok(!last.equals(changedLast))
})
