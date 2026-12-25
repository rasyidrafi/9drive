import { lstat } from 'node:fs/promises'
import { resolve } from 'node:path'
import sharp from 'sharp'
import { maxEdge, maxResultBytes } from '../media/profile.js'
import { inspectVideo, runVideoTool, videoInputOptions } from './video.js'

const posterEdge = 1280

/** Seek once and derive both WebPs from the same displayed frame. */
export async function renderManualFrame(input: string, timestampMs: number, signal: AbortSignal) {
  try {
    signal.throwIfAborted()
    if (!Number.isFinite(timestampMs) || timestampMs < 0) throw new Error('invalid timestamp')
    const path = resolve(input)
    const info = await lstat(path).catch(() => null)
    if (!info?.isFile() || info.size <= 0) throw new Error('invalid video input')
    const source = await inspectVideo(path, info.size, signal)
    if (timestampMs >= source.duration * 1000) throw new Error('timestamp beyond video duration')

    // Input -ss alone selects the first frame *after* an in-between timestamp.
    // Decode a short lead-in and take the last frame up to the requested PTS.
    // Scale before reverse to avoid buffering full-resolution camera frames.
    const lead = Math.min(timestampMs, Math.ceil(2000 / source.fps), 1000)
    const sar = 'if(gt(sar,0),sar,1)'
    const factor = `min(1,${posterEdge}/max(iw*${sar},ih))`
    const scale = `scale=w='max(2,trunc(iw*${sar}*${factor}/2)*2)':h='max(2,trunc(ih*${factor}/2)*2)',setsar=1`
    const filter = `trim=end=${(lead + 1) / 1000},${scale},reverse`
    const { code, output } = await runVideoTool('ffmpeg', [
      '-nostdin', '-v', 'error', '-filter_threads', '1', '-ss', ((timestampMs - lead) / 1000).toFixed(6),
      ...videoInputOptions(path), '-map', `0:${source.video.index}`, '-an', '-sn', '-dn', '-vf', filter,
      '-frames:v', '1', '-map_metadata', '-1', '-threads:v', '1', '-pix_fmt', 'rgb24', '-c:v', 'png', '-f', 'image2pipe', 'pipe:1',
    ], signal, 30_000, 6 * 1024 * 1024)
    if (code !== 0 || !output.length) throw new Error('manual frame extraction failed')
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
