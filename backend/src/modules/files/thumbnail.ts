import { GetObjectCommand } from '@aws-sdk/client-s3'
import type { ConnectedAccount, File } from '@prisma/client'
import sharp from 'sharp'
import { HttpError } from '../../utils/http-error.js'
import { getAuthedGoogleClient } from '../google/google.service.js'
import { createS3Client, getS3ConfigForAccount } from '../s3/s3.service.js'
import { normalizeHeaders } from './stream-google-file.js'

type FileWithAccount = File & { connectedAccount: ConnectedAccount }
const mimeTypes = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif'])
const maxBytes = 16 * 1024 * 1024
let running = 0

// MIME metadata is untrusted. Restrict libvips itself to raster buffer loaders
// (never SVG, paths or external references), and don't cache source images.
sharp.cache(false)
sharp.block({ operation: ['VipsForeignLoad'] })
sharp.unblock({ operation: [
  'VipsForeignLoadJpegBuffer', 'VipsForeignLoadPngBuffer',
  'VipsForeignLoadWebpBuffer', 'VipsForeignLoadNsgifBuffer',
] })

function tooLarge() {
  return new HttpError(413, 'THUMBNAIL_TOO_LARGE', 'Image exceeds the thumbnail size limit.')
}

async function readImage(file: FileWithAccount, signal: AbortSignal) {
  // Request one extra byte to detect stale size metadata; providers can ignore Range.
  const range = `bytes=0-${maxBytes}`
  if (file.provider === 's3') {
    const config = await getS3ConfigForAccount(file.connectedAccountId, file.userId)
    const client = createS3Client(config)
    try {
      const response = await client.send(new GetObjectCommand({
        Bucket: config.bucket, Key: file.providerFileId, Range: range,
      }), { abortSignal: signal })
      if (!response.Body) throw new Error('Missing image body')
      return await collectImage(response.Body.transformToWebStream())
    } finally {
      client.destroy()
    }
  }
  const auth = await getAuthedGoogleClient(file.connectedAccount)
  const headers = normalizeHeaders(await auth.getRequestHeaders())
  const response = await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(file.providerFileId)}?alt=media`, {
    headers: { ...headers, Range: range }, signal,
  })
  if (!response.ok || !response.body) {
    await response.body?.cancel()
    throw new Error('Image download failed')
  }
  return collectImage(response.body)
}

async function collectImage(body: AsyncIterable<Uint8Array>) {
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of body) {
    size += chunk.length
    if (size > maxBytes) throw tooLarge()
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, size)
}

export async function createThumbnail(file: FileWithAccount, disconnected: AbortSignal) {
  if (!mimeTypes.has(file.mimeType.toLowerCase())) {
    throw new HttpError(415, 'THUMBNAIL_UNSUPPORTED', 'Unsupported image type.')
  }
  if (file.sizeBytes > maxBytes) throw tooLarge()
  if (running >= 4) throw new HttpError(429, 'THUMBNAIL_BUSY', 'Retry thumbnail later.')
  running++
  try {
    const signal = AbortSignal.any([disconnected, AbortSignal.timeout(15_000)])
    const input = await readImage(file, signal).catch(error => {
      if (error instanceof HttpError) throw error
      throw new HttpError(502, 'THUMBNAIL_UNAVAILABLE', 'Could not retrieve image.')
    })
    try {
      return await sharp(input, { limitInputPixels: 40_000_000, pages: 1 })
        .autoOrient()
        .resize(384, 384, { fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 75 })
        .timeout({ seconds: 5 })
        .toBuffer()
    } catch {
      throw new HttpError(415, 'THUMBNAIL_UNSUPPORTED', 'Cannot generate a thumbnail for this image.')
    }
  } finally {
    running--
  }
}
