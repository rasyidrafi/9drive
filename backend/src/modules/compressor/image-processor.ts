import { createHash } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { crc32 } from 'node:zlib'
import sharp, { type Metadata, type Sharp } from 'sharp'

// Conservative limits apply to the whole animation, not each frame. Parsing
// is bounded as well; this process is additionally killed by its caller on
// cancellation or timeout. Nothing here changes the application's sharp pool.
const MAX_INPUT_BYTES = 64 * 1024 * 1024
const MAX_PIXELS = 30_000_000
const MAX_FRAMES = 120
const MAX_EDGE = 16_383 // WebP's actual maximum canvas dimension.

class UnsupportedImage extends Error {}
function unsupported(): never { throw new UnsupportedImage() }

type Facts = {
  format: 'jpeg' | 'png' | 'gif' | 'webp'
  lossless: boolean
  exif?: boolean
  icc?: boolean
  xmp?: boolean
  frames?: number
  delays?: number[]
  loop?: number
  background?: number
  density?: { x: number; y: number }
}

function hdrMetadata(data: Buffer): boolean {
  // ICC descriptions are frequently UTF-16; removing NULs also detects their
  // common ASCII subset. False positives deliberately keep the original.
  const text = data.toString('utf8').replace(/\0/g, '')
  return /hdrgm|ultrahdr|hdrgainmap|gain.?map|hdr.?headroom|hdr.?capacity|(?:smpte|st).?2084|(?:rec|bt).?2100|\bhlg\b/i.test(text)
}

function checkIcc(profile: Buffer): void {
  if (profile.length < 132 || profile.readUInt32BE(0) !== profile.length ||
      profile.toString('ascii', 36, 40) !== 'acsp' || hdrMetadata(profile)) unsupported()
  const tags = profile.readUInt32BE(128)
  if (tags > 1024 || 132 + tags * 12 > profile.length) unsupported()
  for (let i = 0; i < tags; i++) {
    const at = 132 + i * 12
    const tag = profile.toString('ascii', at, at + 4)
    const offset = profile.readUInt32BE(at + 4)
    const length = profile.readUInt32BE(at + 8)
    if (offset > profile.length || length > profile.length - offset || tag === 'cicp' || tag === 'lumi') unsupported()
  }
}

function inspectJpeg(data: Buffer): Facts {
  let at = 2
  let scan = false
  let sawScan = false
  let sawEnd = false
  let exif = false
  let xmp = false
  let iccTotal = 0
  const iccParts = new Set<number>()
  while (at < data.length) {
    if (scan) {
      const markerAt = data.indexOf(0xff, at)
      if (markerAt < 0) unsupported()
      at = markerAt
    }
    if (data[at++] !== 0xff) unsupported()
    while (at < data.length && data[at] === 0xff) at++
    if (at >= data.length) unsupported()
    const marker = data[at++]
    if (scan && (marker === 0 || (marker >= 0xd0 && marker <= 0xd7))) continue
    scan = false
    if (marker === 0xd9) { sawEnd = true; break }
    if (marker === 0 || marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 1 || at + 2 > data.length) unsupported()
    const length = data.readUInt16BE(at)
    if (length < 2 || at + length > data.length) unsupported()
    const payload = data.subarray(at + 2, at + length)
    at += length
    if (marker === 0xda) { sawScan = true; scan = true; continue }
    if ((marker >= 0xc0 && marker <= 0xcf) && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      if (payload.length < 6 || payload[0] !== 8) unsupported()
    }
    if (marker === 0xe0) {
      // JFXX thumbnails and non-square/physical JFIF density have no direct
      // WebP equivalent. Do not discard them silently.
      if (payload.length !== 14 || payload.toString('binary', 0, 5) !== 'JFIF\0' ||
          payload[7] !== 0 || !payload.readUInt16BE(8) ||
          payload.readUInt16BE(8) !== payload.readUInt16BE(10) || payload[12] || payload[13]) unsupported()
    } else if (marker === 0xe1) {
      if (payload.subarray(0, 6).equals(Buffer.from('Exif\0\0'))) {
        if (exif) unsupported()
        exif = true
      } else if (payload.toString('binary', 0, 29) === 'http://ns.adobe.com/xap/1.0/\0') {
        if (xmp || hdrMetadata(payload)) unsupported()
        xmp = true
      } else unsupported() // including extended XMP
    } else if (marker === 0xe2) {
      // Reject MPF/Ultra HDR, gain maps, and every other auxiliary APP2.
      if (payload.length < 14 || payload.toString('binary', 0, 12) !== 'ICC_PROFILE\0') unsupported()
      const part = payload[12]
      const total = payload[13]
      if (!part || !total || part > total || (iccTotal && iccTotal !== total) || iccParts.has(part)) unsupported()
      iccTotal = total
      iccParts.add(part)
    } else if (marker === 0xee) {
      if (payload.length !== 12 || payload.toString('ascii', 0, 5) !== 'Adobe') unsupported()
    } else if ((marker >= 0xe0 && marker <= 0xef) || marker === 0xfe) {
      unsupported() // Unrepresented app metadata or comments.
    }
  }
  if (!sawScan || !sawEnd || at !== data.length || iccParts.size !== iccTotal) unsupported()
  return { format: 'jpeg', lossless: false, exif, xmp, icc: iccTotal > 0 }
}

function inspectPng(data: Buffer): Facts {
  let at = 8
  let count = 0
  let end = false
  let exif = false
  let icc = false
  let idat = false
  let afterIdat = false
  let density: Facts['density']
  const once = new Set<string>()
  while (at < data.length) {
    if (at + 12 > data.length) unsupported()
    const length = data.readUInt32BE(at)
    if (length > data.length - at - 12) unsupported()
    const tag = data.toString('ascii', at + 4, at + 8)
    const body = data.subarray(at + 8, at + 8 + length)
    if (crc32(data.subarray(at + 4, at + 8 + length)) !== data.readUInt32BE(at + 8 + length)) unsupported()
    at += length + 12
    if (count++ === 0 && tag !== 'IHDR') unsupported()
    if (tag !== 'IDAT') {
      if (once.has(tag)) unsupported()
      once.add(tag)
    }
    if (tag === 'IHDR') {
      if (length !== 13 || body[8] > 8) unsupported()
    } else if (tag === 'IDAT') {
      if (afterIdat) unsupported()
      idat = true
    } else if (tag === 'IEND') {
      if (length !== 0 || !idat || at !== data.length) unsupported()
      end = true
      break
    } else if (idat) {
      afterIdat = true
      unsupported() // Conservatively reject post-image metadata.
    } else if (tag === 'iCCP') {
      icc = true
    } else if (tag === 'eXIf') {
      exif = true
    } else if (tag === 'sRGB') {
      // Non-default rendering intents have nowhere to live in WebP without
      // manufacturing an ICC profile, so keep those originals instead.
      if (length !== 1 || body[0] !== 0) unsupported()
    } else if (tag === 'gAMA') {
      // Only the standard sRGB transfer curve can be represented without an
      // ICC profile. Never reinterpret HDR or arbitrary gamma as sRGB.
      if (length !== 4 || body.readUInt32BE() !== 45455) unsupported()
    } else if (tag === 'cHRM') {
      const srgb = [31270, 32900, 64000, 33000, 30000, 60000, 15000, 6000]
      if (length !== 32 || srgb.some((value, i) => body.readUInt32BE(i * 4) !== value)) unsupported()
    } else if (tag === 'pHYs') {
      if (length !== 9) unsupported()
      const x = body.readUInt32BE(0)
      const y = body.readUInt32BE(4)
      const unit = body[8]
      if (!x || !y || unit > 1 || (unit === 0 && x !== y) ||
          x > Math.floor(0xffffffff / 127) || y > Math.floor(0xffffffff / 127)) unsupported()
      if (unit === 1) {
        // Convert pixels/metre to exact rational pixels/inch in output EXIF.
        density = { x, y }
      }
    } else if (!['PLTE', 'IDAT', 'tRNS'].includes(tag)) {
      // Includes APNG control/data, textual metadata, cICP/HDR and unknown
      // ancillary chunks. In particular never encode the first APNG frame.
      unsupported()
    }
  }
  if (!end || !once.has('IHDR') || !idat) unsupported()
  if (density && exif) unsupported() // Potentially conflicting resolutions.
  // PNG gamma/primaries alone are not exactly the sRGB transfer function;
  // an explicit sRGB declaration or retained ICC profile is needed.
  if ((once.has('gAMA') || once.has('cHRM')) && !once.has('sRGB') && !icc) unsupported()
  return { format: 'png', lossless: true, exif, icc, density }
}

function inspectGif(data: Buffer): Facts {
  if (data.length < 13) unsupported()
  const width = data.readUInt16LE(6)
  const height = data.readUInt16LE(8)
  if (!width || !height) unsupported()
  const globalTable = data[10] & 0x80 ? 3 * (1 << ((data[10] & 7) + 1)) : 0
  let at = 13 + globalTable
  if (at > data.length) unsupported()
  let pending: number | undefined
  let loop: number | undefined
  let ended = false
  const delays: number[] = []
  function skipBlocks(): void {
    for (;;) {
      if (at >= data.length) unsupported()
      const length = data[at++]
      if (!length) return
      if (length > data.length - at) unsupported()
      at += length
    }
  }
  while (at < data.length) {
    const tag = data[at++]
    if (tag === 0x3b) { ended = true; break }
    if (tag === 0x21) {
      if (at >= data.length) unsupported()
      const extension = data[at++]
      if (extension === 0xf9) {
        if (pending !== undefined || at + 6 > data.length || data[at] !== 4 || data[at + 5] !== 0) unsupported()
        const flags = data[at + 1]
        if ((flags & 0xe2) !== 0 || ((flags >> 2) & 7) > 3) unsupported() // reserved/user input/disposal
        pending = data.readUInt16LE(at + 2) * 10
        at += 6
      } else if (extension === 0xff) {
        if (loop !== undefined || at + 16 > data.length || data[at] !== 11 ||
            !['NETSCAPE2.0', 'ANIMEXTS1.0'].includes(data.toString('ascii', at + 1, at + 12)) ||
            data[at + 12] !== 3 || data[at + 13] !== 1 || data[at + 16] !== 0) unsupported()
        const repeats = data.readUInt16LE(at + 14)
        loop = repeats === 0 ? 0 : repeats + 1
        if (loop > 65535) unsupported()
        at += 17
      } else {
        // Comment, plain text, XMP and unknown application extensions cannot
        // all be represented in WebP (plain text may also draw pixels).
        unsupported()
      }
      continue
    }
    if (tag !== 0x2c || at + 9 > data.length) unsupported()
    const x = data.readUInt16LE(at)
    const y = data.readUInt16LE(at + 2)
    const w = data.readUInt16LE(at + 4)
    const h = data.readUInt16LE(at + 6)
    const flags = data[at + 8]
    if (!w || !h || x + w > width || y + h > height || (flags & 0x18)) unsupported()
    const localTable = flags & 0x80 ? 3 * (1 << ((flags & 7) + 1)) : 0
    if (!globalTable && !localTable) unsupported()
    at += 9 + localTable
    if (at >= data.length || data[at] < 2 || data[at] > 8) unsupported()
    at++
    skipBlocks()
    delays.push(pending ?? 0)
    if (delays.length > MAX_FRAMES) unsupported()
    pending = undefined
  }
  if (!ended || at !== data.length || pending !== undefined || !delays.length) unsupported()
  if (delays.length > 1 && delays.some((delay) => delay <= 0 || delay > 65535)) unsupported()
  // libvips represents a one-frame GIF's delay/loop as GIF animation metadata,
  // but writes a static WebP without either. Do not silently erase it.
  if (delays.length === 1) unsupported()
  return { format: 'gif', lossless: true, frames: delays.length, delays, loop: loop ?? 1 }
}

type WebpChunk = { tag: string; body: Buffer; next: number }
function webpChunk(data: Buffer, at: number, end: number): WebpChunk {
  if (at + 8 > end) unsupported()
  const length = data.readUInt32LE(at + 4)
  const next = at + 8 + length + (length & 1)
  if (next > end) unsupported()
  return { tag: data.toString('ascii', at, at + 4), body: data.subarray(at + 8, at + 8 + length), next }
}

function inspectWebp(data: Buffer): Facts {
  if (data.length < 12 || data.toString('ascii', 8, 12) !== 'WEBP' || data.readUInt32LE(4) + 8 !== data.length) unsupported()
  let at = 12
  let vp8x = false
  let anim = false
  let still = false
  let lossless = true
  let exif = false
  let icc = false
  let xmp = false
  let background: number | undefined
  let loop: number | undefined
  let canvasWidth = 0
  let canvasHeight = 0
  let flags = 0
  const delays: number[] = []
  const once = new Set<string>()
  while (at < data.length) {
    const c = webpChunk(data, at, data.length)
    at = c.next
    if (c.tag !== 'ANMF') {
      if (once.has(c.tag)) unsupported()
      once.add(c.tag)
    }
    if (c.tag === 'VP8X') {
      if (vp8x || c.body.length !== 10 || (c.body[0] & 0xc1) || c.body[1] || c.body[2] || c.body[3]) unsupported()
      vp8x = true
      flags = c.body[0]
      canvasWidth = c.body.readUIntLE(4, 3) + 1
      canvasHeight = c.body.readUIntLE(7, 3) + 1
    } else if (c.tag === 'ICCP') {
      icc = true
    } else if (c.tag === 'EXIF') {
      exif = true
    } else if (c.tag === 'XMP ') {
      if (hdrMetadata(c.body)) unsupported()
      xmp = true
    } else if (c.tag === 'ANIM') {
      if (!vp8x || !(flags & 2) || c.body.length !== 6) unsupported()
      anim = true
      background = c.body.readUInt32LE(0)
      loop = c.body.readUInt16LE(4)
    } else if (c.tag === 'ANMF') {
      if (!anim || c.body.length < 16 || (c.body[15] & 0xfc)) unsupported()
      const x = c.body.readUIntLE(0, 3) * 2
      const y = c.body.readUIntLE(3, 3) * 2
      const w = c.body.readUIntLE(6, 3) + 1
      const h = c.body.readUIntLE(9, 3) + 1
      const delay = c.body.readUIntLE(12, 3)
      if (x + w > canvasWidth || y + h > canvasHeight || !delay || delay > 65535) unsupported()
      let subAt = 16
      let image = false
      let alpha = false
      while (subAt < c.body.length) {
        const sub = webpChunk(c.body, subAt, c.body.length)
        subAt = sub.next
        if (sub.tag === 'ALPH') {
          if (alpha || image) unsupported()
          alpha = true
        } else if (sub.tag === 'VP8 ' || sub.tag === 'VP8L') {
          if (image || (alpha && sub.tag === 'VP8L')) unsupported()
          image = true
          if (sub.tag === 'VP8 ') lossless = false
        } else unsupported()
      }
      if (!image) unsupported()
      delays.push(delay)
      if (delays.length > MAX_FRAMES) unsupported()
    } else if (c.tag === 'ALPH') {
      if (still || anim) unsupported()
    } else if (c.tag === 'VP8 ' || c.tag === 'VP8L') {
      if (still || anim || (c.tag === 'VP8L' && once.has('ALPH'))) unsupported()
      still = true
      if (c.tag === 'VP8 ') lossless = false
    } else unsupported()
  }
  if (anim ? (still || !delays.length) : (!still || delays.length > 0 || (flags & 2))) unsupported()
  if ((icc || exif || xmp || anim || once.has('ALPH')) && !vp8x) unsupported()
  if (!!(flags & 0x20) !== icc || !!(flags & 8) !== exif || !!(flags & 4) !== xmp) unsupported()
  return { format: 'webp', lossless, exif, icc, xmp, frames: anim ? delays.length : 1, delays, loop, background }
}

function inspect(data: Buffer): Facts {
  if (data.length >= 2 && data[0] === 0xff && data[1] === 0xd8) return inspectJpeg(data)
  if (data.length >= 8 && data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return inspectPng(data)
  if (data.length >= 6 && ['GIF87a', 'GIF89a'].includes(data.toString('ascii', 0, 6))) return inspectGif(data)
  if (data.length >= 4 && data.toString('ascii', 0, 4) === 'RIFF') return inspectWebp(data)
  // HEIF/HEIC (including gain maps, depth/auxiliary images and HDR), APNG,
  // TIFF, SVG and all other formats are intentionally not guessed from a
  // primary decoded frame. HEIC requires both a HEVC-enabled libheif and a
  // complete, independently tested auxiliary/HDR/metadata verifier.
  return unsupported()
}

function checkMetadata(meta: Metadata, facts: Facts): { frames: number; width: number; height: number } {
  if (meta.format !== facts.format || meta.depth !== 'uchar' ||
      !['srgb', 'rgb', 'b-w'].includes(meta.space) ||
      (meta.bitsPerSample !== undefined && meta.bitsPerSample > 8) ||
      meta.iptc || meta.tifftagPhotoshop || meta.comments?.length || meta.subifds || meta.levels?.length) unsupported()
  if (!!meta.exif !== !!facts.exif || !!meta.icc !== !!facts.icc || !!meta.xmp !== !!facts.xmp ||
      (meta.hasProfile && !meta.icc) || (meta.orientation !== undefined && (meta.orientation < 1 || meta.orientation > 8))) unsupported()
  if (meta.xmp && hdrMetadata(meta.xmp)) unsupported()
  if (meta.icc) checkIcc(meta.icc)
  const frames = meta.pages ?? 1
  const width = meta.width
  const height = frames > 1 ? meta.pageHeight : meta.height
  if (!Number.isInteger(frames) || frames < 1 || frames > MAX_FRAMES || !width || !height ||
      width > MAX_EDGE || height > MAX_EDGE || width * height * frames > MAX_PIXELS ||
      meta.height !== height * frames || (facts.frames !== undefined && frames !== facts.frames)) unsupported()
  if (frames > 1 && (!facts.delays || !meta.delay || facts.delays.length !== frames ||
      meta.delay.length !== frames || facts.delays.some((delay, i) => delay !== meta.delay?.[i]) ||
      facts.loop !== meta.loop)) unsupported()
  return { frames, width, height }
}

// Read just the three resolution tags from the WebP EXIF. We verify the exact
// rationals rather than rounding the source's pixels/metre to an integer DPI.
function checkDensity(exif: Buffer | undefined, density: { x: number; y: number }): void {
  if (!exif) unsupported()
  const tiff = exif.subarray(exif.subarray(0, 6).equals(Buffer.from('Exif\0\0')) ? 6 : 0)
  if (tiff.length < 8) unsupported()
  const endian = tiff.toString('ascii', 0, 2)
  if (endian !== 'II' && endian !== 'MM') unsupported()
  const u16 = (at: number) => endian === 'II' ? tiff.readUInt16LE(at) : tiff.readUInt16BE(at)
  const u32 = (at: number) => endian === 'II' ? tiff.readUInt32LE(at) : tiff.readUInt32BE(at)
  if (u16(2) !== 42) unsupported()
  const offset = u32(4)
  if (offset + 2 > tiff.length) unsupported()
  const count = u16(offset)
  if (offset + 2 + count * 12 + 4 > tiff.length) unsupported()
  let x = false
  let y = false
  let unit = false
  for (let i = 0; i < count; i++) {
    const at = offset + 2 + 12 * i
    const tag = u16(at)
    if (tag === 0x128) {
      if (u16(at + 2) !== 3 || u32(at + 4) !== 1 || u16(at + 8) !== 2) unsupported()
      unit = true
    } else if (tag === 0x11a || tag === 0x11b) {
      if (u16(at + 2) !== 5 || u32(at + 4) !== 1) unsupported()
      const valueAt = u32(at + 8)
      if (valueAt + 8 > tiff.length) unsupported()
      const numerator = u32(valueAt)
      const denominator = u32(valueAt + 4)
      const original = tag === 0x11a ? density.x : density.y
      if (!denominator || BigInt(numerator) * 5000n !== BigInt(original) * 127n * BigInt(denominator)) unsupported()
      if (tag === 0x11a) x = true
      else y = true
    }
  }
  if (!x || !y || !unit) unsupported()
}

function sameBuffer(a: Buffer | undefined, b: Buffer | undefined): boolean {
  return !a || (!!b && a.equals(b))
}

async function pixelHash(path: string, animated: boolean, alphaOnly: boolean): Promise<string> {
  const hash = createHash('sha256')
  const pixels = sharp(path, { animated, failOn: 'warning', limitInputPixels: MAX_PIXELS })
    .toColourspace('srgb').ensureAlpha().raw().timeout({ seconds: 100 })
  let offset = 0
  for await (const value of pixels) {
    const chunk = value as Buffer
    if (alphaOnly) {
      const alpha = Buffer.allocUnsafe(Math.ceil(chunk.length / 4))
      let count = 0
      for (let i = 0; i < chunk.length; i++) if ((offset + i) % 4 === 3) alpha[count++] = chunk[i]
      hash.update(alpha.subarray(0, count))
    } else hash.update(chunk)
    offset += chunk.length
  }
  return hash.digest('hex')
}

function isBadImage(error: unknown): boolean {
  if ((error as NodeJS.ErrnoException)?.code) return false
  const message = error instanceof Error ? error.message : ''
  return /corrupt|truncat|invalid|unsupported|not supported|bad (?:seek|image|data)|premature end|decode|decoder|out of order|insufficient image data|unexpected end|pixel limit|crc error|checksum|\bIDAT\b.*(?:error|stream)/i.test(message)
}

async function processImage(input: string, output: string): Promise<'encoded' | 'unsupported'> {
  try {
    const sourceStat = await stat(input, { bigint: true })
    if (!sourceStat.isFile() || sourceStat.size <= 0n || sourceStat.size > BigInt(MAX_INPUT_BYTES)) unsupported()
    const facts = inspect(await readFile(input))
    let source: Metadata
    try {
      source = await sharp(input, { animated: true, failOn: 'warning', limitInputPixels: MAX_PIXELS }).metadata()
    } catch (error) {
      if (isBadImage(error)) unsupported()
      throw error
    }
    const geometry = checkMetadata(source, facts)
    let image: Sharp = sharp(input, { animated: geometry.frames > 1, failOn: 'warning', limitInputPixels: MAX_PIXELS })
      .timeout({ seconds: 100 })
    // keepMetadata()/keepExif() synthesize EXIF even when none was present;
    // on animations their synthetic Y dimension is the entire stacked image.
    // Keep only metadata actually present, except the explicit pHYs mapping.
    if (source.exif) image = image.keepExif()
    if (source.icc) image = image.keepIccProfile()
    if (source.xmp) image = image.keepXmp()
    if (facts.density) {
      image = image.withExifMerge({ IFD0: {
        XResolution: `${facts.density.x * 127}/5000`,
        YResolution: `${facts.density.y * 127}/5000`,
        ResolutionUnit: '2',
      } })
    }
    try {
      await image.webp({
        lossless: facts.lossless, quality: 82, alphaQuality: 100, effort: 4,
        smartSubsample: !facts.lossless,
        ...(geometry.frames > 1 ? { delay: facts.delays, loop: facts.loop } : {}),
      }).toFile(output)
    } catch (error) {
      if (isBadImage(error)) unsupported()
      throw error
    }
    const outputStat = await stat(output, { bigint: true })
    // The caller will discard an insufficient result. No need to decode it a
    // second time, and in particular no need to read a bloated output in RAM.
    if (outputStat.size <= 0n || outputStat.size * 100n > sourceStat.size * 95n) return 'encoded'
    const encodedFacts = inspectWebp(await readFile(output))
    const encoded = await sharp(output, { animated: true, failOn: 'warning', limitInputPixels: MAX_PIXELS }).metadata()
    const outGeometry = checkMetadata(encoded, encodedFacts)
    if (outGeometry.width !== geometry.width || outGeometry.height !== geometry.height || outGeometry.frames !== geometry.frames ||
        (source.orientation ?? 1) !== (encoded.orientation ?? 1) || !sameBuffer(source.exif, encoded.exif) ||
        !sameBuffer(source.icc, encoded.icc) || !sameBuffer(source.xmp, encoded.xmp) ||
        (geometry.frames > 1 && (facts.loop !== encodedFacts.loop ||
          facts.delays?.some((delay, i) => delay !== encodedFacts.delays?.[i]))) ||
        (facts.format === 'webp' && geometry.frames > 1 && facts.background !== encodedFacts.background)) unsupported()
    if (facts.density) checkDensity(encoded.exif, facts.density)
    // Verify complete composed frames, not a thumbnail or just frame zero.
    // Lossless graphics must round-trip exactly; lossy alpha must also survive.
    if (facts.lossless || source.hasAlpha) {
      const alphaOnly = !facts.lossless
      const originalHash = await pixelHash(input, geometry.frames > 1, alphaOnly)
      const encodedHash = await pixelHash(output, geometry.frames > 1, alphaOnly)
      if (originalHash !== encodedHash) unsupported()
    } else await pixelHash(output, geometry.frames > 1, false) // Decode every output frame, even for opaque photos.
    return 'encoded'
  } catch (error) {
    if (error instanceof UnsupportedImage || isBadImage(error)) return 'unsupported'
    throw error
  }
}

sharp.concurrency(1)
sharp.cache({ memory: 32, files: 0, items: 0 })
process.once('message', async (message: unknown) => {
  const request = message as { input?: unknown; output?: unknown }
  try {
    if (!request || typeof request.input !== 'string' || typeof request.output !== 'string') throw new Error('Invalid image processor request')
    const result = await processImage(request.input, request.output)
    process.send?.({ result }, () => process.disconnect?.())
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code
    // Avoid leaking local paths or image metadata through worker diagnostics.
    process.send?.({ error: 'Image processing failed', ...(code ? { code } : {}) }, () => process.disconnect?.())
  }
})
