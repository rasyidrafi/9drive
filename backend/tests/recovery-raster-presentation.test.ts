import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import sharp from 'sharp'
import type { Asset } from '../src/modules/compression/validate.js'
import { renderRecoveryRaster } from '../src/modules/recovery/raster-presentation.js'

function asset(bytes: Buffer): Asset {
  return { size: BigInt(bytes.length), mimeType: 'application/octet-stream', async open(start, end) {
    return Readable.from([bytes.subarray(Number(start), Number(end + 1n))])
  } }
}

function chunk(type: string, data: Buffer): Buffer {
  const result = Buffer.alloc(data.length + 12)
  result.writeUInt32BE(data.length, 0)
  result.write(type, 4, 'ascii')
  data.copy(result, 8)
  let crc = 0xffffffff
  for (const byte of result.subarray(4, 8 + data.length)) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1))
  }
  result.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 8 + data.length)
  return result
}

test('strict PNG pass-through verifies and reads back the exact bytes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'recovery-raster-'))
  try {
    const bytes = await sharp(Buffer.from([255, 0, 0, 30, 0, 255, 0, 255]),
      { raw: { width: 2, height: 1, channels: 4 } }).png().toBuffer()
    const output = join(dir, 'result.png')
    const options = { format: 'png', output, signal: new AbortController().signal }
    assert.deepEqual(await renderRecoveryRaster(asset(bytes), options), { mime: 'image/png', repaired: false })
    assert.deepEqual(await readFile(output), bytes)
    const repaired = join(dir, 'repaired.png')
    assert.deepEqual(await renderRecoveryRaster(asset(bytes.subarray(0, -12)), { ...options, output: repaired }),
      { mime: 'image/png', repaired: true })
    assert.deepEqual(await readFile(repaired), bytes)
    await assert.rejects(renderRecoveryRaster(asset(bytes), options))
    assert.deepEqual(await readFile(output), bytes)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('rejects malformed, unsupported, unbounded and aborted input without overwriting output', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'recovery-raster-'))
  try {
    const bytes = await sharp({ create: { width: 2, height: 2, channels: 4, background: '#ff000080' } }).png().toBuffer()
    const output = join(dir, 'result.png')
    const options = { format: 'png', output, signal: new AbortController().signal }
    assert.equal(await renderRecoveryRaster(asset(bytes.subarray(0, bytes.length - 13)), options), null)
    const crc = Buffer.from(bytes); crc[29] ^= 1
    assert.equal(await renderRecoveryRaster(asset(crc), options), null)
    assert.equal(await renderRecoveryRaster(asset(Buffer.concat([bytes, Buffer.from([0])])), options), null)
    const animation = chunk('acTL', Buffer.from([0, 0, 0, 1, 0, 0, 0, 0]))
    assert.equal(await renderRecoveryRaster(asset(Buffer.concat([bytes.subarray(0, 33), animation, bytes.subarray(33)])), options), null)
    const metadata = chunk('tEXt', Buffer.from('Title\0Example'))
    assert.equal(await renderRecoveryRaster(asset(Buffer.concat([bytes.subarray(0, 33), metadata, bytes.subarray(33)])), options), null)
    assert.equal(await renderRecoveryRaster(asset(bytes), { ...options, format: 'jpeg' }), null)
    await assert.rejects(renderRecoveryRaster({ ...asset(bytes), size: 16n * 1024n * 1024n + 1n }, options))
    const controller = new AbortController(); controller.abort()
    await assert.rejects(renderRecoveryRaster(asset(bytes), { ...options, signal: controller.signal }))
    await assert.rejects(readFile(output))
    await writeFile(output, 'keep')
    assert.equal(await renderRecoveryRaster(asset(crc), options), null)
    assert.equal(await readFile(output, 'utf8'), 'keep')
  } finally { await rm(dir, { recursive: true, force: true }) }
})
