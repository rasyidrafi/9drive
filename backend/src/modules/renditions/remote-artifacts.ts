import { lstat, open, rename } from 'node:fs/promises'
import path from 'node:path'
import { isArtifactSegment } from './artifact-name.js'
import { MAX_VIDEO_OUTPUT_FILES, videoOutputLimits } from './video-output-budget.js'
import { webpSize } from './storyboard-webp.js'
import { fastStart, inspectVideo } from './video-source.js'
import type { Rendered } from './worker-types.js'

const MAX_NAME_BYTES = 240
const MAX_PLAYLIST_BYTES = 1_048_576
const MAX_IMAGE_BYTES = 8_388_608
const MAX_POSTER_BYTES = 8_388_608
const MAX_FRAME_BYTES = 8_388_608
const MAX_STORYBOARD_BYTES = 65_536
const MAX_SPRITE_BYTES = 4_194_304
const IMAGE_EDGE = 1600
const POSTER_EDGE = 1280
const THUMBNAIL_EDGE = 384
const SPRITE_EDGE = 1600

type ReadOptions = { directory: string; name: string; maxBytes: number }
type WebpOptions = ReadOptions & { maxEdge: number }
type VideoOptions = ReadOptions & { signal: AbortSignal }
type HlsOptions = { directory: string; master: string; maxBytes: number; signal: AbortSignal }
type StoryboardOptions = { directory: string; vtt: string; maxBytes: number }
type Validated = { rendered: Rendered; names: string[] }

// DESIGN: Remote workers return flat names; validate them before moving into the
// DESIGN: private artifact directory.
export function flatName(value: unknown): string | undefined {
  if (typeof value !== 'string' || value === '' || value.length > MAX_NAME_BYTES) return undefined
  if (value.includes('/') || value.includes('\\') || value.includes('\0')) return undefined
  return isArtifactSegment(value) ? value : undefined
}

function hasExtension(name: string, extensions: readonly string[]): boolean {
  const extension = name.slice(name.lastIndexOf('.') + 1)
  return extensions.includes(extension)
}

function named(value: unknown, extensions: readonly string[]): string | undefined {
  if (value === undefined) return undefined
  const name = flatName(value)
  if (name === undefined || !hasExtension(name, extensions)) {
    throw new Error('invalid remote artifact name')
  }
  return name
}

function resultState(value: unknown): 'ready' | 'original' {
  if (value === 'ready' || value === 'original') return value
  throw new Error('invalid remote rendition state')
}

async function readBounded({ directory, name, maxBytes }: ReadOptions): Promise<Buffer> {
  const target = path.join(directory, name)
  const before = await lstat(target)
  if (!before.isFile() || before.size <= 0 || before.size > maxBytes) {
    throw new Error('invalid remote artifact size')
  }
  const handle = await open(target, 'r')
  try {
    const after = await handle.stat()
    if (!after.isFile() || after.size !== before.size || after.dev !== before.dev || after.ino !== before.ino) {
      throw new Error('remote artifact changed')
    }
    const bytes = Buffer.alloc(after.size)
    let offset = 0
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset)
      if (bytesRead <= 0) throw new Error('invalid remote artifact')
      offset += bytesRead
    }
    return bytes
  } finally {
    await handle.close()
  }
}

async function readWebp({ directory, name, maxBytes, maxEdge }: WebpOptions): Promise<Buffer> {
  const bytes = await readBounded({ directory, name, maxBytes })
  const size = webpSize(bytes)
  if (size === null || size.width > maxEdge || size.height > maxEdge) {
    throw new Error('invalid remote webp artifact')
  }
  return bytes
}

async function assertFile({ directory, name, maxBytes }: ReadOptions): Promise<void> {
  const info = await lstat(path.join(directory, name))
  if (!info.isFile() || info.size <= 0 || info.size > maxBytes) {
    throw new Error('invalid remote HLS resource')
  }
}

async function validateRemux({ directory, name, maxBytes, signal }: VideoOptions): Promise<void> {
  const target = path.join(directory, name)
  const info = await lstat(target)
  if (!info.isFile() || info.size <= 0 || info.size > maxBytes) {
    throw new Error('invalid remote remux size')
  }
  const source = await inspectVideo(target, { size: info.size, signal })
  if (!source.mp4 || !source.compatible || !(await fastStart(target, info.size))) {
    throw new Error('invalid remote remux')
  }
}

function masterVariants(text: string): string[] {
  if (!text.startsWith('#EXTM3U\n')) throw new Error('invalid remote HLS master')
  const lines = text.split(/\r?\n/)
  const variants: string[] = []
  for (const [index, line] of lines.entries()) {
    if (!line.startsWith('#EXT-X-STREAM-INF:')) continue
    const uri = lines.slice(index + 1).find(candidate => candidate !== '' && !candidate.startsWith('#'))
    const name = named(uri, ['m3u8'])
    if (name === undefined) throw new Error('invalid remote HLS variant')
    variants.push(name)
  }
  if (variants.length === 0) throw new Error('invalid remote HLS master')
  return variants
}

function playlistResources(text: string): string[] {
  if (!text.startsWith('#EXTM3U\n') || !text.includes('#EXT-X-ENDLIST')) {
    throw new Error('invalid remote HLS playlist')
  }
  const resources: string[] = []
  for (const line of text.split(/\r?\n/)) {
    if (line === '') continue
    if (line.startsWith('#')) {
      const map = /^#EXT-X-MAP:URI="([^"]+)"$/.exec(line)
      if (map !== null) resources.push(map[1])
      else if (line.includes('URI=')) throw new Error('unexpected remote HLS resource')
      continue
    }
    resources.push(line)
  }
  return resources
}

async function validateHls({ directory, master, maxBytes, signal }: HlsOptions): Promise<string[]> {
  const masterBytes = await readBounded({ directory, name: master, maxBytes: MAX_PLAYLIST_BYTES })
  const names = new Set<string>([master])
  for (const variant of masterVariants(masterBytes.toString('utf8'))) {
    signal.throwIfAborted()
    const playlist = await readBounded({ directory, name: variant, maxBytes: MAX_PLAYLIST_BYTES })
    names.add(variant)
    for (const resource of playlistResources(playlist.toString('utf8'))) {
      const name = named(resource, ['m3u8', 'mp4', 'm4s'])
      if (name === undefined) throw new Error('invalid remote HLS resource name')
      if (!names.has(name)) {
        names.add(name)
        if (names.size > MAX_VIDEO_OUTPUT_FILES) throw new Error('too many remote HLS resources')
        await assertFile({ directory, name, maxBytes })
      }
    }
  }
  return [...names]
}

function storyboardSprite(text: string): string {
  if (!text.startsWith('WEBVTT')) throw new Error('invalid remote storyboard')
  const match = /([^\s#]+)#xywh=/.exec(text)
  const name = named(match?.[1], ['webp'])
  if (name === undefined) throw new Error('invalid remote storyboard sprite')
  return name
}

async function validateStoryboard({ directory, vtt, maxBytes }: StoryboardOptions): Promise<string[]> {
  const bytes = await readBounded({ directory, name: vtt, maxBytes: MAX_STORYBOARD_BYTES })
  const sprite = storyboardSprite(bytes.toString('utf8'))
  await readWebp({ directory, name: sprite, maxBytes: MAX_SPRITE_BYTES, maxEdge: SPRITE_EDGE })
  return [vtt, sprite]
}

type ImageValidation = { directory: string; result: Record<string, unknown>; maxBytes: number }

export async function validateImageResult({
  directory,
  result,
  maxBytes,
}: ImageValidation): Promise<Validated> {
  const state = resultState(result.state)
  const image = named(result.image, ['webp'])
  if (state === 'ready' && image === undefined) throw new Error('missing remote image')
  if (state === 'original' && image !== undefined) throw new Error('unexpected remote image')
  if (image !== undefined) {
    await readWebp({ directory, name: image, maxBytes: Math.min(maxBytes, MAX_IMAGE_BYTES), maxEdge: IMAGE_EDGE })
  }
  return { rendered: { state, ...(image === undefined ? {} : { image }) }, names: image === undefined ? [] : [image] }
}

type VideoNames = { poster?: string; remux?: string; hls?: string; storyboard?: string }
type VideoValidation = { directory: string; result: Record<string, unknown>; maxBytes: number; signal: AbortSignal }
type VideoNameValidation = { directory: string; names: VideoNames; maxBytes: number; signal: AbortSignal }

function videoNames(result: Record<string, unknown>): VideoNames {
  return {
    poster: named(result.poster, ['webp']),
    remux: named(result.remux, ['mp4']),
    hls: named(result.hls, ['m3u8']),
    storyboard: named(result.storyboard, ['vtt']),
  }
}

async function validateVideoNames({ directory, names, maxBytes, signal }: VideoNameValidation): Promise<string[]> {
  const files = new Set<string>()
  if (names.poster !== undefined) {
    await readWebp({ directory, name: names.poster, maxBytes: Math.min(maxBytes, MAX_POSTER_BYTES), maxEdge: POSTER_EDGE })
    files.add(names.poster)
  }
  if (names.remux !== undefined) {
    await validateRemux({ directory, name: names.remux, maxBytes, signal })
    files.add(names.remux)
  }
  if (names.hls !== undefined) {
    for (const name of await validateHls({ directory, master: names.hls, maxBytes, signal })) files.add(name)
  }
  if (names.storyboard !== undefined) {
    for (const name of await validateStoryboard({ directory, vtt: names.storyboard, maxBytes })) files.add(name)
  }
  return [...files]
}

function renderedVideo(state: Rendered['state'], names: VideoNames): Rendered {
  return {
    state,
    ...(names.poster === undefined ? {} : { poster: names.poster }),
    ...(names.remux === undefined ? {} : { remux: names.remux }),
    ...(names.hls === undefined ? {} : { hls: names.hls }),
    ...(names.storyboard === undefined ? {} : { storyboard: names.storyboard }),
  }
}

export async function validateVideoResult({
  directory,
  result,
  maxBytes,
  signal,
}: VideoValidation): Promise<Validated> {
  const state = resultState(result.state)
  const names = videoNames(result)
  if (state === 'ready' && names.poster === undefined && names.remux === undefined && names.hls === undefined) {
    throw new Error('missing remote video artifacts')
  }
  const limits = videoOutputLimits()
  const files = await validateVideoNames({ directory, names, maxBytes: Math.min(maxBytes, limits.fileBytes), signal })
  if (files.length > limits.files) throw new Error('too many remote video artifacts')
  let total = 0
  for (const name of files) {
    signal.throwIfAborted()
    const info = await lstat(path.join(directory, name))
    total += info.size
    if (total > limits.totalBytes) throw new Error('remote video output budget exceeded')
  }
  return { rendered: renderedVideo(state, names), names: files }
}

export async function validateFrameResult(
  directory: string,
  result: Record<string, unknown>,
): Promise<{ thumbnail: Buffer; poster: Buffer }> {
  const thumbnail = named(result.thumbnail, ['webp'])
  const poster = named(result.poster, ['webp'])
  if (thumbnail === undefined || poster === undefined) throw new Error('missing remote frame artifacts')
  return {
    thumbnail: await readWebp({ directory, name: thumbnail, maxBytes: MAX_FRAME_BYTES, maxEdge: THUMBNAIL_EDGE }),
    poster: await readWebp({ directory, name: poster, maxBytes: MAX_FRAME_BYTES, maxEdge: POSTER_EDGE }),
  }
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
