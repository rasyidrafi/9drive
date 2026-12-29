import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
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

test('strict baseline JPEG is verified byte-for-byte while progressive remains unavailable', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'recovery-jpeg-'))
  try {
    for (const progressive of [false, true]) {
      const bytes = await sharp({ create: { width: 32, height: 24, channels: 3, background: '#abcdef' } })
        .jpeg({ progressive }).toBuffer()
      const output = join(dir, `${progressive}.jpg`)
      const options = { format: 'jpeg', output, signal: new AbortController().signal }
      const result = await renderRecoveryRaster(asset(bytes), options)
      if (progressive) {
        assert.equal(result, null)
        await assert.rejects(readFile(output))
      } else {
        assert.deepEqual(result, { mime: 'image/jpeg', repaired: false })
        assert.deepEqual(await readFile(output), bytes)
        const repaired = join(dir, 'repaired.jpg')
        assert.deepEqual(await renderRecoveryRaster(asset(bytes.subarray(0, -2)), { ...options, output: repaired }),
          { mime: 'image/jpeg', repaired: true })
        assert.deepEqual(await readFile(repaired), bytes)
      }
    }
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('unsupported JPEG inputs never produce an artifact', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'recovery-jpeg-'))
  try {
    const bytes = await sharp({ create: { width: 32, height: 24, channels: 3, background: '#abcdef' } }).jpeg().toBuffer()
    const output = join(dir, 'image.jpg')
    const options = { format: 'jpeg', output, signal: new AbortController().signal }
    assert.equal(await renderRecoveryRaster(asset(bytes.subarray(0, -3)), options), null)
    assert.equal(await renderRecoveryRaster(asset(Buffer.concat([bytes, Buffer.from([0])])), options), null)
    const app1 = Buffer.from([0xff, 0xe1, 0, 8, 0x45, 0x78, 0x69, 0x66, 0, 0])
    assert.equal(await renderRecoveryRaster(asset(Buffer.concat([bytes.subarray(0, 2), app1, bytes.subarray(2)])), options), null)
    const badLength = Buffer.from(bytes); badLength[4] = 0xff; badLength[5] = 0xff
    assert.equal(await renderRecoveryRaster(asset(badLength), options), null)
    const cancelled = new AbortController(); cancelled.abort()
    await assert.rejects(renderRecoveryRaster(asset(bytes), { ...options, signal: cancelled.signal }))
    await assert.rejects(readFile(output))
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('truncated entropy followed by EOI is not accepted as complete', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'recovery-jpeg-'))
  try {
    for (const progressive of [false, true]) {
      const raw = Buffer.alloc(64 * 64 * 3)
      for (let i = 0; i < raw.length; i++) raw[i] = (i * 71 + (i >> 5) * 19) & 255
      const bytes = await sharp(raw, { raw: { width: 64, height: 64, channels: 3 } }).jpeg({ progressive }).toBuffer()
      for (const removed of [1, 3, 10, 40]) {
        const truncated = Buffer.concat([bytes.subarray(0, bytes.length - 2 - removed), bytes.subarray(-2)])
        const output = join(dir, `${progressive}-${removed}.jpg`)
        let result: { mime: string; repaired: boolean } | null = null
        try {
          result = await renderRecoveryRaster(asset(truncated), { format: 'jpeg', output, signal: new AbortController().signal })
        } catch { /* decoder rejected malformed entropy */ }
        assert.equal(result, null, `accepted ${removed} missing bytes, progressive=${progressive}`)
        await assert.rejects(readFile(output))
      }
    }
  } finally { await rm(dir, { recursive: true, force: true }) }
})
