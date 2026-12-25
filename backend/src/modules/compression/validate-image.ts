import { maxImageBytes } from './policy.js'
import { compareHeif } from './heif.js'
import { crc32 } from 'node:zlib'
import sharp, { type Metadata } from 'sharp'
import { check, collect, unsafe } from './validate-io.js'
import type { Asset } from './validate.js'

// These deliberately conservative limits include ALL animation frames. Sharp
// buffers its input and decoded output, so it is only used for small images,
// never for videos. A single validation slot is shared with video validation.
const MAX_PIXELS = 30_000_000
const MAX_FRAMES = 120

interface Density { x: number; y: number }
interface ImageFacts { exif: boolean; icc: boolean; xmp: boolean }
interface PngFacts extends ImageFacts { density?: Density }

function png(b: Buffer): PngFacts {
  if (b.length < 33 || !b.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) unsafe()
  let pos = 8, header = false, data = false, ended = false, afterData = false
  let density: Density | undefined
  const seen = new Set<string>()
  while (pos < b.length) {
    if (pos + 12 > b.length) unsafe()
    const n = b.readUInt32BE(pos), end = pos + 12 + n
    if (end > b.length || end < pos) unsafe()
    const type = b.toString('ascii', pos + 4, pos + 8)
    if (crc32(b.subarray(pos + 4, end - 4)) !== b.readUInt32BE(end - 4)) unsafe()
    if (type !== 'IDAT') { if (seen.has(type)) unsafe(); seen.add(type) }
    if (!header) {
      if (type !== 'IHDR' || n !== 13 || b[pos + 16] > 8) unsafe()
      header = true
    } else if (type === 'IDAT') {
      if (afterData) unsafe()
      data = true
    } else {
      if (data) afterData = true
      if (type === 'IEND') {
        if (n || !data || end !== b.length) unsafe()
        ended = true
      } else if (data) unsafe()
      else if (type === 'sRGB') {
        if (n !== 1 || b[pos + 8] > 3) unsafe()
      } else if (type === 'gAMA') {
        if (n !== 4 || b.readUInt32BE(pos + 8) !== 45455) unsafe()
      } else if (type === 'cHRM') {
        const srgb = [31270, 32900, 64000, 33000, 30000, 60000, 15000, 6000]
        if (n !== 32 || srgb.some((value, i) => b.readUInt32BE(pos + 8 + i * 4) !== value)) unsafe()
      } else if (type === 'pHYs') {
        if (n !== 9) unsafe()
        const x = b.readUInt32BE(pos + 8), y = b.readUInt32BE(pos + 12), unit = b[pos + 16]
        if (!x || !y || unit > 1 || (unit === 0 && x !== y) ||
            x > Math.floor(0xffffffff / 127) || y > Math.floor(0xffffffff / 127)) unsafe()
        if (unit === 1) density = { x, y }
      } else if (!['PLTE', 'tRNS', 'iCCP', 'eXIf'].includes(type)) {
        // Includes APNG, textual metadata, colour/gamma information and
        // unknown private chunks: do not silently throw them away.
        unsafe()
      }
    }
    pos = end
    if (ended) break
  }
  if (!ended) unsafe()
  if (density && seen.has('eXIf')) unsafe()
  return { density, exif: seen.has('eXIf'), icc: seen.has('iCCP'), xmp: false }
}

function jpeg(b: Buffer): ImageFacts {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) unsafe()
  let pos = 2, scan = false, sawScan = false
  let exif = false, xmp = false, iccTotal = 0
  const icc = new Set<number>()
  while (pos < b.length) {
    if (scan) {
      while (pos < b.length) {
        if (b[pos++] !== 0xff) continue
        while (pos < b.length && b[pos] === 0xff) pos++
        if (pos >= b.length) unsafe()
        const marker = b[pos]
        if (marker === 0 || (marker >= 0xd0 && marker <= 0xd7)) { pos++; continue }
        pos--; scan = false; break
      }
      if (scan) unsafe()
    }
    if (b[pos++] !== 0xff) unsafe()
    while (pos < b.length && b[pos] === 0xff) pos++
    if (pos >= b.length) unsafe()
    const marker = b[pos++]
    if (marker === 0xd9) {
      if (!sawScan || pos !== b.length || icc.size !== iccTotal) unsafe()
      return { exif, xmp, icc: iccTotal > 0 }
    }
    if (marker === 0xd8 || marker === 0 || (marker >= 0xd0 && marker <= 0xd7) || pos + 2 > b.length) unsafe()
    const n = b.readUInt16BE(pos), end = pos + n
    if (n < 2 || end > b.length) unsafe()
    const payload = b.subarray(pos + 2, end)
    if (marker === 0xe0) {
      // Reject embedded thumbnails and non-default JFIF physical density.
      if (payload.length !== 14 || payload.toString('binary', 0, 5) !== 'JFIF\0' || payload[7] !== 0 ||
          !payload.readUInt16BE(8) || payload.readUInt16BE(8) !== payload.readUInt16BE(10) || payload[12] || payload[13]) unsafe()
    } else if (marker === 0xe1) {
      if (payload.subarray(0, 6).equals(Buffer.from('Exif\0\0'))) { if (exif) unsafe(); exif = true }
      else if (payload.subarray(0, 29).equals(Buffer.from('http://ns.adobe.com/xap/1.0/\0'))) {
        if (xmp || /hdrgm|hdrgainmap|gain.?map|hdr.?headroom|hdr.?capacity|smpte.?2084|rec.?2100/i.test(payload.toString('utf8'))) unsafe()
        xmp = true
      } else unsafe()
    } else if (marker === 0xe2) {
      if (payload.length < 14 || !payload.subarray(0, 12).equals(Buffer.from('ICC_PROFILE\0'))) unsafe()
      const part = payload[12], total = payload[13]
      if (!part || !total || part > total || (iccTotal && iccTotal !== total) || icc.has(part)) unsafe()
      iccTotal = total; icc.add(part)
    } else if (marker === 0xee) {
      if (payload.length !== 12 || payload.toString('ascii', 0, 5) !== 'Adobe') unsafe()
    } else if ((marker >= 0xe3 && marker <= 0xef) || marker === 0xfe) unsafe()
    if (marker === 0xda) { sawScan = true; scan = true }
    pos = end
  }
  unsafe()
}

function gif(b: Buffer): number {
  if (b.length < 14 || !['GIF87a', 'GIF89a'].includes(b.toString('ascii', 0, 6))) unsafe()
  const width = b.readUInt16LE(6), height = b.readUInt16LE(8)
  if (!width || !height) unsafe()
  let pos = 13, frames = 0, pending = false, loop = false
  if (b[10] & 0x80) pos += 3 * (2 ** ((b[10] & 7) + 1))
  const blocks = () => {
    while (true) {
      if (pos >= b.length) unsafe()
      const n = b[pos++]
      if (!n) return
      pos += n
      if (pos > b.length) unsafe()
    }
  }
  while (pos < b.length) {
    const kind = b[pos++]
    if (kind === 0x3b) { if (pos !== b.length || !frames || pending || (frames === 1 && loop)) unsafe(); return frames }
    if (kind === 0x2c) {
      if (pos + 9 > b.length) unsafe()
      const x = b.readUInt16LE(pos), y = b.readUInt16LE(pos + 2), w = b.readUInt16LE(pos + 4), h = b.readUInt16LE(pos + 6)
      const packed = b[pos + 8]
      if (!w || !h || x + w > width || y + h > height || (packed & 0x18) || !(b[10] & 0x80) && !(packed & 0x80)) unsafe()
      pos += 9
      if (packed & 0x80) pos += 3 * (2 ** ((packed & 7) + 1))
      if (pos >= b.length || b[pos] < 2 || b[pos] > 8) unsafe()
      pos++ // LZW minimum code size
      blocks(); frames++; pending = false
    } else if (kind === 0x21) {
      if (pos >= b.length) unsafe()
      const type = b[pos++]
      if (type === 0xf9) {
        if (pending || pos + 6 > b.length || b[pos] !== 4 || b[pos + 5] !== 0 ||
            (b[pos + 1] & 0xe2) || ((b[pos + 1] >> 2) & 7) > 3) unsafe()
        pending = true
        pos += 6
      } else if (type === 0xff) {
        if (loop || pos + 17 > b.length || b[pos] !== 11 ||
            !['NETSCAPE2.0', 'ANIMEXTS1.0'].includes(b.toString('ascii', pos + 1, pos + 12)) ||
            b[pos + 12] !== 3 || b[pos + 13] !== 1 || b[pos + 16] !== 0) unsafe()
        loop = true; pos += 17
      } else unsafe() // comments, text and unrecognised application data
    } else unsafe()
    if (frames > MAX_FRAMES) unsafe()
  }
  unsafe()
}

interface WebpFacts extends ImageFacts { frames: number; lossless: boolean }
function webp(b: Buffer): WebpFacts {
  if (b.length < 20 || b.toString('ascii', 0, 4) !== 'RIFF' || b.toString('ascii', 8, 12) !== 'WEBP' ||
      b.readUInt32LE(4) + 8 !== b.length) unsafe()
  let pos = 12, frames = 0, image = 0, anim = 0, extended = 0, flags = 0, width = 0, height = 0, lossless = true
  const seen = new Set<string>()
  while (pos < b.length) {
    if (pos + 8 > b.length) unsafe()
    const type = b.toString('ascii', pos, pos + 4), n = b.readUInt32LE(pos + 4), end = pos + 8 + n + (n & 1)
    if (end > b.length || (n & 1 && b[end - 1] !== 0)) unsafe()
    if (!['VP8 ', 'VP8L', 'VP8X', 'ALPH', 'ANIM', 'ANMF', 'ICCP', 'EXIF', 'XMP '].includes(type)) unsafe()
    if (type !== 'ANMF') { if (seen.has(type)) unsafe(); seen.add(type) }
    if (type === 'VP8 ' || type === 'VP8L') {
      if (anim || (type === 'VP8L' && seen.has('ALPH'))) unsafe()
      if (type === 'VP8 ') lossless = false
      image++
    }
    if (type === 'VP8X') {
      if (n !== 10 || pos !== 12 || (b[pos + 8] & 0xc1) || b[pos + 9] || b[pos + 10] || b[pos + 11]) unsafe()
      flags = b[pos + 8]; width = b.readUIntLE(pos + 12, 3) + 1; height = b.readUIntLE(pos + 15, 3) + 1; extended++
    }
    if (type === 'ALPH' && (image || anim)) unsafe()
    if (type === 'ANIM') { if (n !== 6 || !extended || !(flags & 2) || image) unsafe(); anim++ }
    if (type === 'ANMF') {
      if (!anim || n < 24 || (b[pos + 23] & 0xfc)) unsafe()
      const x = b.readUIntLE(pos + 8, 3) * 2, y = b.readUIntLE(pos + 11, 3) * 2
      const w = b.readUIntLE(pos + 14, 3) + 1, h = b.readUIntLE(pos + 17, 3) + 1
      const delay = b.readUIntLE(pos + 20, 3)
      if (x + w > width || y + h > height || !delay || delay > 65535) unsafe()
      let sub = pos + 24, coded = 0, alpha = 0
      const subEnd = pos + 8 + n
      while (sub < subEnd) {
        if (sub + 8 > subEnd) unsafe()
        const t = b.toString('ascii', sub, sub + 4), len = b.readUInt32LE(sub + 4)
        if (t === 'VP8 ' || t === 'VP8L') {
          if (coded || (alpha && t === 'VP8L')) unsafe()
          if (t === 'VP8 ') lossless = false
          coded++
        } else if (t === 'ALPH') { if (coded || alpha) unsafe(); alpha++ }
        else unsafe()
        sub += 8 + len + (len & 1)
        if (sub > subEnd) unsafe()
      }
      if (sub !== subEnd || coded !== 1 || alpha > 1) unsafe()
      frames++
    }
    pos = end
  }
  if (pos !== b.length || frames > MAX_FRAMES || (frames ? image !== 0 || anim !== 1 || extended !== 1 : image !== 1 || anim !== 0) ||
      (!!(flags & 0x20) !== seen.has('ICCP')) || (!!(flags & 8) !== seen.has('EXIF')) ||
      (!!(flags & 4) !== seen.has('XMP ')) || (!!(flags & 2) !== !!frames) ||
      (!extended && (seen.has('ICCP') || seen.has('EXIF') || seen.has('XMP ') || seen.has('ALPH')))) unsafe()
  return { frames: frames || 1, lossless, exif: seen.has('EXIF'), icc: seen.has('ICCP'), xmp: seen.has('XMP ') }
}

// libvips may synthesize a small EXIF IFD even when the source has none. Only
// accept known derived fields, and verify physical PNG density as *exact*
// rationals. Unknown tags, thumbnails, IFDs and hidden nonzero bytes fail.
function generatedExif(exif: Buffer, width: number, height: number, density: Density | undefined, defaultDpi: number): void {
  const t = exif.subarray(exif.subarray(0, 6).equals(Buffer.from('Exif\0\0')) ? 6 : 0)
  if (t.length < 8 || t.length > 2048) unsafe()
  const order = t.toString('ascii', 0, 2)
  if (order !== 'II' && order !== 'MM') unsafe()
  const used = new Uint8Array(t.length)
  const mark = (pos: number, length: number) => {
    if (!Number.isSafeInteger(pos) || pos < 0 || length < 0 || pos + length > t.length) unsafe()
    for (let i = pos; i < pos + length; i++) { if (used[i]) unsafe(); used[i] = 1 }
  }
  const u16 = (pos: number) => { if (pos + 2 > t.length) unsafe(); return order === 'II' ? t.readUInt16LE(pos) : t.readUInt16BE(pos) }
  const u32 = (pos: number) => { if (pos + 4 > t.length) unsafe(); return order === 'II' ? t.readUInt32LE(pos) : t.readUInt32BE(pos) }
  mark(0, 8)
  if (u16(2) !== 42) unsafe()
  let haveX = false, haveY = false, haveUnit = false
  const directory = (offset: number, sub: boolean) => {
    const count = u16(offset)
    if (count > 16) unsafe()
    mark(offset, 2 + count * 12 + 4)
    const tags = new Set<number>()
    for (let i = 0; i < count; i++) {
      const at = offset + 2 + i * 12, tag = u16(at), type = u16(at + 2), n = u32(at + 4)
      if (tags.has(tag)) unsafe()
      tags.add(tag)
      if (!sub && (tag === 0x11a || tag === 0x11b)) {
        if (type !== 5 || n !== 1) unsafe()
        const value = u32(at + 8); mark(value, 8)
        const numerator = u32(value), denominator = u32(value + 4)
        const ppm = tag === 0x11a ? density?.x : density?.y
        if (!denominator || (ppm !== undefined
          ? BigInt(numerator) * 5000n !== BigInt(ppm) * 127n * BigInt(denominator)
          : BigInt(numerator) !== BigInt(defaultDpi) * BigInt(denominator))) unsafe()
        if (tag === 0x11a) haveX = true; else haveY = true
      } else if (!sub && tag === 0x8769) {
        if (type !== 4 || n !== 1) unsafe()
        directory(u32(at + 8), true)
      } else if (!sub && [0x112, 0x128, 0x213].includes(tag)) {
        if (type !== 3 || n !== 1 || u16(at + 8) !== (tag === 0x128 ? 2 : 1)) unsafe()
        if (tag === 0x128) haveUnit = true
      } else if (sub && (tag === 0xa002 || tag === 0xa003)) {
        if (type !== 4 || n !== 1 || u32(at + 8) !== (tag === 0xa002 ? width : height)) unsafe()
      } else if (sub && tag === 0xa001) {
        if (type !== 3 || n !== 1 || ![1, 0xffff].includes(u16(at + 8))) unsafe()
      } else if (sub && [0x9000, 0xa000, 0x9101].includes(tag)) {
        const raw = t.subarray(at + 8, at + 12)
        if (type !== 7 || n !== 4 || (tag === 0x9000 && !['0210', '0220', '0230', '0231', '0232'].includes(raw.toString('ascii'))) ||
            (tag === 0xa000 && raw.toString('ascii') !== '0100') ||
            (tag === 0x9101 && !raw.equals(Buffer.from([1, 2, 3, 0])))) unsafe()
      } else unsafe()
    }
    if (u32(offset + 2 + count * 12) !== 0) unsafe()
  }
  directory(u32(4), false)
  if ((haveX || haveY || haveUnit || density) && !(haveX && haveY && haveUnit)) unsafe()
  for (let i = 0; i < t.length; i++) if (!used[i] && t[i] !== 0) unsafe()
}

function equivalentMetadata(a: Metadata, b: Metadata, density?: Density): void {
  for (const key of ['icc', 'xmp', 'iptc', 'tifftagPhotoshop'] as const) {
    const x = a[key], y = b[key]
    if (x ? !y || !x.equals(y) : !!y) unsafe()
  }
  if (a.exif ? !b.exif || !a.exif.equals(b.exif) : density && !b.exif) unsafe()
  if (!a.exif && b.exif) generatedExif(b.exif, a.width, a.pageHeight ?? a.height, density, a.density ?? 72)
  if ((a.orientation ?? 1) !== (b.orientation ?? 1) || a.hasProfile !== b.hasProfile ||
      (a.comments?.length ?? 0) || (b.comments?.length ?? 0)) unsafe()
}

async function decode(bytes: Buffer, expected: string, frames: number, signal: AbortSignal): Promise<{ meta: Metadata; pixels: Buffer }> {
  check(signal)
  const options = { animated: true, failOn: 'warning' as const, limitInputPixels: MAX_PIXELS }
  let meta: Metadata, pixels: Buffer
  try {
    meta = await sharp(bytes, options).timeout({ seconds: 15 }).metadata()
    check(signal)
    const pages = meta.pages ?? 1, width = meta.width, height = meta.pageHeight ?? meta.height
    if (meta.format !== expected || !Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0 ||
        width > 16383 || height > 16383 || meta.height !== height * pages ||
        !Number.isInteger(pages) || pages !== frames || pages > MAX_FRAMES || width * height * pages > MAX_PIXELS ||
        meta.depth !== 'uchar' || !['srgb', 'rgb', 'b-w'].includes(meta.space) || (meta.bitsPerSample ?? 8) > 8 ||
        meta.subifds || meta.levels?.length || meta.iptc || meta.tifftagPhotoshop || (meta.hasProfile && !meta.icc) ||
        (meta.orientation !== undefined && (!Number.isInteger(meta.orientation) || meta.orientation < 1 || meta.orientation > 8))) unsafe()
    if (pages > 1 && (!Array.isArray(meta.delay) || meta.delay.length !== pages ||
        meta.delay.some(d => !Number.isInteger(d) || d <= 0))) unsafe()
    pixels = await sharp(bytes, options).toColourspace('srgb').ensureAlpha().raw().timeout({ seconds: 15 }).toBuffer()
    if (pixels.length !== width * height * pages * 4) unsafe()
  } catch { unsafe() }
  check(signal)
  return { meta, pixels }
}

export async function validateImage(source: Asset, output: Asset, expectedHash: string, signal: AbortSignal): Promise<void> {
  if (source.size > maxImageBytes || output.size > maxImageBytes || output.mimeType !== 'image/webp') unsafe()
  if (['image/heic', 'image/heif', 'image/avif'].includes(source.mimeType)) {
    const original = await collect(source, signal), candidate = await collect(output, signal)
    if (candidate.hash !== expectedHash || webp(candidate.bytes).frames !== 1) unsafe()
    await compareHeif(original.bytes, source.mimeType, candidate.bytes, signal)
    return
  }
  const format = ({ 'image/jpeg': 'jpeg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp' } as Record<string, string>)[source.mimeType]
  if (!format) unsafe()
  const original = await collect(source, signal), candidate = await collect(output, signal)
  if (candidate.hash !== expectedHash) unsafe()
  let sourceFrames = 1, density: Density | undefined, lossless = format !== 'jpeg'
  let sourceFacts: ImageFacts = { exif: false, icc: false, xmp: false }
  if (format === 'png') { const facts = png(original.bytes); density = facts.density; sourceFacts = facts }
  else if (format === 'jpeg') sourceFacts = jpeg(original.bytes)
  else if (format === 'gif') sourceFrames = gif(original.bytes)
  else { const facts = webp(original.bytes); sourceFrames = facts.frames; lossless = facts.lossless; sourceFacts = facts }
  const outputFacts = webp(candidate.bytes), outputFrames = outputFacts.frames
  const a = await decode(original.bytes, format, sourceFrames, signal)
  const b = await decode(candidate.bytes, 'webp', outputFrames, signal)
  for (const [meta, facts] of [[a.meta, sourceFacts], [b.meta, outputFacts]] as const) {
    if (!!meta.exif !== facts.exif || !!meta.icc !== facts.icc || !!meta.xmp !== facts.xmp) unsafe()
  }
  if (a.meta.width !== b.meta.width || (a.meta.pageHeight ?? a.meta.height) !== (b.meta.pageHeight ?? b.meta.height) ||
      sourceFrames !== outputFrames || (a.meta.loop ?? 0) !== (b.meta.loop ?? 0) ||
      JSON.stringify(a.meta.delay ?? []) !== JSON.stringify(b.meta.delay ?? [])) unsafe()
  equivalentMetadata(a.meta, b.meta, density)
  // PNG, GIF and lossless WebP are lossless graphics: require identical decoded
  // RGBA. JPEG may be recompressed lossily, but require global and per-frame
  // similarity, plus exact alpha. This is not a proof of provenance.
  const perFrame = a.pixels.length / sourceFrames
  for (let start = 0; start < a.pixels.length; start += perFrame) {
    let difference = 0, bad = 0
    for (let i = start; i < start + perFrame; i += 4) {
      if (a.pixels[i + 3] !== b.pixels[i + 3]) unsafe()
      for (let c = 0; c < 3; c++) {
        const d = Math.abs(a.pixels[i + c] - b.pixels[i + c])
        if (lossless && d) unsafe()
        difference += d
        if (d > 45) bad++
      }
    }
    const samples = perFrame / 4 * 3
    if (difference > samples * 16 || bad > samples * 0.1) unsafe()
  }
}
