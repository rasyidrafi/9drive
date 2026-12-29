import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import sharp from 'sharp'
import type { Asset } from '../src/modules/compression/validate.js'
import { renderRecoveryImage } from '../src/modules/recovery/render-image.js'

function asset(bytes: Buffer): Asset {
  return { size: BigInt(bytes.length), mimeType: 'application/octet-stream',
    async open(start, end) { return Readable.from([bytes.subarray(Number(start), Number(end + 1n))]) } }
}

test('copies and independently decodes every pixel of a bounded lossless WebP, preserving alpha', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'recovery-image-'))
  try {
    const input = await sharp(Buffer.from([255, 0, 0, 0, 0, 255, 0, 127, 0, 0, 255, 255, 17, 33, 55, 200]),
      { raw: { width: 2, height: 2, channels: 4 } }).webp({ lossless: true }).toBuffer()
    const output = join(dir, 'image.webp')
    assert.deepEqual(await renderRecoveryImage(asset(input), { format: 'webp', output, signal: new AbortController().signal }),
      { mime: 'image/webp' })
    assert.deepEqual(await readFile(output), input)
    await assert.rejects(renderRecoveryImage(asset(input), { format: 'webp', output, signal: new AbortController().signal }))
    assert.deepEqual(await readFile(output), input)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('rejects unsupported, truncated, over-budget and aborted inputs without an output', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'recovery-image-'))
  try {
    const input = await sharp({ create: { width: 3, height: 2, channels: 4, background: '#ff000080' } })
      .webp({ lossless: true }).toBuffer()
    const output = join(dir, 'image.webp')
    const signal = new AbortController().signal
    assert.equal(await renderRecoveryImage(asset(input), { format: 'gif', output, signal }), null)
    assert.equal(await renderRecoveryImage(asset(input.subarray(0, input.length - 1)), { format: 'webp', output, signal }), null)
    const extended = Buffer.from(input)
    extended.write('VP8X', 12, 'ascii')
    assert.equal(await renderRecoveryImage(asset(extended), { format: 'webp', output, signal }), null)
    const huge = Buffer.from(input)
    huge.writeUInt32LE(0x0fffffff, 21)
    await assert.rejects(renderRecoveryImage(asset(huge), { format: 'webp', output, signal }), /DECODE_BUDGET_EXCEEDED/)
    const short = { ...asset(input), async open() { return Readable.from([Buffer.alloc(3)]) } }
    await assert.rejects(renderRecoveryImage(short, { format: 'webp', output, signal }))
    const invalid = Buffer.from(input)
    invalid.fill(0, 25)
    await assert.rejects(renderRecoveryImage(asset(invalid), { format: 'webp', output, signal }))
    await assert.rejects(readFile(output))
    await assert.rejects(renderRecoveryImage({ ...asset(input), size: 16n * 1024n * 1024n + 1n }, { format: 'webp', output, signal }))
    const abort = new AbortController(); abort.abort()
    await assert.rejects(renderRecoveryImage(asset(input), { format: 'webp', output, signal: abort.signal }))
    await writeFile(output, 'keep')
    assert.equal(await readFile(output, 'utf8'), 'keep')
  } finally { await rm(dir, { recursive: true, force: true }) }
})
