import { randomBytes } from 'node:crypto'
import type { BigIntStats } from 'node:fs'
import { lstat, mkdir, rename, unlink, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { StoryboardGrid } from './playback-index.js'
import type { RenderOptions } from './render-options.js'
import { checkAbort, inputSecurityArgs, probe, run } from './storyboard-process.js'
import { webpSize } from './storyboard-webp.js'

const VTT_NAME = 'storyboard.vtt'
const SPRITE_NAME = 'storyboard.webp'
const TEMP_TOKEN_BYTES = 8

const TILE_WIDTH = 160
const TILE_HEIGHT = 90
const MAX_COLUMNS = 10
const MAX_TILES = 100
const MIN_INTERVAL_MS = 5_000
const VTT_TIMESTAMP = {
  msPerSecond: 1_000,
  secondsPerMinute: 60,
  msPerMinute: 60_000,
  msPerHour: 3_600_000,
  millisDigits: 3,
}

const MAX_INPUT_BYTES = 2_147_483_648n
const MIN_INPUT_BYTES = 1n
const MAX_SPRITE_BYTES = 4_194_304
const MAX_VTT_BYTES = 65_536
const GENERATE_TIMEOUT_MS = 30_000

function planStoryboard(durationMs: number) {
  const { msPerSecond } = VTT_TIMESTAMP
  // WHY: Whole-second intervals bound the tile count and keep FFmpeg selection simple.
  const intervalMs = Math.max(
    MIN_INTERVAL_MS,
    Math.ceil(durationMs / MAX_TILES / msPerSecond) * msPerSecond,
  )
  const tileCount = Math.ceil(durationMs / intervalMs)
  if (tileCount < 1 || tileCount > MAX_TILES) return null
  const columns = Math.min(tileCount, MAX_COLUMNS)
  const rows = Math.ceil(tileCount / columns)
  return {
    intervalSeconds: intervalMs / msPerSecond,
    intervalMs,
    tileCount,
    columns,
    rows,
    width: columns * TILE_WIDTH,
    height: rows * TILE_HEIGHT,
  }
}

function timestamp(ms: number): string {
  const { msPerHour, msPerMinute, msPerSecond, secondsPerMinute, millisDigits } = VTT_TIMESTAMP
  const hours = Math.floor(ms / msPerHour)
  const minutes = Math.floor(ms / msPerMinute) % secondsPerMinute
  const seconds = Math.floor(ms / msPerSecond) % secondsPerMinute
  const millis = ms % msPerSecond
  const pad = (value: number, length: number) => String(value).padStart(length, '0')
  return `${pad(hours, 2)}:${pad(minutes, 2)}:${pad(seconds, 2)}.${pad(millis, millisDigits)}`
}

type StoryboardPlan = NonNullable<ReturnType<typeof planStoryboard>>

function buildVtt(durationMs: number, { intervalMs, tileCount, columns }: StoryboardPlan): string {
  const cues: string[] = []
  for (let index = 0; index < tileCount; index++) {
    const start = index * intervalMs
    const end = Math.min(durationMs, start + intervalMs)
    if (end <= start) continue
    const tileX = (index % columns) * TILE_WIDTH
    const tileY = Math.floor(index / columns) * TILE_HEIGHT
    cues.push(
      `${timestamp(start)} --> ${timestamp(end)}\n` +
        `${SPRITE_NAME}#xywh=${tileX},${tileY},${TILE_WIDTH},${TILE_HEIGHT}`,
    )
  }
  if (!cues.length) return ''
  return `WEBVTT\n\n${cues.join('\n\n')}\n`
}

function spriteFilter(plan: StoryboardPlan): string {
  const interval = plan.intervalSeconds
  return [
    'setpts=PTS-STARTPTS',
    `select=isnan(prev_selected_t)+gt(floor(t/${interval})\\,floor(prev_selected_t/${interval}))`,
    `trim=end_frame=${plan.tileCount}`,
    `scale=${TILE_WIDTH}:${TILE_HEIGHT}:force_original_aspect_ratio=decrease:flags=bicubic,setsar=1`,
    `pad=${TILE_WIDTH}:${TILE_HEIGHT}:(ow-iw)/2:(oh-ih)/2:color=black`,
    `tile=${plan.columns}x${plan.rows}`,
  ].join(',')
}

async function generateSprite(
  input: string,
  { stream, plan, signal }: { stream: number; plan: StoryboardPlan; signal: AbortSignal },
): Promise<Buffer | undefined> {
  const args = [
    '-hide_banner',
    '-loglevel',
    'error',
    '-nostdin',
    '-y',
    '-xerror',
    ...inputSecurityArgs,
    '-filter_threads',
    '1',
    '-filter_complex_threads',
    '1',
    '-i',
    input,
    '-map',
    `0:${stream}`,
    '-an',
    '-sn',
    '-dn',
    '-vf',
    spriteFilter(plan),
    '-frames:v',
    '1',
    '-c:v',
    'libwebp',
    '-quality',
    '75',
    '-threads:v',
    '1',
    '-f',
    'webp',
    'pipe:1',
  ]
  const sprite = await run('ffmpeg', {
    args,
    signal,
    timeoutMs: GENERATE_TIMEOUT_MS,
    maxStdout: MAX_SPRITE_BYTES,
  })
  if (!sprite) return undefined
  const size = webpSize(sprite)
  if (!size || size.width !== plan.width || size.height !== plan.height) return undefined
  return sprite
}

async function unchanged(input: string, before: BigIntStats): Promise<boolean> {
  try {
    const after = await lstat(input, { bigint: true })
    return (
      after.isFile() &&
      after.dev === before.dev &&
      after.ino === before.ino &&
      after.size === before.size &&
      after.mtimeNs === before.mtimeNs
    )
  } catch {
    return false
  }
}

async function publish(
  outputDir: string,
  { sprite, vtt, signal }: { sprite: Buffer; vtt: string; signal: AbortSignal },
): Promise<void> {
  const directory = resolve(outputDir)
  await mkdir(directory, { recursive: true })
  checkAbort(signal)
  const token = `${process.pid}-${randomBytes(TEMP_TOKEN_BYTES).toString('hex')}`
  const targetImage = join(directory, SPRITE_NAME)
  const targetVtt = join(directory, VTT_NAME)
  const tempImage = join(directory, `.${SPRITE_NAME}.${token}.tmp`)
  const tempVtt = join(directory, `.${VTT_NAME}.${token}.tmp`)
  try {
    await writeFile(tempImage, sprite, { flag: 'wx' })
    await writeFile(tempVtt, Buffer.from(vtt, 'utf8'), { flag: 'wx' })
    checkAbort(signal)
    await rename(tempImage, targetImage)
    await rename(tempVtt, targetVtt)
  } finally {
    await unlink(tempImage).catch(() => undefined)
    await unlink(tempVtt).catch(() => undefined)
  }
}

function isLocalPath(value: string): boolean {
  return typeof value === 'string' && value.length > 0 && !value.includes('\0')
}

async function readSource(
  inputPath: string,
  signal: AbortSignal,
): Promise<BigIntStats | undefined> {
  let source: BigIntStats
  try {
    source = await lstat(inputPath, { bigint: true })
  } catch {
    checkAbort(signal)
    return undefined
  }
  if (!source.isFile() || source.size < MIN_INPUT_BYTES || source.size > MAX_INPUT_BYTES)
    return undefined
  checkAbort(signal)
  return source
}

export async function renderStoryboard(
  input: string,
  { outputDir, signal, onGrid }: RenderOptions & { onGrid?: (grid: StoryboardGrid) => void },
): Promise<string | undefined> {
  checkAbort(signal)
  if (![input, outputDir].every(isLocalPath)) return undefined
  const inputPath = resolve(input)
  const source = await readSource(inputPath, signal)
  if (!source) return undefined

  const info = await probe(inputPath, signal)
  if (!info) return undefined
  const plan = planStoryboard(info.durationMs)
  if (!plan) return undefined

  const sprite = await generateSprite(inputPath, { stream: info.stream, plan, signal })
  if (!sprite) return undefined
  const vtt = buildVtt(info.durationMs, plan)
  if (!vtt || Buffer.byteLength(vtt) > MAX_VTT_BYTES) return undefined
  checkAbort(signal)
  if (!(await unchanged(inputPath, source))) return undefined

  await publish(outputDir, { sprite, vtt, signal })
  onGrid?.({ durationMs: info.durationMs, intervalMs: plan.intervalMs, tileCount: plan.tileCount,
    columns: plan.columns, width: TILE_WIDTH, height: TILE_HEIGHT })
  return VTT_NAME
}
