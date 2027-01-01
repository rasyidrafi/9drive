import { decodedPixelBudget, maxDurationSeconds, maxFrameRecords, maxVideoLongSide, maxVideoShortSide, outputFps, videoFrameBudget } from './video-policy.js'

export const maxRasterPixels = 64_000_000
export const maxAnimationFrames = 512
const maxComposedPixels = 256_000_000
const millisecondsPerSecond = 1000

// WHY: Encoding and proof operate on bounded batches. Cap total decoded work independently.
export function withinRasterBudget(pixels: number, frames: number) {
  return Number.isSafeInteger(pixels) && pixels > 0 && pixels <= maxRasterPixels &&
    Number.isSafeInteger(frames) && frames > 0 && frames <= maxAnimationFrames && pixels * frames <= maxComposedPixels
}

// WHY: Animations are bounded like video, not like stills. Admission uses the same
// WHY: 10 GiB input, 4K output, 30 fps output and 3-hour duration envelopes as video.
export type AnimationBudget = { width: number; height: number; frames: number; durationMs: number }

// WHY: The raw parsers have no Sharp timing; bound recorded frames by the video record ceiling.
export const maxAnimationParseFrames = maxFrameRecords

export function animationDurationMs(delays: number[] | undefined): number | undefined {
  if (!Array.isArray(delays) || delays.length === 0) return undefined
  let total = 0
  for (const delay of delays) {
    if (!Number.isInteger(delay) || delay <= 0 || !Number.isSafeInteger(delay)) return undefined
    total += delay
    if (!Number.isSafeInteger(total)) return undefined
  }
  return total
}

function positiveInteger(value: number) {
  return Number.isSafeInteger(value) && value > 0
}

function boundedDuration(durationMs: number) {
  return positiveInteger(durationMs) && durationMs <= maxDurationSeconds * millisecondsPerSecond
}

export function withinAnimationBudget(input: AnimationBudget) {
  const { width, height, frames, durationMs } = input
  if (!positiveInteger(width) || !positiveInteger(height) || !positiveInteger(frames) || !boundedDuration(durationMs)) return false
  const pixels = width * height
  if (!positiveInteger(pixels) || pixels > maxRasterPixels) return false
  return frames <= videoFrameBudget(width, height) && pixels * frames <= decodedPixelBudget
}

export function animationExceedsFps(frames: number, durationMs: number) {
  return frames * millisecondsPerSecond > durationMs * outputFps
}

export type AnimationPlan = { delays: number[]; sources: number[] }

// WHY: Video caps the output at 30 fps without raising lower rates. Animations do the same:
// WHY: pick the source frame covering each output slot and redistribute the same total duration.
export function planAnimationResample(delays: number[]): AnimationPlan {
  const durationMs = animationDurationMs(delays)
  if (durationMs === undefined || !animationExceedsFps(delays.length, durationMs)) {
    return { delays: [...delays], sources: delays.map((delay, index) => index) }
  }
  return { delays: resampledDelays(delays, durationMs), sources: resampledSources(delays, durationMs) }
}

function resampledDelays(delays: number[], durationMs: number) {
  const targetFrames = resampleTargetFrames(delays.length, durationMs)
  const base = Math.floor(durationMs / targetFrames)
  const remainder = durationMs - base * targetFrames
  return Array.from({ length: targetFrames }, (delay, index) => base + (index < remainder ? 1 : 0))
}

function resampleTargetFrames(frames: number, durationMs: number) {
  return Math.max(1, Math.min(frames, Math.floor(durationMs / millisecondsPerSecond * outputFps)))
}

function resampledSources(delays: number[], durationMs: number) {
  const cumulative: number[] = []
  let at = 0
  for (const delay of delays) {
    at += delay
    cumulative.push(at)
  }
  const targetFrames = resampleTargetFrames(delays.length, durationMs)
  return Array.from({ length: targetFrames }, (delay, index) => {
    const start = index * durationMs / targetFrames
    const candidate = cumulative.findIndex((value) => value > start)
    return candidate === -1 ? cumulative.length - 1 : candidate
  })
}

export type AnimationTarget = { width: number; height: number }

// WHY: Video output fits within 3840x2160 landscape or 2160x3840 portrait without upscaling.
export function animationTargetSize(width: number, height: number): AnimationTarget {
  const long = Math.max(width, height)
  const short = Math.min(width, height)
  const scale = Math.min(1, maxVideoLongSide / long, maxVideoShortSide / short)
  if (scale >= 1) return { width, height }
  return { width: Math.max(1, Math.floor(width * scale)), height: Math.max(1, Math.floor(height * scale)) }
}
