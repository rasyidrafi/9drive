import { constants } from 'node:fs'
import { open, readdir, rename } from 'node:fs/promises'
import path from 'node:path'
import { isArtifactSegment } from './artifact-name.js'
import { publishedIndex } from './playback-index.js'
import { videoOutputLimits } from './video-output-budget.js'
import type { Rendered } from './worker-types.js'

export type ArtifactReceipt = { key: string; bytes: number; digest: string; mime: string }
const RECEIPT_LIMIT = 4096
const MAX_ARTIFACT_NAME_LENGTH = 240
const MAX_IMAGE_BYTES = 8_388_608
const ARTIFACT_KEY_SEGMENTS = 5
const INVALID_RECEIPT = 'invalid artifact receipt'
const mimeTypes: Record<string, string> = {
  webp: 'image/webp',
  mp4: 'video/mp4',
  m3u8: 'application/vnd.apple.mpegurl',
  m4s: 'video/iso.segment',
  vtt: 'text/vtt',
}

export function flatName(value: unknown): string | undefined {
  return typeof value === 'string' &&
    value.length <= MAX_ARTIFACT_NAME_LENGTH &&
    isArtifactSegment(value) &&
    !value.includes('/') &&
    !value.includes('\\')
    ? value
    : undefined
}

function named(value: unknown, extension: string): string | undefined {
  if (value === undefined) return undefined
  const name = flatName(value)
  if (!name?.endsWith(`.${extension}`)) throw new Error('invalid remote artifact name')
  return name
}

export async function readReceipt(
  directory: string,
  { name, maxBytes }: { name: string; maxBytes: number },
): Promise<ArtifactReceipt> {
  if (flatName(name) === undefined) throw new Error('invalid artifact name')
  const handle = await open(path.join(directory, name), constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.size <= 0 || info.size > RECEIPT_LIMIT)
      throw new Error(INVALID_RECEIPT)
    const data = Buffer.alloc(info.size)
    let offset = 0
    while (offset < data.length) {
      const { bytesRead } = await handle.read(data, offset, data.length - offset, offset)
      if (bytesRead === 0) throw new Error(INVALID_RECEIPT)
      offset += bytesRead
    }
    return validateReceipt(JSON.parse(data.toString('utf8')) as unknown, { name, maxBytes })
  } finally {
    await handle.close()
  }
}

function validateReceipt(value: unknown, { name, maxBytes }: { name: string; maxBytes: number }): ArtifactReceipt {
    if (value === null || typeof value !== 'object' || Array.isArray(value))
      throw new Error(INVALID_RECEIPT)
    const item = value as Record<string, unknown>
    if (
      Object.keys(item).sort().join(',') !== 'bytes,digest,key,mime' ||
      typeof item.key !== 'string' ||
      typeof item.digest !== 'string' ||
      typeof item.bytes !== 'number' ||
      typeof item.mime !== 'string'
    )
      throw new Error(INVALID_RECEIPT)
    if (!validReceiptFields({ bytes: item.bytes, digest: item.digest, mime: item.mime }, { name, maxBytes }))
      throw new Error(INVALID_RECEIPT)
    validateReceiptKey(item.key, { name, digest: item.digest })
    return { key: item.key, bytes: item.bytes, digest: item.digest, mime: item.mime }
}

function validReceiptFields(item: { bytes: number; digest: string; mime: string }, { name, maxBytes }: { name: string; maxBytes: number }): boolean {
  return Number.isSafeInteger(item.bytes) && item.bytes > 0 && item.bytes <= maxBytes &&
    /^[a-f0-9]{64}$/.test(item.digest) && item.mime === mimeTypes[name.slice(name.lastIndexOf('.') + 1)]
}

function validateReceiptKey(key: string, { name, digest }: { name: string; digest: string }): void {
    const segments = key.split('/')
    if (
      segments.length !== ARTIFACT_KEY_SEGMENTS ||
      segments[0] !== '.9drive-private' ||
      segments[1] !== 'processing' ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(segments[2] ?? '') ||
      segments[3] !== name ||
      segments[4] !== digest
    )
      throw new Error('invalid artifact key')
}

function state(value: unknown): 'ready' | 'original' {
  if (value === 'ready' || value === 'original') return value
  throw new Error('invalid remote rendition state')
}

export async function validateImageResult({
  directory,
  result,
  maxBytes,
}: {
  directory: string
  result: Record<string, unknown>
  maxBytes: number
}): Promise<{ rendered: Rendered; names: string[] }> {
  const resultState = state(result.state)
  const image = named(result.image, 'webp')
  if ((resultState === 'ready') !== (image !== undefined)) throw new Error('invalid remote image')
  if (image !== undefined) await readReceipt(directory, { name: image, maxBytes: Math.min(maxBytes, MAX_IMAGE_BYTES) })
  return { rendered: { state: resultState, ...(image !== undefined && { image }) }, names: image !== undefined ? [image] : [] }
}

export function hlsResource(name: string): boolean {
  return /^\d{1,4}p-(?:playlist\.m3u8|init\.mp4|segment-\d{4,8}\.m4s)$/.test(name)
}

async function hlsResources(directory: string): Promise<string[]> {
  const names = (await readdir(directory)).filter(hlsResource)
  const files = new Set(names)
  const segments = new Set<string>()
  for (const name of names) {
    const tier = name.split('-')[0]
    if (!files.has(`${tier}-init.mp4`) || !files.has(`${tier}-playlist.m3u8`)) throw new Error('incomplete HLS tier')
    if (name.endsWith('.m4s')) segments.add(String(tier))
  }
  if (!names.length || names.some(name => !segments.has(String(name.split('-')[0])))) throw new Error('missing HLS segments')
  return names
}

export async function validateVideoResult({
  directory,
  result,
  maxBytes,
  signal,
}: {
  directory: string
  result: Record<string, unknown>
  maxBytes: number
  signal: AbortSignal
}): Promise<{ rendered: Rendered; names: string[] }> {
  const resultState = state(result.state)
  const poster = named(result.poster, 'webp')
  const remux = named(result.remux, 'mp4')
  const hls = named(result.hls, 'm3u8')
  const storyboard = named(result.storyboard, 'vtt')
  if (resultState === 'ready' && poster === undefined && remux === undefined && hls === undefined) throw new Error('remote video unavailable')
  const names = [poster, remux].filter((name): name is string => name !== undefined)
  if (hls !== undefined) names.push(hls, ...await hlsResources(directory))
  if (storyboard !== undefined) names.push(storyboard, 'storyboard.webp')
  const job = await validateVideoReceipts(directory, { names, poster, maxBytes, signal })
  const rendered = videoRendered({ state: resultState, poster, remux, hls, storyboard })
  if (result.safeOriginal === true && hls === undefined) rendered.safeOriginal = true
  const index = publishedIndex({ result, names, job })
  if (index) rendered.playback = index
  return { rendered, names }
}

function videoRendered({ state, poster, remux, hls, storyboard }: {
  state: 'ready' | 'original'; poster: string | undefined; remux: string | undefined
  hls: string | undefined; storyboard: string | undefined
}): Rendered {
  return { state, ...(poster !== undefined && { poster }), ...(remux !== undefined && { remux }), ...(hls !== undefined && { hls }), ...(storyboard !== undefined && { storyboard }) }
}

async function validateVideoReceipts(directory: string, { names, poster, maxBytes, signal }: {
  names: string[]; poster: string | undefined; maxBytes: number; signal: AbortSignal
}): Promise<string | undefined> {
  const limits = videoOutputLimits()
  if (names.length > limits.files || new Set(names).size !== names.length) throw new Error('invalid video output count')
  let jobId: string | undefined
  let total = 0
  for (const name of names) {
    signal.throwIfAborted()
    const receipt = await readReceipt(directory, {
      name,
      maxBytes: Math.min(maxBytes, limits.fileBytes, name === poster ? MAX_IMAGE_BYTES : Infinity),
    })
    const id = receipt.key.split('/')[2]
    jobId ??= id
    if (id !== jobId) throw new Error('mismatched video jobs')
    total += receipt.bytes
    if (total > limits.totalBytes) throw new Error('remote video output budget exceeded')
  }
  return jobId
}

export type FrameReceipts = { thumbnail: ArtifactReceipt; poster: ArtifactReceipt }

export async function validateFrameResult(directory: string, result: Record<string, unknown>): Promise<FrameReceipts> {
  if (result.thumbnail !== 'thumbnail.webp' || result.poster !== 'poster.webp') throw new Error('invalid frame names')
  const thumbnail = await readReceipt(directory, { name: result.thumbnail, maxBytes: MAX_IMAGE_BYTES })
  const poster = await readReceipt(directory, { name: result.poster, maxBytes: MAX_IMAGE_BYTES })
  if (thumbnail.key.split('/')[2] !== poster.key.split('/')[2]) throw new Error('mismatched frame jobs')
  return { thumbnail, poster }
}

export async function moveArtifacts({
  directory,
  outputDir,
  names,
}: {
  directory: string
  outputDir: string
  names: readonly string[]
}): Promise<void> {
  for (const name of names) await rename(path.join(directory, name), path.join(outputDir, name))
}
