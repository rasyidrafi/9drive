import type { BigIntStats } from 'node:fs'
import { chmod, link, lstat, mkdir, mkdtemp, open, rm, unlink } from 'node:fs/promises'
import { join, relative, resolve, sep } from 'node:path'
import { VIDEO_1080_MAX_BPS, VIDEO_720_MAX_BPS, VIDEO_MAX_FPS } from '../media/video-rate.js'
import { HLS_AUDIO_BITRATE, VIDEO_720_TIER, VIDEO_1080_TIER, fitsTier, hlsVideoBitrate } from './video-hls-policy.js'
import type { VideoVariant } from './playback-index.js'
import type { RenderOptions } from './render-options.js'
import { configuredTiers, makeHls, previewVideoOptions, publishHls } from './video-hls.js'
import { preflightVideoOutput, videoOutputLimits } from './video-output-budget.js'
import { requireScratchOutput } from '../workers/scratch-capacity.js'
import {
  aborted, BITS_PER_BYTE, durationMatches, ENCODE_TIMEOUT_MS, fastStart, inspectVideo, nonempty,
  PROBE_TIMEOUT_MS, runVideoTool, type Source, streamIndex, streamMaps, videoInputOptions,
} from './video-source.js'

export { inspectVideo, runVideoTool, videoInputOptions }
export type VideoResult = { state: 'ready' | 'original'; hls?: string; remux?: string; poster?: string; variants?: VideoVariant[]; safeOriginal?: true }

const POSTER = 'poster.webp'
const PREVIEW = 'preview.mp4'
const HLS = 'hls'
const PRIVATE_FILE = 0o600
const PRIVATE_DIR = 0o700
const DIRECT_AUDIO_AND_MUX_BPS = 200_000
const MIN_INPUT_BYTES = 1n
const POSTER_MAX_AXIS = 1280
const POSTER_SEEK_FRACTION_DIVISOR = 10
const WEBP_HEADER_BYTES = 12
const RIFF_TAG_BYTES = 4
const WEBP_TAG_OFFSET = 8
const SEEK_DECIMALS = 3
const OUTPUT_MUX_HEADROOM = 1.05
const AUXILIARY_OUTPUT_BYTES = 8_388_608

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

async function previewMp4({ input, path, source, signal }: Output, normalize: boolean): Promise<void> {
  const maps = streamMaps(source)
  const result = await runVideoTool('ffmpeg', { args: ['-nostdin', '-y', '-v', 'error', '-filter_threads', '1', ...videoInputOptions(input), ...maps,
    '-map_metadata', '-1', '-map_chapters', '-1', ...(normalize ? previewVideoOptions(source, { tier: VIDEO_720_TIER }) : ['-c', 'copy']), '-movflags', '+faststart', '-f', 'mp4', path], signal, timeout: ENCODE_TIMEOUT_MS })
  if (result.code !== 0) throw new Error('video preview failed')
  const size = await nonempty(path)
  const after = await inspectVideo(path, { size, signal })
  if (!after.compatible || !after.mp4 || !await fastStart(path, size) ||
      (normalize && !fitsTier(after, VIDEO_720_TIER)) || !durationMatches(after.duration, source.duration) || (after.audio !== undefined) !== (source.audio !== undefined)) {
    throw new Error('invalid video remux')
  }
  await chmod(path, PRIVATE_FILE)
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
type RenditionPlan = { mp4?: 'remux' | 'encode'; tiers: number[]; copyTop: boolean; safeOriginal: boolean }
type Staging = { work: string; outputDir: string; signal: AbortSignal; published: Artifact[] }

async function publish({ work, outputDir, signal, published }: Staging, { mp4, tiers }: RenditionPlan): Promise<void> {
  aborted(signal)
  const files = mp4 ? [PREVIEW, POSTER] as const : [POSTER] as const
  for (const name of files) {
    const staged = join(work, name)
    await link(staged, join(outputDir, name))
    published.push(name)
    await unlink(staged)
  }
  if (tiers.length) {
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

function canCopyTop(source: Source): boolean {
  return source.compatible && source.mp4 && source.rotation === 0 && source.fps <= VIDEO_MAX_FPS &&
    fitsTier(source, VIDEO_1080_TIER) && source.bitrate <= VIDEO_1080_MAX_BPS + DIRECT_AUDIO_AND_MUX_BPS
}

async function renditionPlan(source: Source, { input, size, compressed, requested }: {
  input: string; size: number; compressed: boolean; requested: number[]
}): Promise<RenditionPlan> {
  if (fitsTier(source, VIDEO_720_TIER)) {
    const tracksFit = source.compatible && source.fps <= VIDEO_MAX_FPS && source.bitrate <= VIDEO_720_MAX_BPS + DIRECT_AUDIO_AND_MUX_BPS
    const mp4 = !tracksFit ? 'encode' : !source.mp4 || !await fastStart(input, size) ? 'remux' : undefined
    return { mp4, tiers: [], copyTop: false, safeOriginal: mp4 === undefined }
  }
  return { tiers: compressed ? requested : [], copyTop: compressed && canCopyTop(source), safeOriginal: false }
}

function checkOutputBudget(plan: RenditionPlan, { size, duration, storyboard, scratchOutputBytes }: {
  size: number; duration: number; storyboard: boolean; scratchOutputBytes?: bigint
}) {
  const bytes = plan.mp4 === 'encode' ? Math.ceil(duration * (VIDEO_720_MAX_BPS + DIRECT_AUDIO_AND_MUX_BPS) / BITS_PER_BYTE) : size
  const estimate = preflightVideoOutput({ duration, tiers: plan.tiers, remuxBytes: plan.mp4 ? bytes : 0, storyboard, limits: videoOutputLimits() })
  if (scratchOutputBytes === undefined) return
  // WHY: Failed copies are removed before fallback encoding, so reserve the greater size rather than both.
  const copiedTop = plan.copyTop && plan.tiers.includes(VIDEO_1080_TIER)
    ? Math.max(0, size - Math.ceil(duration * (hlsVideoBitrate(VIDEO_1080_TIER) + HLS_AUDIO_BITRATE) / BITS_PER_BYTE)) : 0
  const plannedBytes = Math.ceil((estimate + copiedTop) * OUTPUT_MUX_HEADROOM) + AUXILIARY_OUTPUT_BYTES
  requireScratchOutput({ plannedBytes: BigInt(plannedBytes), outputLimit: scratchOutputBytes })
}

type VideoWork = { input: string; work: string; source: Source; signal: AbortSignal; plan: RenditionPlan }

async function renderArtifacts({ input, work, source, signal, plan }: VideoWork): Promise<VideoVariant[] | undefined> {
  await poster({ input, path: join(work, POSTER), source, signal })
  if (plan.mp4) await previewMp4({ input, path: join(work, PREVIEW), source, signal }, plan.mp4 === 'encode')
  if (plan.tiers.length) return await makeHls({ input, dir: join(work, HLS), source, signal, requestedTiers: plan.tiers, copyTop: plan.copyTop })
}

function videoResult({ tiers, mp4, safeOriginal }: RenditionPlan): VideoResult {
  return { state: tiers.length || mp4 ? 'ready' : 'original', ...(tiers.length ? { hls: 'hls/master.m3u8' } : {}),
    ...(mp4 ? { remux: PREVIEW } : {}), ...(safeOriginal && { safeOriginal: true }), poster: POSTER }
}

// WHY: Keep original input untouched. Caller owns view-based scheduling and browser-specific fallback.
export async function renderVideo(input: string, { outputDir, signal, tiers, compressed = false, remoteBudget }: RenderOptions & {
  tiers?: unknown; compressed?: boolean; remoteBudget?: { storyboard: boolean; scratchOutputBytes?: bigint }
}): Promise<VideoResult> {
  aborted(signal)
  input = resolve(input)
  outputDir = resolve(outputDir)
  const requested = configuredTiers(tiers)
  const before = await statInput(input, outputDir)
  const size = Number(before.size)
  const source = await inspectVideo(input, { size, signal })
  const plan = await renditionPlan(source, { input, size, compressed, requested })
  if (remoteBudget !== undefined) checkOutputBudget(plan, { size, duration: source.duration, ...remoteBudget })
  await mkdir(outputDir, { recursive: true, mode: PRIVATE_DIR })
  const work = await mkdtemp(join(outputDir, '.video-'))
  const published: Artifact[] = []
  try {
    const variants = await renderArtifacts({ input, work, source, signal, plan })
    await assertUnchanged(input, before)
    await publish({ work, outputDir, signal, published }, plan)
    return { ...videoResult(plan), ...(remoteBudget && variants && { variants }) }
  } catch (error) {
    await rollback(outputDir, published)
    throw error
  } finally {
    await rm(work, { recursive: true, force: true })
  }
}
