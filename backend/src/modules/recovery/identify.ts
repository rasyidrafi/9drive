import { range } from '../compression/validate-io.js'
import type { Asset } from '../compression/validate.js'

type Identification = { kind: 'image' | 'video' | 'probe' | 'unknown' | 'not_media'; format: string }
type Signature = Identification & { prefix: Buffer }
const HEADER_BYTES = 4096n
const ZERO_OFFSET = 0n
const ONE_BYTE = 1n
const RIFF_TAG_OFFSET = 8
const BMFF_TAG_OFFSET = 4

const signature = ([kind, format, hex]: [Identification['kind'], string, string]): Signature => ({ kind, format, prefix: Buffer.from(hex, 'hex') })
const ZIP_LOCAL = Buffer.from('504b0304', 'hex')
const NON_MEDIA: Signature[] = [
  signature(['not_media', 'pdf', '255044462d']),
  signature(['not_media', 'zip', '504b0304']), signature(['not_media', 'zip', '504b0506']), signature(['not_media', 'zip', '504b0708']),
  signature(['not_media', 'audio', '494433']), signature(['not_media', 'audio', '664c6143']),
]
const IMAGES: Signature[] = [
  signature(['image', 'png', '89504e470d0a1a0a']), signature(['image', 'jpeg', 'ffd8ff']),
  signature(['image', 'gif', '474946383761']), signature(['image', 'gif', '474946383961']),
  signature(['image', 'bmp', '424d']),
  signature(['image', 'tiff', '49492a00']), signature(['image', 'tiff', '4d4d002a']),
  signature(['image', 'tiff', '49492b00']), signature(['image', 'tiff', '4d4d002b']),
  signature(['image', 'ico', '00000100']), signature(['image', 'psd', '38425053']),
  signature(['image', 'exr', '762f3101']), signature(['image', 'hdr', '233f52414449414e4345']),
  signature(['image', 'hdr', '233f52474245']),
]
const VIDEOS: Signature[] = [
  signature(['probe', 'ebml', '1a45dfa3']), signature(['probe', 'ogg', '4f676753']),
  signature(['probe', 'flv', '464c56']), signature(['probe', 'asf', '3026b2758e66cf11']),
  signature(['probe', 'mpeg', '000001ba']), signature(['probe', 'mpeg', '000001b3']),
]

function matchSignature(bytes: Buffer, signatures: Signature[]): Identification | undefined {
  const match = signatures.find(({ prefix }) => bytes.subarray(0, prefix.length).equals(prefix))
  return match && { kind: match.kind, format: match.format }
}

function classifyRiff(bytes: Buffer): Identification | undefined {
  if (bytes.subarray(0, BMFF_TAG_OFFSET).toString('latin1') !== 'RIFF' || bytes.length < RIFF_TAG_OFFSET + BMFF_TAG_OFFSET) return undefined
  const tag = bytes.subarray(RIFF_TAG_OFFSET, RIFF_TAG_OFFSET + BMFF_TAG_OFFSET).toString('latin1')
  if (tag === 'WAVE') return { kind: 'not_media', format: 'wav' }
  if (tag === 'WEBP') return { kind: 'image', format: 'webp' }
  if (tag === 'AVI ') return { kind: 'probe', format: 'avi' }
  return { kind: 'probe', format: 'riff' }
}

export function classify(bytes: Buffer): Identification {
  const nonMedia = matchSignature(bytes, NON_MEDIA)
  if (nonMedia) return nonMedia
  // WHY: These conservative polyglot hints must take precedence over visual signatures.
  if (bytes.indexOf('%PDF-', 1, 'latin1') !== -1 || bytes.indexOf(ZIP_LOCAL, 1) !== -1) return { kind: 'not_media', format: 'polyglot' }
  const image = matchSignature(bytes, IMAGES)
  if (image) return image
  const riff = classifyRiff(bytes)
  if (riff) return riff
  if (bytes.subarray(BMFF_TAG_OFFSET, RIFF_TAG_OFFSET).toString('latin1') === 'ftyp' && bytes.length >= RIFF_TAG_OFFSET + BMFF_TAG_OFFSET) return { kind: 'probe', format: 'bmff' }
  return matchSignature(bytes, VIDEOS) ?? { kind: 'unknown', format: 'unknown' }
}

// WHY: Recognition only routes work; the confined decoder must verify the intended visual stream, excluding cover art.
export async function identifyMedia(source: Pick<Asset, 'size' | 'open'>, signal: AbortSignal): Promise<Identification> {
  if (signal.aborted) throw new Error('Identification cancelled')
  if (source.size < ZERO_OFFSET) throw new Error('Invalid asset size')
  if (source.size === ZERO_OFFSET) return { kind: 'unknown', format: 'unknown' }
  const length = source.size < HEADER_BYTES ? source.size : HEADER_BYTES
  const bytes = await range({ ...source, mimeType: '' }, { start: ZERO_OFFSET, end: length - ONE_BYTE, signal })
  return classify(bytes)
}
