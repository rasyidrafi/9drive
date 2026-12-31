import { z } from 'zod'
import { fitsTier } from './video-hls-policy.js'
import { MAX_VIDEO_OUTPUT_FILES } from './video-output-budget.js'

const maxTiers = 2
const maxHeight = 1080
const maxWidth = 16_384
const maxDurationSeconds = 14_400
const durationTolerance = 1.02
const maxTiles = 100
const maxColumns = 10
const minIntervalMs = 5_000
const millisecondsPerSecond = 1_000
const tileWidth = 160
const tileHeight = 90
const digits = 4
const variant = z.strictObject({
  height: z.int().min(2).max(maxHeight),
  width: z.int().min(2).max(maxWidth),
  actualHeight: z.int().min(2).max(maxWidth),
  durations: z.array(z.number().positive()).min(1).max(MAX_VIDEO_OUTPUT_FILES),
  bandwidth: z.int().positive(),
  average: z.int().positive(),
  codecs: z.string().regex(/^avc1\.[a-f0-9]{6}(,mp4a\.40\.2)?$/).optional(),
}).refine(value => fitsTier({ width: value.width, height: value.actualHeight }, value.height) &&
  value.durations.reduce((sum, seconds) => sum + seconds, 0) <= maxDurationSeconds * durationTolerance)

const grid = z.strictObject({
  durationMs: z.int().positive().max(maxDurationSeconds * millisecondsPerSecond),
  intervalMs: z.int().min(minIntervalMs).max(maxDurationSeconds * millisecondsPerSecond),
  tileCount: z.int().positive().max(maxTiles),
  columns: z.int().positive().max(maxColumns),
  width: z.literal(tileWidth),
  height: z.literal(tileHeight),
}).refine(value => value.columns === Math.min(maxColumns, value.tileCount) &&
  value.tileCount === Math.ceil(value.durationMs / value.intervalMs))

const ladder = z.array(variant).min(1).max(maxTiers).refine(items =>
  new Set(items.map(item => item.height)).size === items.length &&
  items.every(item => item.durations.length === items[0].durations.length))

export const playbackIndex = z.strictObject({
  job: z.guid(),
  variants: ladder.optional(),
  grid: grid.optional(),
})
export type PlaybackIndex = z.infer<typeof playbackIndex>
export type StoryboardGrid = z.infer<typeof grid>
export type VideoVariant = z.infer<typeof variant>

export function segmentName(height: number, index: number) {
  return `${height}p-segment-${String(index).padStart(digits, '0')}.m4s`
}

function checkLadder(variants: VideoVariant[], names: string[]) {
  const children = new Set(names.filter(name => /^\d+p-/.test(name)))
  for (const { height, durations } of variants) {
    if (!children.delete(`${height}p-playlist.m3u8`) || !children.delete(`${height}p-init.mp4`)) return false
    for (const index of durations.keys()) if (!children.delete(segmentName(height, index + 1))) return false
  }
  return children.size === 0
}

// WHY: Keep only structured numbers and codec identifiers. All resource paths are derived
// WHY: locally and must match the complete, verified set of receipts from this worker job.
export function publishedIndex({ result, names, job }: {
  result: Record<string, unknown>; names: string[]; job: string | undefined
}): PlaybackIndex | undefined {
  if (result.variants === undefined && result.grid === undefined) return
  const parsed = playbackIndex.safeParse({ job, variants: result.variants, grid: result.grid })
  if (!parsed.success) throw new Error('Invalid playback index')
  const index = parsed.data
  if ((index.variants && (result.hls !== 'master.m3u8' || !checkLadder(index.variants, names))) ||
      (index.grid && result.storyboard !== 'storyboard.vtt')) throw new Error('Mismatched playback index')
  return index
}
