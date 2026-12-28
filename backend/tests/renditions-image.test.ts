import { onTestFinished, test } from 'bun:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readdir, readFile, rm, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { crc32, deflateSync } from 'node:zlib'
import sharp from 'sharp'
import { renderImage } from '../src/modules/renditions/image.js'

const exec = promisify(execFile)
const signal = () => new AbortController().signal
const HEIC_FIXTURE = Buffer.from(
  'AAAAHGZ0eXBoZWljAAAAAG1pZjFoZWljbWlhZgAAAVZtZXRhAAAAAAAAACFoZGxyAAAAAAAAAABwaWN0AAAAAAAAAAAAAAAAAAAAACJpbG9jAAAAAERAAAEAAQAAAAABegABAAAAAAAAACgAAAAjaWluZgAAAAAAAQAAABVpbmZlAgAAAAABAABodmMxAAAAAA5waXRtAAAAAAABAAAA1mlwcnAAAAC3aXBjbwAAAHhodmNDAQNwAAAAkAAAAAAAHvAA/P34+AAADwNgAAEAGEABDAH//wNwAAADAJAAAAMAAAMAHroCQGEAAQArQgEBA3AAAAMAkAAAAwAAAwAeoBAgYWW6kkprm4CGgwIAAAMAMgAAAwACEGIAAQAHRAHBcrAiQAAAABNjb2xybmNseAABAA0ABoAAAAAUaXNwZQAAAAAAAACAAAAAYAAAABBwaXhpAAAAAAMICAgAAAAXaXBtYQAAAAAAAAABAAEEgQIDBAAAADBtZGF0AAAAJCgBrwY4Wvz9N/md7///yvXeh/vYOKrxCY+7ydWrzbp7lA68MA==',
  'base64',
)

async function withDir() {
  const dir = await mkdtemp(join(tmpdir(), 'rendition-image-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  return dir
}

async function writeInput(dir: string, name: string, bytes: Buffer) {
  const file = join(dir, name)
  await writeFile(file, bytes)
  return file
}

async function textChunk(tag: string, payload: Buffer): Promise<Buffer> {
  const chunk = Buffer.alloc(12 + payload.length)
  chunk.writeUInt32BE(payload.length, 0)
  chunk.write(tag, 4, 4, 'ascii')
  payload.copy(chunk, 8)
  chunk.writeUInt32BE(crc32(chunk.subarray(4, 8 + payload.length)), 8 + payload.length)
  return chunk
}

async function apng(): Promise<Buffer> {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(4, 0); ihdr.writeUInt32BE(3, 4); ihdr[8] = 8; ihdr[9] = 6
  const actl = Buffer.alloc(8); actl.writeUInt32BE(2, 0)
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(4 * 4, 255)])
  const data = deflateSync(Buffer.concat(Array.from({ length: 3 }, () => row)))
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    await textChunk('IHDR', ihdr),
    await textChunk('acTL', actl),
    await textChunk('fcTL', Buffer.alloc(26)),
    await textChunk('IDAT', data),
    await textChunk('fcTL', Buffer.alloc(26)),
    await textChunk('fdAT', Buffer.concat([Buffer.alloc(4), data])),
    await textChunk('IEND', Buffer.alloc(0)),
  ])
}

async function hasFfmpeg() {
  try { await exec('ffmpeg', ['-version']); return true } catch { return false }
}

test('medium renderer writes preview.webp from an extensionless oriented JPEG and strips metadata', async () => {
  const dir = await withDir()
  const source = await sharp({ create: { width: 3200, height: 2000, channels: 3, background: '#e33b20' } })
    .jpeg({ quality: 92 })
    .withMetadata({ orientation: 6, icc: 'p3', exif: { IFD0: { Make: 'Private Camera', Copyright: 'secret' } } })
    .withXmp('<x:xmpmeta>private</x:xmpmeta>')
    .toBuffer()
  const input = await writeInput(dir, 'staged-without-extension', source)
  const outputDir = join(dir, 'renditions', 'cache')

  assert.deepEqual(await renderImage(input, { outputDir, signal: signal() }), { state: 'ready', image: 'preview.webp' })
  assert.deepEqual(await readdir(outputDir), ['preview.webp'])
  const output = await readFile(join(outputDir, 'preview.webp'))
  const meta = await sharp(output).metadata()
  assert.deepEqual([meta.format, meta.width, meta.height], ['webp', 1000, 1600])
  assert.equal(meta.orientation, undefined)
  assert.equal(meta.exif, undefined)
  assert.equal(meta.xmp, undefined)
  assert.equal(meta.icc, undefined)
  assert.equal(meta.hasProfile, false)
  assert.equal(meta.pages ?? 1, 1)
})

test('medium renderer preserves alpha and avoids enlarging under-target images', async () => {
  const dir = await withDir()
  const width = 1800, height = 900
  const raw = Buffer.alloc(width * height * 4)
  for (let x = 0; x < width; x++) {
    for (let y = 0; y < height; y++) {
      const at = (y * width + x) * 4
      raw[at] = 230
      raw[at + 1] = 30
      raw[at + 2] = 20
      raw[at + 3] = x < width / 2 ? 0 : 255
    }
  }
  const png = await sharp(raw, { raw: { width, height, channels: 4 } }).png().toBuffer()
  const input = await writeInput(dir, 'transparent', png)
  const outputDir = join(dir, 'alpha-out')
  assert.deepEqual(await renderImage(input, { outputDir, signal: signal() }), { state: 'ready', image: 'preview.webp' })
  const decoded = await sharp(await readFile(join(outputDir, 'preview.webp'))).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
  assert.deepEqual([decoded.info.width, decoded.info.height], [1600, 800])
  assert.equal(decoded.data[3], 0, 'transparent left edge stays transparent')
  assert.ok(decoded.data[(799 * 1600 + 1599) * 4 + 3] > 200, 'opaque right edge keeps alpha')

  const small = await sharp({ create: { width: 1200, height: 600, channels: 3, background: '#22aa44' } })
    .jpeg().withExif({ IFD0: { Make: 'Private' } }).toBuffer()
  const smallInput = await writeInput(dir, 'small-with-metadata', small)
  const smallOut = join(dir, 'small-out')
  assert.deepEqual(await renderImage(smallInput, { outputDir: smallOut, signal: signal() }), { state: 'ready', image: 'preview.webp' })
  const smallMeta = await sharp(await readFile(join(smallOut, 'preview.webp'))).metadata()
  assert.deepEqual([smallMeta.width, smallMeta.height], [1200, 600])
})

test('medium renderer reuses a small clean browser-compatible original without writing output', async () => {
  const dir = await withDir()
  const jpeg = await sharp({ create: { width: 800, height: 400, channels: 3, background: 'blue' } }).jpeg().toBuffer()
  const input = await writeInput(dir, 'small', jpeg)
  const outputDir = join(dir, 'out')
  assert.deepEqual(await renderImage(input, { outputDir, signal: signal() }), { state: 'original' })
  await assert.rejects(readdir(outputDir))
})

test('medium renderer leaves animated GIF, WebP and APNG as the original', async () => {
  const dir = await withDir()
  const raw = Buffer.alloc(20 * 10 * 2 * 4)
  for (let page = 0; page < 2; page++) {
    for (let pixel = 0; pixel < 20 * 10; pixel++) {
      const at = (page * 20 * 10 + pixel) * 4
      raw[at] = page * 120; raw[at + 1] = 30; raw[at + 2] = 40; raw[at + 3] = 255
    }
  }
  const gif = await sharp(raw, { raw: { width: 20, height: 20, channels: 4, pageHeight: 10 } }).gif().toBuffer()
  const webp = await sharp(raw, { raw: { width: 20, height: 20, channels: 4, pageHeight: 10 } }).webp().toBuffer()
  for (const [name, bytes] of [['anim.gif', gif], ['anim.webp', webp], ['anim.png', await apng()]] as const) {
    const input = await writeInput(dir, name, bytes)
    const outputDir = join(dir, `${name}-out`)
    assert.deepEqual(await renderImage(input, { outputDir, signal: signal() }), { state: 'original' }, name)
    await assert.rejects(readdir(outputDir), { code: 'ENOENT' }, name)
  }
})

test.skipIf(!(await hasFfmpeg()))('medium renderer decodes HEIC and applies HEIC-shaped display rotation through FFmpeg', async () => {
  const dir = await withDir()
  const heic = await writeInput(dir, 'staged-heic', HEIC_FIXTURE)
  const heicOut = join(dir, 'heic-out')
  assert.deepEqual(await renderImage(heic, { outputDir: heicOut, signal: signal() }), { state: 'ready', image: 'preview.webp' })
  const heicMeta = await sharp(await readFile(join(heicOut, 'preview.webp'))).metadata()
  assert.deepEqual([heicMeta.format, heicMeta.width, heicMeta.height], ['webp', 128, 96])

  const base = join(dir, 'base.mp4')
  const rotatedSource = join(dir, 'rotated-source.mp4')
  await exec('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=900x400:d=1', '-frames:v', '1',
    '-c:v', 'libx265', '-x265-params', 'pools=1:frame-threads=1:log-level=error', '-pix_fmt', 'yuv420p',
    '-tag:v', 'hvc1', base])
  try {
    await exec('ffmpeg', ['-y', '-v', 'error', '-display_rotation', '90', '-i', base, '-c', 'copy', rotatedSource])
  } catch {
    await exec('ffmpeg', ['-y', '-v', 'error', '-i', base, '-c', 'copy', '-metadata:s:v:0', 'rotate=90', rotatedSource])
  }
  const rotated = await writeInput(dir, 'rotated-staged', await readFile(rotatedSource))
  const rotatedOut = join(dir, 'rotated-out')
  assert.deepEqual(await renderImage(rotated, { outputDir: rotatedOut, signal: signal() }), { state: 'ready', image: 'preview.webp' })
  const rotatedMeta = await sharp(await readFile(join(rotatedOut, 'preview.webp'))).metadata()
  assert.deepEqual([rotatedMeta.width, rotatedMeta.height], [400, 900])
  assert.equal(rotatedMeta.orientation, undefined)
}, 120_000)

test('medium renderer bounds input size and rejects cancellation without publishing a preview', async () => {
  const dir = await withDir()
  const valid = await sharp({ create: { width: 400, height: 200, channels: 3, background: 'green' } }).png().toBuffer()
  const oversized = await writeInput(dir, 'oversized', valid)
  await truncate(oversized, 65 * 1024 * 1024)
  assert.deepEqual(await renderImage(oversized, { outputDir: join(dir, 'oversized-out'), signal: signal() }), { state: 'original' })
  await assert.rejects(readdir(join(dir, 'oversized-out')))

  const full = await sharp({ create: { width: 2400, height: 1200, channels: 3, background: 'green' } }).jpeg().toBuffer()
  const input = await writeInput(dir, 'cancel', full)
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(renderImage(input, { outputDir: join(dir, 'cancel-out'), signal: controller.signal }), (error: Error) => {
    assert.equal(error.name, 'AbortError')
    return true
  })
  await assert.rejects(readdir(join(dir, 'cancel-out')))
  await assert.rejects(renderImage(join(dir, 'missing'), { outputDir: join(dir, 'missing-out'), signal: signal() }))
})
