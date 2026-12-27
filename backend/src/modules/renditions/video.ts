import type { BigIntStats } from 'node:fs'
import { chmod, link, lstat, mkdir, mkdtemp, open, rm, unlink } from 'node:fs/promises'
import { join, relative, resolve, sep } from 'node:path'
import type { RenderOptions } from './render-options.js'
import { configuredTiers, makeHls, outputTiers, publishHls } from './video-hls.js'
import { preflightVideoOutput, videoOutputLimits } from './video-output-budget.js'
import {
  aborted, BITS_PER_BYTE, durationMatches, ENCODE_TIMEOUT_MS, fastStart, inspectVideo, nonempty,
  PROBE_TIMEOUT_MS, runVideoTool, type Source, streamIndex, streamMaps, videoInputOptions,
} from './video-source.js'

export { inspectVideo, runVideoTool, videoInputOptions }
export type VideoResult = { state: 'ready' | 'original'; hls?: string; remux?: string; poster?: string }

const POSTER = 'poster.webp'
const PREVIEW = 'preview.mp4'
const HLS = 'hls'
const PRIVATE_FILE = 0o600
const PRIVATE_DIR = 0o700
const DIRECT_MAX_AXIS_EXCLUSIVE = 3840
const DIRECT_SHORT_SECONDS = 30
const DIRECT_MAX_BITRATE = 4_000_000
const MIN_INPUT_BYTES = 1n
const POSTER_MAX_AXIS = 1280
const POSTER_SEEK_FRACTION_DIVISOR = 10
const WEBP_HEADER_BYTES = 12
const RIFF_TAG_BYTES = 4
const WEBP_TAG_OFFSET = 8
const SEEK_DECIMALS = 3

type Output = { input: string; path: string; source: Source; signal: AbortSignal }

async function verifyPoster(path: string): Promise<void> {
  await nonempty(path)
  const header = Buffer.alloc(WEBP_HEADER_BYTES), file = await open(path, 'r')
  try {
    const { bytesRead } = await file.read(header, 0, WEBP_HEADER_BYTES, 0)
    if (bytesRead !== WEBP_HEADER_BYTES || header.toString('ascii', 0, RIFF_TAG_BYTES) !== 'RIFF' ||
        header.toString('ascii', WEBP_TAG_OFFSET, WEBP_HEADER_BYTES) !== 'WEBP') throw new Error('invalid video poster')
  } finally { await file.close() }
}

async function poster({ input, path, source, signal }: Output): Promise<void> {
  const seek = Math.min(1, source.duration / POSTER_SEEK_FRACTION_DIVISOR).toFixed(SEEK_DECIMALS)
  // WHY: WebP cannot carry video SAR. Convert to square pixels without enlarging either axis.
  const sar = 'if(gt(sar,0),sar,1)'
  const factor = `min(1,min(${POSTER_MAX_AXIS}/max(iw*${sar},ih),1/${sar}))`
  const scale = `scale=w='max(2,trunc(iw*${sar}*${factor}/2)*2)':h='max(2,trunc(ih*${factor}/2)*2)',setsar=1`
  const render = async (time: string) => await runVideoTool('ffmpeg', { args: ['-nostdin', '-y', '-v', 'error', '-filter_threads', '1',
    ...videoInputOptions(input), '-ss', time, '-map', `0:${streamIndex(source.video)}`, '-frames:v', '1', '-vf', scale,
    '-map_metadata', '-1', '-c:v', 'libwebp', '-threads:v', '1', '-quality', '80', '-f', 'image2', path], signal, timeout: PROBE_TIMEOUT_MS })
  const first = await render(seek)
  // WHY: A one-frame clip might not have a frame at the preferred timestamp.
  const made = first.code === 0 && await nonempty(path).then(() => true, () => false)
  if (!made) {
    await rm(path, { force: true })
    if ((await render('0')).code !== 0) throw new Error('video poster failed')
  }
  await verifyPoster(path)
  await chmod(path, PRIVATE_FILE)
}

async function remux({ input, path, source, signal }: Output): Promise<void> {
  const maps = streamMaps(source)
  const result = await runVideoTool('ffmpeg', { args: ['-nostdin', '-y', '-v', 'error', ...videoInputOptions(input), ...maps,
    '-map_metadata', '-1', '-map_chapters', '-1', '-c', 'copy', '-movflags', '+faststart', '-f', 'mp4', path], signal, timeout: ENCODE_TIMEOUT_MS })
  if (result.code !== 0) throw new Error('video remux failed')
  const size = await nonempty(path)
  const after = await inspectVideo(path, { size, signal })
  if (!after.compatible || !after.mp4 || !await fastStart(path, size) ||
      !durationMatches(after.duration, source.duration) || (after.audio !== undefined) !== (source.audio !== undefined)) {
    throw new Error('invalid video remux')
  }
  await chmod(path, PRIVATE_FILE)
}

/* WHY: Only a complete leading moov describes the streams without reading payload.
   ffprobe computes bitrate from the truncated file, so recalculate it from total bytes. */
export async function directFromPrefix(input: string, { total, signal }: { total: bigint; signal: AbortSignal }): Promise<boolean> {
  try {
    if (!await fastStart(input, (await lstat(input)).size)) return false
    const source = await inspectVideo(input, { size: Number(total), signal })
    return source.mp4 && source.compatible && Math.max(source.width, source.height) < DIRECT_MAX_AXIS_EXCLUSIVE &&
      (source.duration <= DIRECT_SHORT_SECONDS || Number(total) * BITS_PER_BYTE / source.duration <= DIRECT_MAX_BITRATE)
  } catch {
    signal.throwIfAborted()
    return false
  }
}

async function statInput(input: string, outputDir: string): Promise<BigIntStats> {
  const inputRelative = relative(outputDir, input)
  if (inputRelative === POSTER || inputRelative === PREVIEW || inputRelative === HLS ||
      inputRelative.startsWith(`${HLS}${sep}`)) throw new Error('video input overlaps rendition output')
  const stat = await lstat(input, { bigint: true })
  if (!stat.isFile() || stat.size < MIN_INPUT_BYTES || stat.size > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('invalid video input')
  return stat
}

async function assertUnchanged(input: string, before: BigIntStats): Promise<void> {
  const after = await lstat(input, { bigint: true })
  if (!after.isFile() || before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size ||
      before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) throw new Error('video input changed during rendition')
}

type Artifact = typeof PREVIEW | typeof POSTER | typeof HLS
type RenditionPlan = { needsRemux: boolean; needsHls: boolean }
type Staging = { work: string; outputDir: string; signal: AbortSignal; published: Artifact[] }

async function publish({ work, outputDir, signal, published }: Staging, { needsRemux, needsHls }: RenditionPlan): Promise<void> {
  aborted(signal)
  const files = needsRemux ? [PREVIEW, POSTER] as const : [POSTER] as const
  for (const name of files) {
    const staged = join(work, name)
    await link(staged, join(outputDir, name))
    published.push(name)
    await unlink(staged)
  }
  if (needsHls) {
    await publishHls({ staged: join(work, HLS), dest: join(outputDir, HLS), signal })
    published.push(HLS)
  }
  aborted(signal)
}

async function rollback(outputDir: string, published: Artifact[]): Promise<void> {
  for (const name of published.reverse()) {
    const path = join(outputDir, name)
    if (name === HLS) await rm(path, { recursive: true, force: true })
    else await unlink(path).catch(() => undefined)
  }
}

async function renditionPlan(source: Source, file: { input: string; size: number }): Promise<RenditionPlan> {
  const needsRemux = source.compatible && (!source.mp4 || !await fastStart(file.input, file.size))
  const needsHls = !source.compatible || Math.max(source.width, source.height) >= DIRECT_MAX_AXIS_EXCLUSIVE ||
    (source.duration > DIRECT_SHORT_SECONDS && source.bitrate > DIRECT_MAX_BITRATE)
  return { needsRemux, needsHls }
}

type VideoWork = { input: string; work: string; source: Source; signal: AbortSignal; requestedTiers: number[]; plan: RenditionPlan }

async function renderArtifacts({ input, work, source, signal, requestedTiers, plan }: VideoWork): Promise<void> {
  await poster({ input, path: join(work, POSTER), source, signal })
  if (plan.needsRemux) await remux({ input, path: join(work, PREVIEW), source, signal })
  if (plan.needsHls) await makeHls({ input, dir: join(work, HLS), source, signal, requestedTiers })
}

function videoResult({ needsHls, needsRemux }: RenditionPlan): VideoResult {
  return { state: needsHls || needsRemux ? 'ready' : 'original', ...(needsHls ? { hls: 'hls/master.m3u8' } : {}),
    ...(needsRemux ? { remux: PREVIEW } : {}), poster: POSTER }
}

// WHY: Keep original input untouched. Caller owns view-based scheduling and browser-specific fallback.
export async function renderVideo(input: string, { outputDir, signal, tiers, remoteBudget }: RenderOptions & { tiers?: unknown; remoteBudget?: { storyboard: boolean } }): Promise<VideoResult> {
  aborted(signal)
  input = resolve(input)
  outputDir = resolve(outputDir)
  const before = await statInput(input, outputDir)
  const source = await inspectVideo(input, { size: Number(before.size), signal })
  const plan = await renditionPlan(source, { input, size: Number(before.size) })
  const requestedTiers = plan.needsHls ? configuredTiers(tiers) : []
  if (remoteBudget !== undefined) {
    preflightVideoOutput({ duration: source.duration, tiers: plan.needsHls ? outputTiers(source.height, requestedTiers) : [],
      remuxBytes: plan.needsRemux ? Number(before.size) : 0, storyboard: remoteBudget.storyboard, limits: videoOutputLimits() })
  }
  await mkdir(outputDir, { recursive: true, mode: PRIVATE_DIR })
  const work = await mkdtemp(join(outputDir, '.video-'))
  const published: Artifact[] = []
  try {
    await renderArtifacts({ input, work, source, signal, requestedTiers, plan })
    await assertUnchanged(input, before)
    await publish({ work, outputDir, signal, published }, plan)
    return videoResult(plan)
  } catch (error) {
    await rollback(outputDir, published)
    throw error
  } finally {
    await rm(work, { recursive: true, force: true })
  }
}
