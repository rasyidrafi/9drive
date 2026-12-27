import sharp from 'sharp'

const COMPACT_EDGE = 384
const DETAILED_EDGE = 1536
const MAX_INPUT_PIXELS = 40_000_000
const SHARP_TIMEOUT_SECONDS = 5
const WEBP_QUALITY = 75
const ALLOWED_MIME_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/avif',
])
const ALLOWED_LOADERS = [
  'VipsForeignLoadJpegBuffer',
  'VipsForeignLoadPngBuffer',
  'VipsForeignLoadWebpBuffer',
  'VipsForeignLoadNsgifBuffer',
  'VipsForeignLoadHeifBuffer',
]

// WHY: This child process owns AI preview decoding; its libvips allowlist and cache settings must stay process-local.
sharp.cache(false)
sharp.block({ operation: ['VipsForeignLoad'] })
sharp.unblock({ operation: ALLOWED_LOADERS })

type DecoderRequest = {
  input: Buffer | Uint8Array
  edge: number
  mimeType: string
}

type DecoderResult = { format: string; encoded: Buffer }

function parseEdge(value: unknown): number {
  if (value !== COMPACT_EDGE && value !== DETAILED_EDGE) throw new Error('Invalid preview edge')
  return value
}

function parseInput(value: unknown): Buffer | Uint8Array {
  if (!(value instanceof Uint8Array)) throw new Error('Invalid preview input')
  return value
}

function parseMimeType(value: unknown): string {
  if (typeof value !== 'string' || !ALLOWED_MIME_TYPES.has(value))
    throw new Error('Invalid preview MIME type')
  return value
}

function parseRequest(message: unknown): DecoderRequest {
  if (typeof message !== 'object' || message === null) throw new Error('Invalid preview request')
  const { input, edge, mimeType } = message as {
    input?: unknown
    edge?: unknown
    mimeType?: unknown
  }
  return { input: parseInput(input), edge: parseEdge(edge), mimeType: parseMimeType(mimeType) }
}

async function decodePreview(request: DecoderRequest): Promise<DecoderResult> {
  const { input, edge, mimeType } = request
  const metadata = await sharp(input, { limitInputPixels: MAX_INPUT_PIXELS, pages: 1 }).metadata()
  const format =
    metadata.format === 'heif' && metadata.compression === 'av1' ? 'avif' : metadata.format
  if (`image/${format}` !== mimeType) throw new Error('Unsupported preview format')
  // WHY: Sharp strips metadata by default; retaining it could expose private source data.
  const encoded = await sharp(input, { limitInputPixels: MAX_INPUT_PIXELS, pages: 1 })
    .autoOrient()
    .resize(edge, edge, { fit: 'inside', withoutEnlargement: true })
    .webp({ quality: WEBP_QUALITY })
    .timeout({ seconds: SHARP_TIMEOUT_SECONDS })
    .toBuffer()
  return { format, encoded }
}

async function handleRequest(message: unknown): Promise<void> {
  try {
    const result = await decodePreview(parseRequest(message))
    process.send?.({ result }, () => process.disconnect?.())
  } catch {
    // WHY: Decoder diagnostics may contain private input details; report only a stable failure.
    process.send?.({ error: 'Preview decode failed' }, () => process.disconnect?.())
  }
}

process.once('message', (message: unknown) => {
  void handleRequest(message).catch(() => {
    process.exitCode = 1
    if (process.connected) process.disconnect?.()
  })
})
