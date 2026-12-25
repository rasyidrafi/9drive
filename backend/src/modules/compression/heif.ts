import { spawn } from 'node:child_process'
import { open, readFile } from 'node:fs/promises'
import sharp from 'sharp'

// HEIF is an item graph, not necessarily a single picture. Support only an
// explicit one-item, 8-bit SDR subset. Grids, EXIF, gain maps, rotation,
// alpha, depth, sequences, embedded profiles and unknown properties must not
// silently disappear during conversion. The worker and verifier each decode
// their own copy of the original; no worker-provided dimensions are trusted.
function unsupported(): never { throw new Error('Unsupported HEIF image.') }
function boxes(bytes: Buffer, allowed: string[]) {
  const items = new Map<string, Buffer>()
  for (let pos = 0; pos < bytes.length;) {
    if (pos + 8 > bytes.length) unsupported()
    const size = bytes.readUInt32BE(pos)
    const key = bytes.toString('latin1', pos + 4, pos + 8)
    if (size < 8 || pos + size > bytes.length || !allowed.includes(key) || items.has(key)) unsupported()
    items.set(key, bytes.subarray(pos + 8, pos + size))
    pos += size
  }
  return (key: string) => items.get(key) ?? unsupported()
}

function geometry(bytes: Buffer, mime: string) {
  if (bytes.length > 64 * 1024 * 1024) unsupported()
  const root = boxes(bytes, ['ftyp','meta','mdat'])
  const brand = root('ftyp').toString('latin1', 0, 4)
  const avif = mime === 'image/avif'
  if (avif ? brand !== 'avif' : brand !== 'heic') unsupported()
  const meta = boxes(root('meta').subarray(4), ['hdlr','pitm','iloc','iinf','iprp'])
  const entry = boxes(meta('iinf').subarray(6), ['infe'])('infe')
  if (meta('iinf').readUInt16BE(4) !== 1 || entry.readUInt32BE() !== 0x02000000 ||
    entry.readUInt16BE(4) !== meta('pitm').readUInt16BE(4) || entry.readUInt16BE(6) ||
    entry.toString('latin1',8,12) !== (avif ? 'av01' : 'hvc1')) unsupported()
  const loc = meta('iloc')
  if (loc.readUInt32BE() || loc[4] !== 0x44 || ![0,64].includes(loc[5]) || loc.readUInt16BE(6) !== 1 ||
    loc.readUInt16BE(8) !== entry.readUInt16BE(4) || loc.readUInt16BE(10)) unsupported()
  const base = loc[5] ? loc.readUInt32BE(12) : 0
  const pos = loc[5] ? 16 : 12
  if (loc.length !== pos + 10 || loc.readUInt16BE(pos) !== 1 || loc.readUInt32BE(pos + 6) !== root('mdat').length ||
    base + loc.readUInt32BE(pos + 2) !== root('mdat').byteOffset - bytes.byteOffset) unsupported()
  const props = boxes(meta('iprp'), ['ipco','ipma'])
  const codec = avif ? 'av1C' : 'hvcC'
  const property = boxes(props('ipco'), [codec,'ispe','pixi','colr'])
  const config = property(codec)
  if (avif ? config.length < 4 || (config[2] & 0x60) : config.length < 23 || (config[17] & 7) || (config[18] & 7)) unsupported()
  const color = property('colr')
  if (color.length !== 11 || color.toString('latin1',0,4) !== 'nclx' || ![1,2].includes(color.readUInt16BE(4)) ||
    ![2,13].includes(color.readUInt16BE(6)) || ![1,2,6].includes(color.readUInt16BE(8))) unsupported()
  if (property('pixi').toString('hex') !== '0000000003080808') unsupported()
  const width = property('ispe').readUInt32BE(4), height = property('ispe').readUInt32BE(8)
  if (!width || !height || width > 16383 || height > 16383 || width * height > 30_000_000) unsupported()
  // The MOV demuxer seeks backwards on HEIF, which a pipe cannot do. Feed
  // only the verified sample and its codec parameter sets to a raw demuxer.
  const sample = root('mdat')
  if (avif) return { width, height, avif, payload: Buffer.concat([Buffer.from([0x12,0]),sample]) }
  if ((config[21] & 3) !== 3 || config[22] !== 3) unsupported()
  const start = Buffer.from([0,0,0,1])
  const nal: Buffer[] = []
  let cursor = 23
  for (const type of [32,33,34]) {
    if ((config[cursor] & 63) !== type || config.readUInt16BE(cursor+1) !== 1) unsupported()
    const length = config.readUInt16BE(cursor+3)
    cursor += 5
    if (!length || cursor + length > config.length || (config[cursor] >> 1 & 63) !== type) unsupported()
    nal.push(start, config.subarray(cursor,cursor+length))
    cursor += length
  }
  if (cursor !== config.length || sample.readUInt32BE(0) !== sample.length - 4 ||
      ![19,20,21].includes(sample[4] >> 1 & 63)) unsupported()
  return { width, height, avif, payload: Buffer.concat([...nal, start, sample.subarray(4)]) }
}

export async function decodeHeif(bytes: Buffer, mime: string, signal: AbortSignal) {
  signal.throwIfAborted()
  const { width, height, avif, payload } = geometry(bytes, mime)
  const expected = width * height * 3
  const child = spawn('ffmpeg', ['-nostdin','-v','error','-xerror','-max_alloc','134217728','-protocol_whitelist','pipe',
    '-format_whitelist',avif ? 'obu' : 'hevc','-codec_whitelist',avif ? 'libdav1d,av1' : 'hevc',
    '-max_pixels','30000000','-threads','1','-filter_threads','1','-f',avif ? 'obu' : 'hevc','-i','pipe:0','-map','0:v:0','-frames:v','1',
    '-pix_fmt','rgb24','-threads','1','-f','rawvideo','pipe:1'], { env: { PATH: process.env.PATH },
    stdio: ['pipe','pipe','ignore'], signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]), killSignal: 'SIGKILL' })
  const pixels = Buffer.allocUnsafe(expected)
  let written = 0, failed = false
  await new Promise<void>(resolve => {
    const fail = () => { failed = true; child.kill('SIGKILL') }
    child.on('error', fail)
    child.stdin.on('error', fail)
    child.stdout.on('error', fail)
    child.stdout.on('data', (b: Buffer) => {
      if (written + b.length > expected) return fail()
      written += b.copy(pixels, written)
    })
    child.once('close', code => { if (code !== 0) failed = true; resolve() })
    child.stdin.end(payload)
  })
  signal.throwIfAborted()
  if (failed || written !== expected) unsupported()
  return { pixels, width, height }
}

export async function encodeHeif(input: string, dest: string, signal: AbortSignal): Promise<'encoded'|'unsupported'|null> {
  const handle = await open(input, 'r')
  const prefix = Buffer.alloc(12)
  try { await handle.read(prefix, 0, 12, 0) } finally { await handle.close() }
  if (prefix.toString('latin1', 4, 8) !== 'ftyp') return null
  const mime = prefix.toString('latin1', 8, 12) === 'avif' ? 'image/avif' : 'image/heic'
  const bytes = await readFile(input, { signal })
  const image = await decodeHeif(bytes, mime, signal).catch(() => null)
  signal.throwIfAborted()
  if (!image) return 'unsupported'
  const { pixels, width, height } = image
  await sharp(pixels, { raw: { width, height, channels: 3 } }).webp({ quality: 82, effort: 4, smartSubsample: true })
    .timeout({ seconds: 30 }).toFile(dest)
  return 'encoded'
}

/** Only a plain static VP8 WebP can represent this restricted SDR source. */
export async function compareHeif(bytes: Buffer, mime: string, webp: Buffer, signal: AbortSignal) {
  if (webp.length < 30 || webp.toString('latin1',0,4) !== 'RIFF' || webp.readUInt32LE(4) !== webp.length - 8 ||
      webp.toString('latin1',8,16) !== 'WEBPVP8 ' || webp.readUInt32LE(16) + (webp[16] & 1) !== webp.length - 20) unsupported()
  const { pixels, width, height } = await decodeHeif(bytes, mime, signal)
  const decoded = await sharp(webp, { failOn: 'warning', limitInputPixels: width * height })
    .timeout({ seconds: 20 }).raw().toBuffer({ resolveWithObject: true })
  signal.throwIfAborted()
  if (decoded.info.width !== width || decoded.info.height !== height || decoded.info.channels !== 3) unsupported()
  let total = 0, large = 0
  for (let i = 0; i < pixels.length; i++) {
    const error = Math.abs(pixels[i] - decoded.data[i])
    total += error
    if (error > 45) large++
  }
  if (total > pixels.length * 16 || large > pixels.length / 10) unsupported()
}
