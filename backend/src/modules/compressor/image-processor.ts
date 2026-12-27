import { createHash } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import sharp from 'sharp'
import { inspectGif, inspectWebp } from './image-processor-animation.ts'
import {
  checkDensity,
  type InspectedImage,
  MAX_PIXELS,
  readMetadata,
  sameDelays,
} from './image-processor-metadata.ts'
import {
  DPI_DENOMINATOR,
  DPI_NUMERATOR,
  type Facts,
  inspectJpeg,
  inspectPng,
  PNG_SIGNATURE,
  UnsupportedImage,
  unsupported,
} from './image-processor-stills.ts'

// WHY: Bound the whole animation; the caller separately enforces cancellation and timeout.
const MAX_INPUT_BYTES = 67_108_864n
const DECODE_TIMEOUT_SECONDS = 100
const MINIMUM_SAVING_PERCENT = 5n
const PERCENT_SCALE = 100n
const EMPTY_BYTES = 0n
const RGBA_CHANNELS = 4
const ALPHA_CHANNEL = RGBA_CHANNELS - 1
const JPEG_SIGNATURE = Buffer.from('ffd8', 'hex')

function inspect(data: Buffer): Facts {
  if (data.subarray(0, JPEG_SIGNATURE.length).equals(JPEG_SIGNATURE)) return inspectJpeg(data)
  if (data.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) return inspectPng(data)
  const gifSignatureBytes = 6
  if (['GIF87a', 'GIF89a'].includes(data.toString('ascii', 0, gifSignatureBytes)))
    return inspectGif(data)
  const riff = 'RIFF'
  if (data.toString('ascii', 0, riff.length) === riff) return inspectWebp(data)
  // WHY: A primary decoded frame cannot prove preservation of auxiliary images or HDR.
  return unsupported()
}

async function pixelHash(
  path: string,
  { animated, alphaOnly }: { animated: boolean; alphaOnly: boolean },
): Promise<string> {
  const hash = createHash('sha256')
  const pixels = sharp(path, { animated, failOn: 'warning', limitInputPixels: MAX_PIXELS })
    .toColourspace('srgb')
    .ensureAlpha()
    .raw()
    .timeout({ seconds: DECODE_TIMEOUT_SECONDS })
  let offset = 0
  for await (const value of pixels) {
    const chunk = value as Buffer
    if (alphaOnly) {
      const alpha = Buffer.alloc(Math.ceil(chunk.length / RGBA_CHANNELS))
      let count = 0
      const firstAlpha = ALPHA_CHANNEL - (offset % RGBA_CHANNELS)
      for (let index = firstAlpha; index < chunk.length; index += RGBA_CHANNELS)
        alpha.writeUInt8(chunk.readUInt8(index), count++)
      hash.update(alpha.subarray(0, count))
    } else hash.update(chunk)
    offset += chunk.length
  }
  return hash.digest('hex')
}

function isBadImage(error: unknown): boolean {
  if (Boolean((error as NodeJS.ErrnoException | null | undefined)?.code)) return false
  const message = error instanceof Error ? error.message : ''
  return /corrupt|truncat|invalid|unsupported|not supported|bad (?:seek|image|data)|premature end|decode|decoder|out of order|insufficient image data|unexpected end|pixel limit|crc error|checksum|\bIDAT\b.*(?:error|stream)/i.test(
    message,
  )
}

async function encodeWebp(
  { path, facts, metadata, geometry }: InspectedImage,
  output: string,
): Promise<void> {
  const animated = geometry.frames > 1
  let image = sharp(path, { animated, failOn: 'warning', limitInputPixels: MAX_PIXELS }).timeout({
    seconds: DECODE_TIMEOUT_SECONDS,
  })
  // WHY: Synthesized EXIF on animations records the height of the entire frame stack.
  if (metadata.exif) image = image.keepExif()
  if (metadata.icc) image = image.keepIccProfile()
  if (metadata.xmp) image = image.keepXmp()
  if (facts.density) {
    image = image.withExifMerge({
      IFD0: {
        XResolution: `${facts.density.horizontal * DPI_NUMERATOR}/${DPI_DENOMINATOR}`,
        YResolution: `${facts.density.vertical * DPI_NUMERATOR}/${DPI_DENOMINATOR}`,
        ResolutionUnit: '2',
      },
    })
  }
  await image
    .webp({
      lossless: facts.lossless,
      quality: 82,
      alphaQuality: 100,
      effort: 4,
      smartSubsample: !facts.lossless,
      ...(animated ? { delay: facts.delays, loop: facts.loop } : {}),
    })
    .toFile(output)
}

function checkRoundTrip(source: InspectedImage, encoded: InspectedImage): void {
  const { geometry, facts, metadata } = source
  const outGeometry = encoded.geometry
  if (
    outGeometry.width !== geometry.width ||
    outGeometry.height !== geometry.height ||
    outGeometry.frames !== geometry.frames
  )
    unsupported()
  const outMetadata = encoded.metadata
  if ((metadata.orientation ?? 1) !== (outMetadata.orientation ?? 1)) unsupported()
  const pairs = [
    [metadata.exif, outMetadata.exif],
    [metadata.icc, outMetadata.icc],
    [metadata.xmp, outMetadata.xmp],
  ]
  if (pairs.some(([original, result]) => original !== undefined && !result?.equals(original)))
    unsupported()
  if (geometry.frames > 1) checkAnimationRoundTrip(facts, encoded.facts)
  if (facts.density) checkDensity(outMetadata.exif, facts.density)
}

function checkAnimationRoundTrip(source: Facts, encoded: Facts): void {
  if (
    source.loop !== encoded.loop ||
    (source.delays !== undefined && !sameDelays(source.delays, encoded.delays ?? [])) ||
    (source.format === 'webp' && source.background !== encoded.background)
  )
    unsupported()
}

async function checkPixels(source: InspectedImage, output: string): Promise<void> {
  const animated = source.geometry.frames > 1
  const { lossless } = source.facts
  // WHY: Verify every composed frame; lossless RGBA and lossy alpha must survive exactly.
  if (lossless || source.metadata.hasAlpha) {
    const options = { animated, alphaOnly: !lossless }
    const originalHash = await pixelHash(source.path, options)
    const encodedHash = await pixelHash(output, options)
    if (originalHash !== encodedHash) unsupported()
  } else {
    await pixelHash(output, { animated, alphaOnly: false })
  }
}

function isPixelLimit(error: unknown) {
  return error instanceof Error && /pixel limit/i.test(error.message)
}

async function processImage(input: string, output: string) {
  let stage: 'IMAGE_STRUCTURE' | 'IMAGE_METADATA' | 'IMAGE_ROUNDTRIP' = 'IMAGE_STRUCTURE'
  try {
    const sourceStat = await stat(input, { bigint: true })
    if (!sourceStat.isFile() || sourceStat.size <= EMPTY_BYTES || sourceStat.size > MAX_INPUT_BYTES)
      unsupported()
    const facts = inspect(await readFile(input))
    stage = 'IMAGE_METADATA'
    const source = await readMetadata(input, facts)
    await encodeWebp(source, output)
    const outputStat = await stat(output, { bigint: true })
    // WHY: The caller discards insufficient savings; avoid loading bloated output into memory.
    if (
      outputStat.size <= EMPTY_BYTES ||
      outputStat.size * PERCENT_SCALE > sourceStat.size * (PERCENT_SCALE - MINIMUM_SAVING_PERCENT)
    )
      return 'encoded'
    stage = 'IMAGE_ROUNDTRIP'
    const encoded = await readMetadata(output, inspectWebp(await readFile(output)))
    checkRoundTrip(source, encoded)
    await checkPixels(source, output)
    return 'encoded'
  } catch (error) {
    if (isPixelLimit(error)) return 'IMAGE_PIXELS'
    if (error instanceof UnsupportedImage || isBadImage(error)) return stage
    throw error
  }
}

sharp.concurrency(1)
sharp.cache({ memory: 32, files: 0, items: 0 })
async function handleRequest(message: unknown): Promise<void> {
  try {
    if (typeof message !== 'object' || message === null)
      throw new Error('Invalid image processor request')
    const { input, output } = message as { input?: unknown; output?: unknown }
    if (typeof input !== 'string' || typeof output !== 'string')
      throw new Error('Invalid image processor request')
    const result = await processImage(input, output)
    process.send?.({ result }, () => process.disconnect?.())
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null | undefined)?.code
    // WHY: Worker diagnostics must not expose local paths or image metadata.
    process.send?.({ error: 'Image processing failed', ...(Boolean(code) ? { code } : {}) }, () =>
      process.disconnect?.(),
    )
  }
}
process.once('message', (message: unknown) => {
  void handleRequest(message).catch(() => {
    process.exitCode = 1
    if (process.connected) process.disconnect?.()
  })
})
