import { open, readFile } from 'node:fs/promises'
import sharp from 'sharp'
import { decodeHeif } from '../compression/heif.js'

const BOX_TYPE_OFFSET = 4
const BOX_HEADER_BYTES = 8
const RGB_CHANNELS = 3
const FILE_TYPE_PREFIX_BYTES = 12
const WEBP_ENCODE_TIMEOUT_SECONDS = 30

export async function encodeHeif(input: string, { dest, signal }: { dest: string; signal: AbortSignal }): Promise<'encoded'|'unsupported'|null> {
  const handle = await open(input, 'r')
  const prefix = Buffer.alloc(FILE_TYPE_PREFIX_BYTES)
  try { await handle.read(prefix, 0, FILE_TYPE_PREFIX_BYTES, 0) } finally { await handle.close() }
  if (prefix.toString('latin1', BOX_TYPE_OFFSET, BOX_HEADER_BYTES) !== 'ftyp') return null
  const mime = prefix.toString('latin1', BOX_HEADER_BYTES, FILE_TYPE_PREFIX_BYTES) === 'avif' ? 'image/avif' : 'image/heic'
  const bytes = await readFile(input, { signal })
  const image = await decodeHeif({ bytes, mime, signal }).catch(() => null)
  signal.throwIfAborted()
  if (!image) return 'unsupported'
  const { pixels, width, height } = image
  await sharp(pixels, { raw: { width, height, channels: RGB_CHANNELS } }).webp({ quality: 82, effort: 4, smartSubsample: true })
    .timeout({ seconds: WEBP_ENCODE_TIMEOUT_SECONDS }).toFile(dest)
  return 'encoded'
}
