import { mediaConfig } from '../../config/media.js'
import { spawn } from 'node:child_process'
import { open, readFile } from 'node:fs/promises'
import sharp from 'sharp'

/* WHY: HEIF is an item graph, not necessarily a single picture. Support only an
 * explicit one-item, 8-bit SDR subset. Grids, EXIF, gain maps, rotation,
 * alpha, depth, sequences, embedded profiles and unknown properties must not
 * silently disappear during conversion. The worker and verifier each decode
 * their own copy of the original; no worker-provided dimensions are trusted. */
const BOX_TYPE_OFFSET = 4
const BOX_HEADER_BYTES = 8
const FULL_BOX_HEADER_BYTES = 4
const MAX_IMAGE_BYTES = 67_108_864
const MAX_DIMENSION = 16383
const MAX_PIXELS = 64_000_000
const RGB_CHANNELS = 3
const MAX_DECODE_ALLOCATION_BYTES = 134217728
const DECODE_TIMEOUT_MS = 30_000

function unsupported(): never { throw new Error('Unsupported HEIF image.') }
function boxes(bytes: Buffer, allowed: string[]) {
  const items = new Map<string, Buffer>()
  for (let pos = 0; pos < bytes.length;) {
    if (pos + BOX_HEADER_BYTES > bytes.length) unsupported()
    const size = bytes.readUInt32BE(pos)
    const key = bytes.toString('latin1', pos + BOX_TYPE_OFFSET, pos + BOX_HEADER_BYTES)
    if (size < BOX_HEADER_BYTES || pos + size > bytes.length || !allowed.includes(key) || items.has(key)) unsupported()
    items.set(key, bytes.subarray(pos + BOX_HEADER_BYTES, pos + size))
    pos += size
  }
  return (key: string) => items.get(key) ?? unsupported()
}

const ITEM_INFO_COUNT_OFFSET = FULL_BOX_HEADER_BYTES
const ITEM_INFO_CHILD_OFFSET = 6
const ITEM_ENTRY_VERSION_2 = 0x02000000
const ITEM_ID_OFFSET = FULL_BOX_HEADER_BYTES
const ITEM_PROTECTION_OFFSET = 6
const ITEM_TYPE_OFFSET = 8
const ITEM_TYPE_END = 12

function primaryItem(meta: ReturnType<typeof boxes>, avif: boolean) {
  const info = meta('iinf')
  const entry = boxes(info.subarray(ITEM_INFO_CHILD_OFFSET), ['infe'])('infe')
  if (info.readUInt16BE(ITEM_INFO_COUNT_OFFSET) !== 1 || entry.readUInt32BE() !== ITEM_ENTRY_VERSION_2 ||
    entry.readUInt16BE(ITEM_ID_OFFSET) !== meta('pitm').readUInt16BE(ITEM_ID_OFFSET) ||
    entry.readUInt16BE(ITEM_PROTECTION_OFFSET) !== 0 ||
    entry.toString('latin1', ITEM_TYPE_OFFSET, ITEM_TYPE_END) !== (avif ? 'av01' : 'hvc1')) unsupported()
  return entry
}

const ITEM_LOCATION = { offsetAndLengthSize: 4, baseOffsetSize: 5, itemCount: 6, itemId: 8, dataReferenceIndex: 10, body: 12 }
const FOUR_BYTE_OFFSET_AND_LENGTH = 0x44
const FOUR_BYTE_BASE_OFFSET = 0x40
const UINT32_BYTES = 4
const EXTENT_LENGTH_OFFSET = 6
const SINGLE_EXTENT_BYTES = 10

function checkItemLocationHeader(loc: Buffer, entry: Buffer) {
  if (loc.readUInt32BE() !== 0 || loc[ITEM_LOCATION.offsetAndLengthSize] !== FOUR_BYTE_OFFSET_AND_LENGTH ||
    ![0, FOUR_BYTE_BASE_OFFSET].includes(loc[ITEM_LOCATION.baseOffsetSize]) || loc.readUInt16BE(ITEM_LOCATION.itemCount) !== 1 ||
    loc.readUInt16BE(ITEM_LOCATION.itemId) !== entry.readUInt16BE(ITEM_ID_OFFSET) || loc.readUInt16BE(ITEM_LOCATION.dataReferenceIndex) !== 0) unsupported()
}

function checkItemExtent(loc: Buffer, item: { root: ReturnType<typeof boxes>; source: Buffer }) {
  const hasBaseOffset = loc[ITEM_LOCATION.baseOffsetSize] !== 0
  const base = hasBaseOffset ? loc.readUInt32BE(ITEM_LOCATION.body) : 0
  const extent = ITEM_LOCATION.body + (hasBaseOffset ? UINT32_BYTES : 0)
  if (loc.length !== extent + SINGLE_EXTENT_BYTES || loc.readUInt16BE(extent) !== 1 ||
    loc.readUInt32BE(extent + EXTENT_LENGTH_OFFSET) !== item.root('mdat').length ||
    base + loc.readUInt32BE(extent + 2) !== item.root('mdat').byteOffset - item.source.byteOffset) unsupported()
}

const HEVC_CONFIG = { lumaDepth: 17, chromaDepth: 18, lengthSize: 21, arrayCount: 22, arrays: 23 }
const AV1_CONFIG_MIN_BYTES = 4
const AV1_HIGH_DEPTH_MASK = 0x60
const HEVC_DEPTH_MASK = 7

function checkCodecDepth(config: Buffer, avif: boolean) {
  if (avif) {
    if (config.length < AV1_CONFIG_MIN_BYTES || (config[2] & AV1_HIGH_DEPTH_MASK) !== 0) unsupported()
  } else if (config.length < HEVC_CONFIG.arrays || (config[HEVC_CONFIG.lumaDepth] & HEVC_DEPTH_MASK) !== 0 ||
    (config[HEVC_CONFIG.chromaDepth] & HEVC_DEPTH_MASK) !== 0) unsupported()
}

const NCLX = { bytes: 11, primaries: 4, transfer: 6, matrix: 8 }
const SRGB_TRANSFER = 13
const SMPTE_170M_MATRIX = 6
const RGB_8_BIT_PIXI = '0000000003080808'
const ISPE_HEIGHT_OFFSET = 8

function checkSdrColor(color: Buffer) {
  if (color.length !== NCLX.bytes || color.toString('latin1', 0, NCLX.primaries) !== 'nclx' ||
    ![1, 2].includes(color.readUInt16BE(NCLX.primaries)) ||
    ![2, SRGB_TRANSFER].includes(color.readUInt16BE(NCLX.transfer)) ||
    ![1, 2, SMPTE_170M_MATRIX].includes(color.readUInt16BE(NCLX.matrix))) unsupported()
}

function imageDimensions(property: ReturnType<typeof boxes>) {
  if (property('pixi').toString('hex') !== RGB_8_BIT_PIXI) unsupported()
  const width = property('ispe').readUInt32BE(FULL_BOX_HEADER_BYTES)
  const height = property('ispe').readUInt32BE(ISPE_HEIGHT_OFFSET)
  if (width === 0 || height === 0 || width > MAX_DIMENSION || height > MAX_DIMENSION || width * height > MAX_PIXELS) unsupported()
  return { width, height }
}

const HEVC_NAL_TYPE = { vps: 32, sps: 33, pps: 34, idrWRadl: 19, idrNLp: 20, cra: 21 }
const HEVC_PARAMETER_SET_TYPES = [HEVC_NAL_TYPE.vps, HEVC_NAL_TYPE.sps, HEVC_NAL_TYPE.pps]
const HEVC_RANDOM_ACCESS_TYPES: number[] = [HEVC_NAL_TYPE.idrWRadl, HEVC_NAL_TYPE.idrNLp, HEVC_NAL_TYPE.cra]
const HEVC_NAL_TYPE_MASK = 63
const HEVC_LENGTH_SIZE_MASK = 3
const HEVC_FOUR_BYTE_LENGTH_FLAG = 3
const HEVC_ARRAY_LENGTH_OFFSET = 3
const HEVC_ARRAY_HEADER_BYTES = 5

function readHevcArrayLength(config: Buffer, { cursor, type }: { cursor: number; type: number }): number {
  if (cursor < 0 || cursor + HEVC_ARRAY_HEADER_BYTES > config.length ||
      (config.readUInt8(cursor) & HEVC_NAL_TYPE_MASK) !== type || config.readUInt16BE(cursor + 1) !== 1) unsupported()
  return config.readUInt16BE(cursor + HEVC_ARRAY_LENGTH_OFFSET)
}

function hevcParameterSets(config: Buffer, startCode: Buffer) {
  if ((config[HEVC_CONFIG.lengthSize] & HEVC_LENGTH_SIZE_MASK) !== HEVC_FOUR_BYTE_LENGTH_FLAG ||
    config[HEVC_CONFIG.arrayCount] !== HEVC_PARAMETER_SET_TYPES.length) unsupported()
  const units: Buffer[] = []
  let cursor = HEVC_CONFIG.arrays
  for (const type of HEVC_PARAMETER_SET_TYPES) {
    const length = readHevcArrayLength(config, { cursor, type })
    cursor += HEVC_ARRAY_HEADER_BYTES
    if (length === 0 || cursor + length > config.length || (config.readUInt8(cursor) >> 1 & HEVC_NAL_TYPE_MASK) !== type) unsupported()
    units.push(startCode, config.subarray(cursor, cursor + length))
    cursor += length
  }
  if (cursor !== config.length) unsupported()
  return units
}

function hevcPayload(config: Buffer, sample: Buffer) {
  const startCode = Buffer.from([0, 0, 0, 1])
  const parameterSets = hevcParameterSets(config, startCode)
  if (sample.readUInt32BE(0) !== sample.length - UINT32_BYTES || sample.length === UINT32_BYTES ||
    !HEVC_RANDOM_ACCESS_TYPES.includes(sample.readUInt8(UINT32_BYTES) >> 1 & HEVC_NAL_TYPE_MASK)) unsupported()
  return Buffer.concat([...parameterSets, startCode, sample.subarray(UINT32_BYTES)])
}

const AV1_TEMPORAL_DELIMITER_HEADER = 0x12
const AVIF_MIME = 'image/avif'
const FILE_TYPE_BOX = 'ftyp'
const AVIF_BRAND = 'avif'

function geometry(bytes: Buffer, mime: string) {
  if (bytes.length > MAX_IMAGE_BYTES) unsupported()
  const root = boxes(bytes, [FILE_TYPE_BOX, 'meta', 'mdat'])
  const brand = root(FILE_TYPE_BOX).toString('latin1', 0, BOX_TYPE_OFFSET)
  const avif = mime === AVIF_MIME
  if (brand !== (avif ? AVIF_BRAND : 'heic')) unsupported()
  const meta = boxes(root('meta').subarray(FULL_BOX_HEADER_BYTES), ['hdlr', 'pitm', 'iloc', 'iinf', 'iprp'])
  const entry = primaryItem(meta, avif)
  const location = meta('iloc')
  checkItemLocationHeader(location, entry)
  checkItemExtent(location, { root, source: bytes })
  const props = boxes(meta('iprp'), ['ipco', 'ipma'])
  const codec = avif ? 'av1C' : 'hvcC'
  const property = boxes(props('ipco'), [codec, 'ispe', 'pixi', 'colr'])
  const config = property(codec)
  checkCodecDepth(config, avif)
  checkSdrColor(property('colr'))
  const dimensions = imageDimensions(property)
  /* WHY: The MOV demuxer seeks backwards on HEIF, which a pipe cannot do.
   * Feed only the verified sample and its codec parameter sets to a raw demuxer. */
  const sample = root('mdat')
  const payload = avif ? Buffer.concat([Buffer.from([AV1_TEMPORAL_DELIMITER_HEADER, 0]), sample]) : hevcPayload(config, sample)
  return { ...dimensions, avif, payload }
}

type HeifSource = { bytes: Buffer; mime: string; signal: AbortSignal }

export async function decodeHeif({ bytes, mime, signal }: HeifSource) {
  signal.throwIfAborted()
  const { width, height, avif, payload } = geometry(bytes, mime)
  const expected = width * height * RGB_CHANNELS
  const child = spawn('ffmpeg', ['-nostdin','-v','error','-xerror','-max_alloc',String(MAX_DECODE_ALLOCATION_BYTES),'-protocol_whitelist','pipe',
    '-format_whitelist',avif ? 'obu' : 'hevc','-codec_whitelist',avif ? 'libdav1d,av1' : 'hevc',
    '-max_pixels',String(MAX_PIXELS),'-threads','1','-filter_threads','1','-f',avif ? 'obu' : 'hevc','-i','pipe:0','-map','0:v:0','-frames:v','1',
    '-pix_fmt','rgb24','-threads','1','-f','rawvideo','pipe:1'], { env: { PATH: mediaConfig.executablePath },
    stdio: ['pipe','pipe','ignore'], signal: AbortSignal.any([signal, AbortSignal.timeout(DECODE_TIMEOUT_MS)]), killSignal: 'SIGKILL' })
  const pixels = Buffer.allocUnsafe(expected)
  const output = { written: 0, failed: false }
  await new Promise<void>(resolve => {
    const fail = () => { output.failed = true; child.kill('SIGKILL') }
    child.on('error', fail)
    child.stdin.on('error', fail)
    child.stdout.on('error', fail)
    child.stdout.on('data', (chunk: Buffer) => {
      if (output.written + chunk.length > expected) return fail()
      output.written += chunk.copy(pixels, output.written)
    })
    child.once('close', code => { if (code !== 0) output.failed = true; resolve() })
    child.stdin.end(payload)
  })
  signal.throwIfAborted()
  if (output.failed || output.written !== expected) unsupported()
  return { pixels, width, height }
}

const FILE_TYPE_PREFIX_BYTES = 12
const WEBP_ENCODE_TIMEOUT_SECONDS = 30

export async function encodeHeif(input: string, { dest, signal }: { dest: string; signal: AbortSignal }): Promise<'encoded'|'unsupported'|null> {
  const handle = await open(input, 'r')
  const prefix = Buffer.alloc(FILE_TYPE_PREFIX_BYTES)
  try { await handle.read(prefix, 0, FILE_TYPE_PREFIX_BYTES, 0) } finally { await handle.close() }
  if (prefix.toString('latin1', BOX_TYPE_OFFSET, BOX_HEADER_BYTES) !== FILE_TYPE_BOX) return null
  const mime = prefix.toString('latin1', BOX_HEADER_BYTES, FILE_TYPE_PREFIX_BYTES) === AVIF_BRAND ? AVIF_MIME : 'image/heic'
  const bytes = await readFile(input, { signal })
  const image = await decodeHeif({ bytes, mime, signal }).catch(() => null)
  signal.throwIfAborted()
  if (!image) return 'unsupported'
  const { pixels, width, height } = image
  await sharp(pixels, { raw: { width, height, channels: RGB_CHANNELS } }).webp({ quality: 82, effort: 4, smartSubsample: true })
    .timeout({ seconds: WEBP_ENCODE_TIMEOUT_SECONDS }).toFile(dest)
  return 'encoded'
}

const WEBP_VP8 = { minBytes: 30, riffSize: 4, riffHeader: 8, chunkSize: 16, chunkData: 20 }
const WEBP_DECODE_TIMEOUT_SECONDS = 20
const LARGE_CHANNEL_ERROR = 45
const MAX_MEAN_CHANNEL_ERROR = 16
const LARGE_ERROR_FRACTION_DIVISOR = 10

function checkPlainVp8(webp: Buffer) {
  // WHY: Only a plain static VP8 WebP can represent this restricted SDR source.
  if (webp.length < WEBP_VP8.minBytes || webp.toString('latin1', 0, WEBP_VP8.riffSize) !== 'RIFF' ||
    webp.readUInt32LE(WEBP_VP8.riffSize) !== webp.length - WEBP_VP8.riffHeader ||
    webp.toString('latin1', WEBP_VP8.riffHeader, WEBP_VP8.chunkSize) !== 'WEBPVP8 ' ||
    webp.readUInt32LE(WEBP_VP8.chunkSize) + (webp[WEBP_VP8.chunkSize] & 1) !== webp.length - WEBP_VP8.chunkData) unsupported()
}

function checkPixelError(pixels: Buffer, decoded: Buffer) {
  if (pixels.length !== decoded.length) unsupported()
  let total = 0, large = 0
  for (let index = 0; index < pixels.length; index++) {
    const error = Math.abs(pixels.readUInt8(index) - decoded.readUInt8(index))
    total += error
    if (error > LARGE_CHANNEL_ERROR) large++
  }
  if (total > pixels.length * MAX_MEAN_CHANNEL_ERROR || large > pixels.length / LARGE_ERROR_FRACTION_DIVISOR) unsupported()
}

export async function compareHeif(source: HeifSource, webp: Buffer) {
  checkPlainVp8(webp)
  const { pixels, width, height } = await decodeHeif(source)
  const decoded = await sharp(webp, { failOn: 'warning', limitInputPixels: width * height })
    .timeout({ seconds: WEBP_DECODE_TIMEOUT_SECONDS }).raw().toBuffer({ resolveWithObject: true })
  source.signal.throwIfAborted()
  if (decoded.info.width !== width || decoded.info.height !== height || decoded.info.channels !== RGB_CHANNELS) unsupported()
  checkPixelError(pixels, decoded.data)
}
