import { lstat, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { VIDEO_PLAYBACK_POLICY } from '../media/video-rate.js'
import { isArtifactSegment } from './artifact-name.js'
import { renderImage } from './image.js'
import { renderManualFrame } from './manual-frame.js'
import { renderStoryboard } from './storyboard.js'
import { renderVideo } from './video.js'
import { configuredTiers } from './video-hls.js'
import { videoOutputLimits } from './video-output-budget.js'
import { guardScratchWrite, requireScratchOutput } from '../workers/scratch-capacity.js'

const PRIVATE_DIRECTORY = 0o700
const PRIVATE_FILE = 0o600
const HLS_DIRECTORY = 'hls'
const MASTER_PLAYLIST = 'master.m3u8'
const VARIANT_PLAYLIST = 'playlist.m3u8'
const THUMBNAIL_NAME = 'thumbnail.webp'
const POSTER_NAME = 'poster.webp'

export type RemoteEngineOptions = {
  task: string
  input: string
  outputDir: string
  params: Record<string, unknown>
  signal: AbortSignal
  scratchOutputBytes?: bigint
}

type VideoOptions = RemoteEngineOptions & { outputDir: string }

function flatName(value: string): string {
  if (!isArtifactSegment(value) || value.includes('/') || value.includes('\\')) {
    throw new Error('invalid remote artifact name')
  }
  return value
}

function masterVariants(master: string): string[] {
  const lines = master.split(/\r?\n/)
  const variants: string[] = []
  for (const [index, line] of lines.entries()) {
    if (!line.startsWith('#EXT-X-STREAM-INF:')) continue
    const uri = lines.slice(index + 1).find(candidate => candidate !== '' && !candidate.startsWith('#'))
    const match = /^([0-9]+p)\/playlist\.m3u8$/.exec(uri ?? '')
    if (match === null) throw new Error('invalid HLS variant')
    variants.push(match[1])
  }
  if (variants.length === 0) throw new Error('invalid HLS master')
  return variants
}

function rewriteMaster(master: string): string {
  return master.split(/\r?\n/).map(line => {
    const match = /^([0-9]+p)\/playlist\.m3u8$/.exec(line)
    return match === null ? line : `${match[1]}-${VARIANT_PLAYLIST}`
  }).join('\n')
}

function rewritePlaylist(playlist: string, variant: string): string {
  return playlist.split(/\r?\n/).map(line => {
    if (line.startsWith('#EXT-X-MAP:URI="')) {
      const uri = /^#EXT-X-MAP:URI="([^"]+)"$/.exec(line)?.[1]
      if (uri === undefined) throw new Error('invalid HLS init resource')
      return `#EXT-X-MAP:URI="${variant}-${flatName(uri)}"`
    }
    if (line !== '' && !line.startsWith('#')) return `${variant}-${flatName(line)}`
    return line
  }).join('\n')
}

async function flattenVariant(options: {
  directory: string
  hls: string
  variant: string
  signal: AbortSignal
}): Promise<void> {
  const source = path.join(options.hls, options.variant)
  for (const entry of await readdir(source, { withFileTypes: true })) {
    options.signal.throwIfAborted()
    if (!entry.isFile()) throw new Error('invalid HLS output')
    const name = flatName(`${options.variant}-${entry.name}`)
    await rename(path.join(source, entry.name), path.join(options.directory, name))
  }
  const playlist = path.join(options.directory, `${options.variant}-${VARIANT_PLAYLIST}`)
  const text = await readFile(playlist, 'utf8')
  await writeFile(playlist, rewritePlaylist(text, options.variant), { mode: PRIVATE_FILE })
}

// DESIGN: Flatten HLS into top-level names so the worker transport and manifest
// DESIGN: never need nested paths or traversal.
async function flattenHls({ directory, hls, signal }: {
  directory: string
  hls: string
  signal: AbortSignal
}): Promise<string> {
  const master = await readFile(path.join(directory, hls), 'utf8')
  for (const variant of masterVariants(master)) {
    await flattenVariant({ directory, hls: path.join(directory, HLS_DIRECTORY), variant, signal })
  }
  await writeFile(path.join(directory, MASTER_PLAYLIST), rewriteMaster(master), {
    mode: PRIVATE_FILE,
    flag: 'wx',
  })
  await rm(path.join(directory, HLS_DIRECTORY), { recursive: true, force: true })
  return MASTER_PLAYLIST
}

async function imageTask(options: RemoteEngineOptions): Promise<Record<string, unknown>> {
  return await renderImage(options.input, { outputDir: options.outputDir, signal: options.signal })
}

async function assertVideoBudget(directory: string, { signal, scratchOutputBytes }: VideoOptions): Promise<void> {
  const limits = videoOutputLimits()
  const entries = await readdir(directory, { withFileTypes: true })
  if (entries.length > limits.files) throw new Error('video output budget exceeded')
  let total = 0
  for (const entry of entries) {
    signal.throwIfAborted()
    if (!entry.isFile()) throw new Error('invalid video output')
    const info = await lstat(path.join(directory, entry.name))
    if (!info.isFile() || info.size <= 0 || info.size > limits.fileBytes) throw new Error('video output budget exceeded')
    total += info.size
    if (total > limits.totalBytes) throw new Error('video output budget exceeded')
  }
  if (scratchOutputBytes !== undefined) requireScratchOutput({ plannedBytes: BigInt(total), outputLimit: scratchOutputBytes })
}

async function videoTask(options: VideoOptions): Promise<Record<string, unknown>> {
  const ratePolicy = options.params.ratePolicy
  if (ratePolicy !== undefined && ratePolicy !== VIDEO_PLAYBACK_POLICY) throw new Error('unsupported video playback policy')
  const tiers = options.params.tiers === undefined ? '' : options.params.tiers
  configuredTiers(tiers)
  const result = await renderVideo(options.input, {
    outputDir: options.outputDir, signal: options.signal, tiers, compressed: options.params.compressed === true,
    remoteBudget: { storyboard: options.params.storyboard === true,
      ...(options.scratchOutputBytes === undefined ? {} : { scratchOutputBytes: options.scratchOutputBytes }) },
  })
  const flattened: Record<string, unknown> = { ...result, ...(ratePolicy === VIDEO_PLAYBACK_POLICY && { ratePolicy }) }
  if (result.hls !== undefined) {
    flattened.hls = await flattenHls({ directory: options.outputDir, hls: result.hls, signal: options.signal })
  }
  if (options.params.storyboard === true) {
    const storyboard = await renderStoryboard(options.input, {
      outputDir: options.outputDir,
      signal: options.signal,
      onGrid: grid => { flattened.grid = grid },
    })
    if (storyboard !== undefined) flattened.storyboard = storyboard
  }
  await assertVideoBudget(options.outputDir, options)
  return flattened
}

function frameTimestamp(params: Record<string, unknown>): number {
  const value = params.timestampMs
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new Error('invalid frame timestamp')
  }
  return value
}

function frameMimeType(params: Record<string, unknown>): string {
  const value = params.mimeType
  if (typeof value !== 'string' || value === '') throw new Error('invalid frame mime type')
  return value
}

async function frameTask(options: RemoteEngineOptions): Promise<Record<string, unknown>> {
  const { thumbnail, poster } = await renderManualFrame(options.input, {
    timestampMs: frameTimestamp(options.params),
    mimeType: frameMimeType(options.params),
    signal: options.signal,
  })
  await writeFile(path.join(options.outputDir, THUMBNAIL_NAME), thumbnail, {
    mode: PRIVATE_FILE,
    flag: 'wx',
  })
  await writeFile(path.join(options.outputDir, POSTER_NAME), poster, { mode: PRIVATE_FILE, flag: 'wx' })
  return { thumbnail: THUMBNAIL_NAME, poster: POSTER_NAME }
}

function assertAbsolutePath(value: string, name: string): void {
  if (!path.isAbsolute(value)) throw new Error(`invalid ${name} path`)
}

export async function execute(options: RemoteEngineOptions): Promise<Record<string, unknown>> {
  options.signal.throwIfAborted()
  assertAbsolutePath(options.input, 'input')
  assertAbsolutePath(options.outputDir, 'output')
  await mkdir(options.outputDir, { recursive: true, mode: PRIVATE_DIRECTORY })
  if (options.task === 'image.rendition') return await imageTask(options)
  if (options.task === 'video.rendition') {
    const limit = options.scratchOutputBytes
    if (limit === undefined) return await videoTask(options)
    return await guardScratchWrite({ workRoot: options.outputDir, parent: options.signal }, (signal, freeOutputBytes) => videoTask({
      ...options, signal, scratchOutputBytes: limit < freeOutputBytes ? limit : freeOutputBytes,
    }))
  }
  if (options.task === 'video.frame') return await frameTask(options)
  throw new Error('unsupported remote task')
}
