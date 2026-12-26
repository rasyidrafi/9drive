import { lstat } from 'node:fs/promises'
import { resolve } from 'node:path'
import sharp from 'sharp'
import { maxEdge, maxResultBytes } from '../media/profile.js'
import { inspectVideo, runVideoTool, streamIndex, videoInputOptions, type Source } from './video-source.js'

const posterEdge = 1280
const FRAME_TIMEOUT_MS = 30_000
const MAX_FRAME_BYTES = 6_291_456

const MS_PER_SECOND = 1000
const SEEK_PRECISION = 6

type FrameRequest = { timestampMs: number; signal: AbortSignal }

async function extractFrame(path: string, { timestampMs, signal, source }: FrameRequest & { source: Source }) {
  // WHY: Input -ss alone selects the first frame after an in-between timestamp.
  // WHY: Scale before reversing the short lead-in to avoid buffering full camera frames.
  const lead = Math.min(timestampMs, Math.ceil(2 * MS_PER_SECOND / source.fps), MS_PER_SECOND)
  const sar = 'if(gt(sar,0),sar,1)'
  const factor = `min(1,${posterEdge}/max(iw*${sar},ih))`
  const scale = `scale=w='max(2,trunc(iw*${sar}*${factor}/2)*2)':h='max(2,trunc(ih*${factor}/2)*2)',setsar=1`
  const filter = `trim=end=${(lead + 1) / MS_PER_SECOND},${scale},reverse`
  const { code, output } = await runVideoTool('ffmpeg', { args: [
    '-nostdin', '-v', 'error', '-filter_threads', '1', '-ss', ((timestampMs - lead) / MS_PER_SECOND).toFixed(SEEK_PRECISION),
    ...videoInputOptions(path), '-map', `0:${streamIndex(source.video)}`, '-an', '-sn', '-dn', '-vf', filter,
    '-frames:v', '1', '-map_metadata', '-1', '-threads:v', '1', '-pix_fmt', 'rgb24', '-c:v', 'png', '-f', 'image2pipe', 'pipe:1',
  ], signal, timeout: FRAME_TIMEOUT_MS, maxOutput: MAX_FRAME_BYTES })
  if (code !== 0 || !output.length) throw new Error('manual frame extraction failed')
  return output
}

// DESIGN: Derive both WebPs from the same displayed frame.
export async function renderManualFrame(input: string, { timestampMs, signal }: FrameRequest) {
  try {
    signal.throwIfAborted()
    if (!Number.isFinite(timestampMs) || timestampMs < 0) throw new Error('invalid timestamp')
    const path = resolve(input)
    const info = await lstat(path).catch(() => null)
    if (!info?.isFile() || info.size <= 0) throw new Error('invalid video input')
    const source = await inspectVideo(path, { size: info.size, signal })
    if (timestampMs >= source.duration * MS_PER_SECOND) throw new Error('timestamp beyond video duration')

    const output = await extractFrame(path, { timestampMs, signal, source })
    signal.throwIfAborted()
    const image = sharp(output, { limitInputPixels: posterEdge ** 2 })
    const [thumbnail, poster] = await Promise.all([
      image.clone().resize(maxEdge, maxEdge, { fit: 'inside', withoutEnlargement: true }).webp({ quality: 75 }).toBuffer(),
      image.webp({ quality: 80 }).toBuffer(),
    ])
    signal.throwIfAborted()
    if (thumbnail.length > maxResultBytes) throw new Error('manual thumbnail too large')
    return { thumbnail, poster }
  } catch (error) {
    if (signal.aborted) throw new DOMException('Manual frame extraction aborted', 'AbortError')
    throw error
  }
}
