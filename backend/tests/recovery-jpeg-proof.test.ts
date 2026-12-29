import { test } from 'bun:test'
import assert from 'node:assert/strict'
import sharp from 'sharp'
import { proveBaselineJpeg } from '../src/modules/recovery/jpeg-proof.js'

function segment(marker: number, data: number[]): number[] {
  const length = data.length + 2
  return [0xff, marker, length >> 8, length & 255, ...data]
}

function fixture(restarts = false): Buffer {
  const counts = [1, ...Array(15).fill(0)]
  return Buffer.from([
    0xff, 0xd8,
    ...segment(0xdb, [0, ...Array(64).fill(1)]),
    ...segment(0xc0, [8, 0, 8, 0, restarts ? 16 : 8, 1, 1, 0x11, 0]),
    ...segment(0xc4, [0, ...counts, 0, 0x10, ...counts, 0]),
    ...(restarts ? segment(0xdd, [0, 1]) : []),
    ...segment(0xda, [1, 1, 0, 0, 63, 0]),
    0x3f, ...(restarts ? [0xff, 0xd0, 0x3f] : []), 0xff, 0xd9,
  ])
}

test('proves complete baseline grayscale and interleaved JPEGs', async () => {
  assert.deepEqual(proveBaselineJpeg(fixture()), { width: 8, height: 8 })
  assert.deepEqual(proveBaselineJpeg(fixture(true)), { width: 16, height: 8 })
  for (const chromaSubsampling of ['4:2:0', '4:4:4'] as const) {
    const bytes = await sharp({ create: { width: 37, height: 25, channels: 3, background: '#abcdef' } }).jpeg({ chromaSubsampling }).toBuffer()
    assert.deepEqual(proveBaselineJpeg(bytes), { width: 37, height: 25 })
  }
})

test('rejects incomplete scans, bad padding, restart markers and extra data', () => {
  const bytes = fixture(true)
  for (let end = 0; end < bytes.length; end++) assert.equal(proveBaselineJpeg(bytes.subarray(0, end)), null)
  assert.equal(proveBaselineJpeg(Buffer.concat([bytes, Buffer.from([0])])), null)
  const wrongRestart = Buffer.from(bytes); wrongRestart[wrongRestart.length - 4] = 0xd1
  assert.equal(proveBaselineJpeg(wrongRestart), null)
  const wrongPad = Buffer.from(bytes); wrongPad[wrongPad.length - 3] = 0x3e
  assert.equal(proveBaselineJpeg(wrongPad), null)
  const missingEntropy = Buffer.concat([bytes.subarray(0, -3), bytes.subarray(-2)])
  assert.equal(proveBaselineJpeg(missingEntropy), null)
})

test('rejects progressive JPEG and malformed tables', async () => {
  const progressive = await sharp({ create: { width: 16, height: 16, channels: 3, background: 'red' } }).jpeg({ progressive: true }).toBuffer()
  assert.equal(proveBaselineJpeg(progressive), null)
  const bytes = fixture()
  const dht = bytes.indexOf(Buffer.from([0xff, 0xc4]))
  const bad = Buffer.from(bytes); bad[dht + 5] = 2
  assert.equal(proveBaselineJpeg(bad), null)
  const noQuant = Buffer.from(bytes); noQuant[7] = 0
  assert.equal(proveBaselineJpeg(noQuant), null)
})

test('rejects concealed missing entropy in a nonuniform JPEG', async () => {
  const raw = Buffer.alloc(64 * 64 * 3)
  for (let index = 0; index < raw.length; index++) raw[index] = (index * 71 + (index >> 5) * 19) & 255
  const bytes = await sharp(raw, { raw: { width: 64, height: 64, channels: 3 } }).jpeg().toBuffer()
  assert.deepEqual(proveBaselineJpeg(bytes), { width: 64, height: 64 })
  for (const removed of [1, 3, 10, 40]) {
    assert.equal(proveBaselineJpeg(Buffer.concat([bytes.subarray(0, -2 - removed), bytes.subarray(-2)])), null)
  }
})
