import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import sharp from 'sharp'
import type { Asset } from '../src/modules/compression/validate.js'
import { parseGif } from '../src/modules/compression/validate-image-gif.js'
import { validateGifLzw } from '../src/modules/recovery/gif-lzw.js'
import { renderPresentation } from '../src/modules/recovery/presentation.js'
import { renderRecoveryGif } from '../src/modules/recovery/gif-presentation.js'

function asset(bytes: Buffer): Asset {
  return { size: BigInt(bytes.length), mimeType: 'image/gif', async open(start, end) {
    return Readable.from([bytes.subarray(Number(start), Number(end + 1n))])
  } }
}

// Two timed frames, transparent index, disposal and an infinite loop.
const gif = Buffer.from(
  '47494638396101000100800000000000ffffff' +
  '21ff0b4e45545343415045322e300301000000' +
  '21f904050a0000002c0000000001000100000202440100' +
  '21f90409140000002c00000000010001000002024c01003b', 'hex')

test('validates dictionary growth on an independently encoded GIF', async () => {
  const pixels = Buffer.alloc(64 * 64 * 3)
  for (let i = 0; i < pixels.length; i++) pixels[i] = (i * 73 + (i >> 5) * 19) & 255
  const encoded = await sharp(pixels, { raw: { width: 64, height: 64, channels: 3 } }).gif().toBuffer()
  assert.equal(parseGif(encoded), 1)
  assert.equal(validateGifLzw(encoded), true)
})

test('preserves the complete GIF byte-for-byte and refuses a looped missing trailer', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'recovery-gif-'))
  const signal = new AbortController().signal
  try {
    const output = join(dir, 'image.gif')
    assert.deepEqual(await renderRecoveryGif(asset(gif), { output, signal }), { mime: 'image/gif', repaired: false })
    assert.deepEqual(await readFile(output), gif)
    await assert.rejects(renderRecoveryGif(asset(gif), { output, signal }))
    assert.deepEqual(await readFile(output), gif)
    await rm(output)
    assert.equal(await renderRecoveryGif(asset(gif.subarray(0, -1)), { output, signal }), null)
    await assert.rejects(readFile(output))
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('rejects incomplete structures, corrupt image data, over-budget and aborted inputs', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'recovery-gif-'))
  const output = join(dir, 'image.gif')
  const signal = new AbortController().signal
  try {
    assert.equal(await renderRecoveryGif(asset(gif.subarray(0, -3)), { output, signal }), null)
    const corrupt = Buffer.from(gif)
    corrupt.fill(0, corrupt.length - 4, corrupt.length - 2)
    assert.equal(await renderRecoveryGif(asset(corrupt), { output, signal }), null)
    await assert.rejects(readFile(output))
    await assert.rejects(renderRecoveryGif({ ...asset(gif), size: 16n * 1024n * 1024n + 1n }, { output, signal }), /DECODE_BUDGET_EXCEEDED/)
    const controller = new AbortController(); controller.abort()
    await assert.rejects(renderRecoveryGif(asset(gif), { output, signal: controller.signal }))
    await writeFile(output, 'keep')
    assert.equal(await readFile(output, 'utf8'), 'keep')
  } finally { await rm(dir, { recursive: true, force: true }) }
})


test('dispatches recovery by GIF bytes despite a generic MIME, retaining the input', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'recovery-dispatch-'))
  const output = join(dir, 'candidate')
  const signal = AbortSignal.timeout(5000)
  const unlooped = Buffer.concat([gif.subarray(0, 19), gif.subarray(38)])
  const source = unlooped.subarray(0, -1)
  try {
    assert.deepEqual(await renderPresentation({ ...asset(source), mimeType: 'application/octet-stream' }, { output, signal }),
      { kind: 'PARTIAL', mime: 'image/gif', coverage: { frames: 2, totalFrames: null, missingTail: true } })
    assert.equal(source.length, unlooped.length - 1)
    assert.deepEqual(await readFile(output), unlooped)
  } finally { await rm(dir, { recursive: true, force: true }) }
})
