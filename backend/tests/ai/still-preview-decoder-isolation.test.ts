import { onTestFinished, test } from 'bun:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import sharp from 'sharp'
import { renderStillPreview } from '../../src/modules/ai/still-preview-render.js'

const signal = new AbortController().signal

function decode(input: Buffer) {
  return renderStillPreview({ input, mimeType: 'image/png', task: 'image.ocr', edge: 1536, singleFrame: false, signal })
}

test('AI preview keeps its decoder allowlist process-local for compression and other Sharp users', async () => {
  const cacheBefore = sharp.cache()
  const png = await sharp({
    create: { width: 32, height: 16, channels: 3, background: '#336699' },
  })
    .png()
    .toBuffer()
  const tiff = await sharp({
    create: { width: 32, height: 16, channels: 3, background: '#336699' },
  })
    .tiff({ compression: 'none' })
    .toBuffer()
  const svg = Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>',
  )
  const dir = await mkdtemp(join(tmpdir(), 'still-preview-decoder-'))
  onTestFinished(async () => { await rm(dir, { recursive: true, force: true }) })
  const tiffPath = join(dir, 'source.tiff')
  await writeFile(tiffPath, tiff)

  await assert.rejects(
    decode(svg),
    { message: 'Preview decoder failed' },
  )

  const frames = await decode(png)
  assert.equal(frames.length, 1)
  assert.equal((await sharp(frames[0].encoded).metadata()).format, 'webp')

  const cacheAfter = sharp.cache()
  assert.deepEqual(
    [cacheAfter.memory.max, cacheAfter.files.max, cacheAfter.items.max],
    [cacheBefore.memory.max, cacheBefore.files.max, cacheBefore.items.max],
  )

  const { prepareImage } = await import('../../src/modules/compression/raster-source.js')
  const prepared = await prepareImage(
    {
      size: BigInt(tiff.length),
      mimeType: 'image/tiff',
      open: async (start: bigint, end: bigint) =>
        Readable.from([tiff.subarray(Number(start), Number(end) + 1)]),
    },
    new AbortController().signal,
  )
  assert.equal(prepared.meta.format, 'tiff')
  const pixels = await prepared.image.ensureAlpha().raw().toBuffer({ resolveWithObject: true })
  assert.equal(pixels.info.width, 32)

  const fileOutput = await sharp(tiffPath).resize(8, 4).webp().toBuffer({ resolveWithObject: true })
  assert.equal(fileOutput.info.format, 'webp')
  assert.equal(fileOutput.info.width, 8)
})
