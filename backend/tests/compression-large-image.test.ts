import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, open, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { crc32 } from 'node:zlib'
import sharp from 'sharp'
import { bestEffort, localAsset } from '../src/modules/compressor/normalize.js'
import { validateNormalized } from '../src/modules/compression/validate-normalized.js'
import { parseGif, parseGifStream } from '../src/modules/compression/validate-image-gif.js'
import { maxBufferedImageBytes } from '../src/modules/compression/policy.js'

test('large PNG is decoded and independently verified from worker scratch above the buffer limit', async () => {
  const root = await mkdtemp(join(tmpdir(), 'worker-large-png-'))
  const input = join(root, 'input')
  const output = join(root, 'output')
  const signal = new AbortController().signal
  try {
    const png = await sharp({ create: { width: 256, height: 256, channels: 3, background: '#b06432' } }).png().toBuffer()
    const chunk = Buffer.alloc(1024 * 1024 + 12, 17)
    chunk.writeUInt32BE(chunk.length - 12, 0)
    chunk.write('ruSt', 4, 'ascii')
    chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4)
    const file = await open(input, 'wx', 0o600)
    try {
      await file.writeFile(png.subarray(0, 33))
      for (let i = 0; i < 65; i++) await file.writeFile(chunk)
      await file.writeFile(png.subarray(33))
    } finally { await file.close() }
    const source = await localAsset(input, 'image/png')
    assert.ok(source.size > maxBufferedImageBytes)
    assert.deepEqual(await bestEffort('image')(input, { output, signal }), { normalized: 'image/avif' })
    const expectedHash = createHash('sha256').update(await readFile(output)).digest('hex')
    await validateNormalized({ source, output: await localAsset(output, 'image/avif'), expectedHash, signal })
    assert.equal((await stat(input, { bigint: true })).size, source.size)
  } finally { await rm(root, { recursive: true, force: true }) }
}, 60_000)

test('streaming GIF inspection preserves complete frames and rejects truncated data and trailing bytes', async () => {
  const header = Buffer.from('47494638396101000100800000000000ffffff', 'hex')
  const frame = Buffer.from('21f904050a0000002c0000000001000100000202440100', 'hex')
  const bytes = Buffer.concat([header, ...Array.from({ length: 226 }, () => frame), Buffer.from([0x3b])])
  const chunks = async function* (data: Buffer, size: number) {
    for (let offset = 0; offset < data.length; offset += size) yield data.subarray(offset, offset + size)
  }
  for (const size of [1, 13, 1023, 1024, 1025, 4096]) {
    assert.equal(await parseGifStream(chunks(bytes, size)), parseGif(bytes))
    await assert.rejects(parseGifStream(chunks(bytes.subarray(0, -3), size)))
    await assert.rejects(parseGifStream(chunks(Buffer.concat([bytes, header]), size)))
  }
})
