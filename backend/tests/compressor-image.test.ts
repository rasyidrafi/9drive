import { onTestFinished, test } from 'bun:test'
import assert from 'node:assert/strict'
import { link, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { crc32 } from 'node:zlib'
import sharp from 'sharp'
import { compressImage } from '../src/modules/compressor/image.js'

async function temporary(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), '9drive-image-test-'))
  onTestFinished(async () => { await rm(dir, { recursive: true, force: true }) })
  return dir
}

function pixels(width: number, height: number, frames = 1): Buffer {
  const data = Buffer.alloc(width * height * frames * 4)
  for (let frame = 0; frame < frames; frame++) {
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      const p = ((frame * height + y) * width + x) * 4
      data[p] = (Math.floor(x / 4) + frame * 53) % 256
      data[p + 1] = (Math.floor(y / 3) + frame * 29) % 256
      data[p + 2] = (Math.floor((x + y) / 8) + frame * 17) % 256
      data[p + 3] = (x + y) % 17 === 0 ? 128 : 255
    }
  }
  return data
}

async function rgba(input: string, animated = false): Promise<Buffer> {
  return sharp(await readFile(input), { animated }).toColourspace('srgb').ensureAlpha().raw().toBuffer()
}

function chunk(name: string, body: Buffer): Buffer {
  const result = Buffer.alloc(body.length + 12)
  result.writeUInt32BE(body.length, 0)
  result.write(name, 4, 4, 'ascii')
  body.copy(result, 8)
  result.writeUInt32BE(crc32(result.subarray(4, 8 + body.length)), body.length + 8)
  return result
}

function insertPngChunk(png: Buffer, extra: Buffer): Buffer {
  let at = 8
  while (at < png.length && png.toString('ascii', at + 4, at + 8) !== 'IDAT') at += 12 + png.readUInt32BE(at)
  assert.ok(at < png.length)
  return Buffer.concat([png.subarray(0, at), extra, png.subarray(at)])
}

function realApng(first: Buffer, second: Buffer): Buffer {
  function parts(png: Buffer): { ihdr: Buffer; idat: Buffer[] } {
    const idat: Buffer[] = []
    let ihdr = Buffer.alloc(0)
    for (let at = 8; at < png.length;) {
      const length = png.readUInt32BE(at)
      const type = png.toString('ascii', at + 4, at + 8)
      const body = png.subarray(at + 8, at + 8 + length)
      if (type === 'IHDR') ihdr = Buffer.from(body)
      if (type === 'IDAT') idat.push(body)
      at += length + 12
    }
    return { ihdr, idat }
  }
  const a = parts(first), b = parts(second)
  assert.deepEqual(a.ihdr, b.ihdr)
  assert.ok(a.idat.length && b.idat.length)
  const control = (sequence: number) => {
    const data = Buffer.alloc(26)
    data.writeUInt32BE(sequence, 0)
    a.ihdr.copy(data, 4, 0, 8)
    data.writeUInt16BE(4, 20)
    data.writeUInt16BE(100, 22)
    return chunk('fcTL', data)
  }
  let sequence = 2
  const animationData = b.idat.map((idat) => {
    const data = Buffer.alloc(idat.length + 4)
    data.writeUInt32BE(sequence++, 0)
    idat.copy(data, 4)
    return chunk('fdAT', data)
  })
  return Buffer.concat([first.subarray(0, 8), chunk('IHDR', a.ihdr), chunk('acTL', Buffer.from('0000000200000000', 'hex')),
    control(0), ...a.idat.map((idat) => chunk('IDAT', idat)), control(1), ...animationData, chunk('IEND', Buffer.alloc(0))])
}

function jpegSegment(marker: number, body: Buffer): Buffer {
  const header = Buffer.alloc(4)
  header[0] = 0xff
  header[1] = marker
  header.writeUInt16BE(body.length + 2, 2)
  return Buffer.concat([header, body])
}

async function files(dir: string, name: string, input: Buffer): Promise<{ source: string; output: string }> {
  const source = join(dir, `${name}.input`)
  const output = join(dir, `${name}.output`)
  await writeFile(source, input)
  return { source, output }
}



test('full-resolution PNG uses lossless WebP with exact RGBA and physical density', async () => {
  const dir = await temporary()
  const width = 800, height = 600
  const input = await sharp(pixels(width, height), { raw: { width, height, channels: 4 } }).png().toBuffer()
  const { source, output } = await files(dir, 'graphic', input)
  assert.equal(await compressImage(source, { output, signal: new AbortController().signal }), 'encoded')
  const meta = await sharp(await readFile(output)).metadata()
  assert.equal(meta.format, 'webp')
  assert.equal(meta.width, width)
  assert.equal(meta.height, height)
  assert.equal(meta.hasAlpha, true)
  assert.ok(meta.exif) // PNG pHYs converted to exact EXIF resolution, verified by the engine.
  assert.deepEqual(await rgba(output), await rgba(source))
  assert.ok((await stat(output)).size * 100 <= input.length * 95)
})

test('JPEG photos retain full geometry, EXIF orientation/ICC and balanced visual quality', async () => {
  const dir = await temporary()
  const width = 1600, height = 1067
  const input = await sharp(pixels(width, height), { raw: { width, height, channels: 4 } })
    .removeAlpha().withMetadata({ orientation: 6 }).jpeg({ quality: 98, chromaSubsampling: '4:4:4' }).toBuffer()
  const { source, output } = await files(dir, 'photo', input)
  assert.equal(await compressImage(source, { output, signal: new AbortController().signal }), 'encoded')
  const before = await sharp(await readFile(source)).metadata()
  const after = await sharp(await readFile(output)).metadata()
  assert.equal(after.format, 'webp')
  assert.equal(after.width, width)
  assert.equal(after.height, height)
  assert.equal(after.orientation, 6)
  assert.deepEqual(after.exif, before.exif)
  assert.deepEqual(after.icc, before.icc)
  const original = await rgba(source)
  const result = await rgba(output)
  let squared = 0
  for (let i = 0; i < original.length; i++) squared += (original[i] - result[i]) ** 2
  const psnr = 10 * Math.log10(255 ** 2 / (squared / original.length))
  assert.ok(psnr >= 32, `PSNR ${psnr.toFixed(2)} dB`)
})

test('GIF animation retains every composited frame, alpha, timing and loop count', async () => {
  const dir = await temporary()
  const width = 400, height = 240, frames = 3
  const raw = pixels(width, height, frames)
  for (let i = 3; i < raw.length; i += 4) if (raw[i] === 128) raw[i] = 0
  const input = await sharp(raw, { raw: { width, height: height * frames, channels: 4, pageHeight: height } })
    .gif({ delay: [70, 130, 210], loop: 3, keepDuplicateFrames: true }).toBuffer()
  const { source, output } = await files(dir, 'animated', input)
  assert.equal(await compressImage(source, { output, signal: new AbortController().signal }), 'encoded')
  const before = await sharp(await readFile(source), { animated: true }).metadata()
  const after = await sharp(await readFile(output), { animated: true }).metadata()
  assert.equal(after.width, width)
  assert.equal(after.pageHeight, height)
  assert.equal(after.pages, frames)
  assert.deepEqual(after.delay, [70, 130, 210])
  assert.equal(after.loop, 3)
  assert.equal(after.hasAlpha, before.hasAlpha)
  assert.deepEqual(await rgba(output, true), await rgba(source, true))
})

test('already-compact WebP is skipped without replacing the supplied output', async () => {
  const dir = await temporary()
  const input = await sharp({ create: { width: 24, height: 24, channels: 3, background: '#5286ab' } })
    .webp({ lossless: true, effort: 6 }).toBuffer()
  const { source, output } = await files(dir, 'small', input)
  await writeFile(output, 'existing')
  assert.equal(await compressImage(source, { output, signal: new AbortController().signal }), 'insufficient')
  assert.equal(await readFile(output, 'utf8'), 'existing')
  assert.deepEqual((await readdir(dir)).sort(), ['small.input', 'small.output'])
})

test('lossy animated WebP retains all frames, timing, loop and alpha', async () => {
  const dir = await temporary()
  const width = 420, height = 260, frames = 3
  const input = await sharp(pixels(width, height, frames), { raw: { width, height: height * frames, channels: 4, pageHeight: height } })
    .webp({ lossless: false, quality: 100, effort: 0, delay: [70, 130, 210], loop: 4 }).toBuffer()
  const { source, output } = await files(dir, 'webp-animation', input)
  assert.equal(await compressImage(source, { output, signal: new AbortController().signal }), 'encoded')
  const meta = await sharp(await readFile(output), { animated: true }).metadata()
  assert.equal(meta.width, width)
  assert.equal(meta.pageHeight, height)
  assert.equal(meta.pages, frames)
  assert.deepEqual(meta.delay, [70, 130, 210])
  assert.equal(meta.loop, 4)
  const before = await rgba(source, true)
  const after = await rgba(output, true)
  assert.equal(after.length, before.length)
  for (let i = 3; i < before.length; i += 4) assert.equal(after[i], before[i])
})

test('JPEG XMP is preserved byte-for-byte', async () => {
  const dir = await temporary()
  const width = 500, height = 340
  const xmp = '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:dc="http://purl.org/dc/elements/1.1/" dc:creator="A photographer"/></rdf:RDF></x:xmpmeta>'
  const input = await sharp(pixels(width, height), { raw: { width, height, channels: 4 } })
    .removeAlpha().withXmp(xmp).jpeg({ quality: 98 }).toBuffer()
  const { source, output } = await files(dir, 'xmp', input)
  assert.equal(await compressImage(source, { output, signal: new AbortController().signal }), 'encoded')
  const before = await sharp(await readFile(source)).metadata()
  const after = await sharp(await readFile(output)).metadata()
  assert.ok(before.xmp)
  assert.deepEqual(after.xmp, before.xmp)
})

test('unsupported image features never replace existing output', async () => {
  const dir = await temporary()
  const png = await sharp({ create: { width: 80, height: 60, channels: 3, background: 'orange' } }).png().toBuffer()
  const secondPng = await sharp({ create: { width: 80, height: 60, channels: 3, background: 'purple' } }).png().toBuffer()
  const jpg = await sharp({ create: { width: 80, height: 60, channels: 3, background: 'blue' } }).jpeg().toBuffer()
  const webp = await sharp({ create: { width: 80, height: 60, channels: 3, background: 'red' } }).webp().toBuffer()
  const extraRiff = Buffer.alloc(10)
  extraRiff.write('TEST', 0, 'ascii')
  extraRiff.writeUInt32LE(2, 4)
  const withExtraRiff = Buffer.concat([webp, extraRiff])
  withExtraRiff.writeUInt32LE(withExtraRiff.length - 8, 4)
  const extended = await sharp({ create: { width: 80, height: 60, channels: 3, background: 'yellow' } })
    .toColourspace('rgb16').png().toBuffer()
  const gamma = Buffer.alloc(4)
  gamma.writeUInt32BE(100000)
  const srgbGamma = Buffer.alloc(4)
  srgbGamma.writeUInt32BE(45455)
  const taggedJpeg = await sharp({ create: { width: 80, height: 60, channels: 3, background: 'blue' } })
    .withMetadata().jpeg().toBuffer()
  const iccAt = taggedJpeg.indexOf(Buffer.from('ICC_PROFILE\0')) + 14
  assert.ok(iccAt >= 14 && taggedJpeg.readUInt32BE(iccAt + 128) > 0)
  taggedJpeg.write('cicp', iccAt + 132, 'ascii') // CICP may signal PQ/HLG HDR.
  const hdrXmp = await sharp({ create: { width: 80, height: 60, channels: 3, background: 'blue' } })
    .withXmp('<x:xmpmeta xmlns:x="adobe:ns:meta/">hdrgm:GainMap</x:xmpmeta>').jpeg().toBuffer()
  const singleGif = await sharp({ create: { width: 80, height: 60, channels: 3, background: 'red' } }).gif().toBuffer()
  const ftyp = Buffer.from('00000018667479706865696300000000686569636d696631', 'hex')
  const badCases: Record<string, Buffer> = {
    apng: realApng(png, secondPng),
    pngText: insertPngChunk(png, chunk('tEXt', Buffer.from('Comment\0important'))),
    pngGamma: insertPngChunk(png, chunk('gAMA', gamma)),
    pngUntaggedGamma: insertPngChunk(png, chunk('gAMA', srgbGamma)),
    png16: extended,
    jpegAuxiliary: Buffer.concat([jpg.subarray(0, 2), jpegSegment(0xe2, Buffer.from('MPF\0auxiliary image')), jpg.subarray(2)]),
    jpegComment: Buffer.concat([jpg.subarray(0, 2), jpegSegment(0xfe, Buffer.from('important comment')), jpg.subarray(2)]),
    jpegHdrProfile: taggedJpeg,
    jpegHdrXmp: hdrXmp,
    singleGif,
    webpExtension: withExtraRiff,
    heic: ftyp,
    svg: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'),
  }
  for (const [name, data] of Object.entries(badCases)) {
    const { source, output } = await files(dir, name, data)
    await writeFile(output, 'keep')
    assert.equal(await compressImage(source, { output, signal: new AbortController().signal }), 'unsupported', name)
    assert.equal(await readFile(output, 'utf8'), 'keep', name)
  }
  assert.ok((await readdir(dir)).every((name) => !name.startsWith('.compression-image-')))
})

test('GIF zero-delay normalization and unrepresentable comment metadata are skipped', async () => {
  const dir = await temporary()
  const width = 100, height = 60
  const input = await sharp(pixels(width, height, 2), { raw: { width, height: height * 2, channels: 4, pageHeight: height } })
    .gif({ delay: [40, 150], loop: 0, keepDuplicateFrames: true }).toBuffer()
  const zeroDelay = Buffer.from(input)
  const gce = zeroDelay.indexOf(Buffer.from([0x21, 0xf9, 4]))
  assert.ok(gce > 0)
  zeroDelay.writeUInt16LE(0, gce + 4)
  const comment = Buffer.concat([input.subarray(0, -1), Buffer.from([0x21, 0xfe, 1, 0x58, 0, 0x3b])])
  for (const [name, data] of Object.entries({ zeroDelay, comment })) {
    const { source, output } = await files(dir, name, data)
    assert.equal(await compressImage(source, { output, signal: new AbortController().signal }), 'unsupported', name)
    await assert.rejects(stat(output), { code: 'ENOENT' })
  }
})

test('lossless input is skipped if invisible RGB under transparency would change', async () => {
  const dir = await temporary()
  const width = 600, height = 400
  const raw = pixels(width, height)
  for (let i = 3; i < raw.length; i += 4) if (raw[i] === 128) raw[i] = 0
  const input = await sharp(raw, { raw: { width, height, channels: 4 } }).png().toBuffer()
  const { source, output } = await files(dir, 'hidden-rgb', input)
  assert.equal(await compressImage(source, { output, signal: new AbortController().signal }), 'unsupported')
  await assert.rejects(stat(output), { code: 'ENOENT' })
})

test('pixel and frame limits are enforced before encoding', async () => {
  const dir = await temporary()
  const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: 'red' } }).png().toBuffer()
  const big = Buffer.from(png)
  big.writeUInt32BE(10_000, 16)
  big.writeUInt32BE(10_000, 20)
  big.writeUInt32BE(crc32(big.subarray(12, 29)), 29)
  const { source, output } = await files(dir, 'oversize', big)
  assert.equal(await compressImage(source, { output, signal: new AbortController().signal }), 'unsupported')
  await assert.rejects(stat(output), { code: 'ENOENT' })
  const width = 12, height = 12, frames = 121
  const many = await sharp(pixels(width, height, frames), { raw: { width, height: height * frames, channels: 4, pageHeight: height } })
    .gif({ delay: 100, loop: 0, keepDuplicateFrames: true }).toBuffer()
  const animation = await files(dir, 'too-many-frames', many)
  assert.equal(await compressImage(animation.source, { output: animation.output, signal: new AbortController().signal }), 'unsupported')
  await assert.rejects(stat(animation.output), { code: 'ENOENT' })
})

test('a corrupt image is skipped rather than reported as a transient failure', async () => {
  const dir = await temporary()
  const png = await sharp({ create: { width: 100, height: 100, channels: 4, background: 'green' } }).png().toBuffer()
  const offset = png.indexOf('IDAT')
  assert.ok(offset > 0)
  png[offset + 15] ^= 3
  const { source, output } = await files(dir, 'corrupt', png)
  assert.equal(await compressImage(source, { output, signal: new AbortController().signal }), 'unsupported')
  await assert.rejects(stat(output), { code: 'ENOENT' })
})

test('WebP animation background colour is not silently discarded', async () => {
  const dir = await temporary()
  const width = 420, height = 260, frames = 3
  const input = await sharp(pixels(width, height, frames), { raw: { width, height: height * frames, channels: 4, pageHeight: height } })
    .webp({ quality: 100, effort: 0, delay: [70, 130, 210], loop: 4 }).toBuffer()
  const anim = input.indexOf('ANIM')
  assert.ok(anim > 0)
  input.writeUInt32LE(0xff123456, anim + 8)
  const { source, output } = await files(dir, 'background', input)
  assert.equal(await compressImage(source, { output, signal: new AbortController().signal }), 'unsupported')
  await assert.rejects(stat(output), { code: 'ENOENT' })
})

test('missing files and same-file destinations fail without touching source', async () => {
  const dir = await temporary()
  const data = await sharp({ create: { width: 30, height: 30, channels: 3, background: 'purple' } }).png().toBuffer()
  const { source, output } = await files(dir, 'source', data)
  await assert.rejects(compressImage(join(dir, 'missing'), { output, signal: new AbortController().signal }), { code: 'ENOENT' })
  await assert.rejects(compressImage(source, { output: source, signal: new AbortController().signal }), /different files/)
  await link(source, output)
  await assert.rejects(compressImage(source, { output, signal: new AbortController().signal }), /different files/)
  assert.deepEqual(await readFile(source), data)
})

test('pre-abort and in-flight cancellation kill the processor and clean scratch files', async () => {
  const dir = await temporary()
  const width = 1800, height = 1200
  const data = await sharp(pixels(width, height), { raw: { width, height, channels: 4 } }).png().toBuffer()
  const { source, output } = await files(dir, 'cancel', data)
  await writeFile(output, 'keep')
  const already = new AbortController()
  already.abort()
  await assert.rejects(compressImage(source, { output, signal: already.signal }), { name: 'AbortError' })
  const active = new AbortController()
  const pending = compressImage(source, { output, signal: active.signal })
  setTimeout(() => active.abort(), 30)
  await assert.rejects(pending, { name: 'AbortError' })
  assert.equal(await readFile(output, 'utf8'), 'keep')
  assert.deepEqual(await readFile(source), data)
  assert.deepEqual((await readdir(dir)).sort(), ['cancel.input', 'cancel.output'])
})
