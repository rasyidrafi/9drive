import { spawn } from 'node:child_process'

/**
 * Bounded local media decoding for thumbnails (video frames, HEIC/HEIF).
 *
 * Everything here is defensive by construction:
 * - FFmpeg only ever reads from `pipe:0` (in-memory bytes) and writes to
 *   `pipe:1` (PNG). No file paths, URLs, network, or subresource resolution
 *   are reachable: `-protocol_whitelist pipe` rejects every other protocol,
 *   and `-nostdin` prevents terminal interaction.
 * - `-codec_whitelist` limits decoders to a fixed list of raster video
 *   codecs, which also excludes SVG/librsvg and every other decoder that
 *   could resolve external references or execute delegated helpers.
 * - Input pixel count, thread count, output size and wall-clock time are
 *   all bounded, and the parent AbortSignal (client disconnect + timeout)
 *   kills the child.
 * - Nothing from the child (stderr, argv, input bytes) is ever surfaced in
 *   an error message; callers map every failure to a generic HTTP error.
 */

/** Hard cap on total pixels a single source frame may declare (mirrors sharp). */
export const MAX_INPUT_PIXELS = 40_000_000
/** Hard cap on the PNG intermediate handed to sharp. */
const MAX_FRAME_BYTES = 16 * 1024 * 1024
/** Default bound on intermediate frame dimensions (for core thumbnails). */
const MAX_FRAME_EDGE = 1024

// Decoder names (not just codec names): ffmpeg's whitelist matches the
// decoder, so e.g. AV1 needs libdav1d/libaom-av1 listed explicitly.
const CODEC_WHITELIST = 'h264,hevc,mpeg4,vp8,vp9,av1,libdav1d,libaom-av1,mjpeg,libvpx,libvpx-vp9'

function frameScaleFilter(edge: typeof MAX_FRAME_EDGE | 1536 = MAX_FRAME_EDGE): string {
  // Downscale-only: fits within the selected bound without enlarging, so small
  // sources keep their native size and huge sources decode-and-shrink in
  // the filter graph before any large buffer exists.
  return `scale=w='min(${edge},iw)':h='min(${edge},ih)':force_original_aspect_ratio=decrease`
}

function buildArgs(edge: typeof MAX_FRAME_EDGE | 1536): string[] {
  return [
    '-hide_banner', '-loglevel', 'error', '-nostdin',
    '-protocol_whitelist', 'pipe',
    '-format_whitelist', 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm',
    '-filter_threads', '1',
    '-codec_whitelist', CODEC_WHITELIST,
    '-threads', '1',
    '-max_pixels', String(MAX_INPUT_PIXELS),
    '-i', 'pipe:0',
    '-frames:v', '1',
    '-an', '-sn', '-dn',
    '-vf', frameScaleFilter(edge),
    '-f', 'image2pipe', '-vcodec', 'png', '-threads', '1', 'pipe:1',
  ]
}

/**
 * Decode the first video frame (or first HEIF image) of `input` to a PNG
 * buffer via ffmpeg. Rejects with a generic Error on any failure — the
 * caller maps it to an HTTP error without leaking child output. Aborts
 * promptly when `signal` fires (client disconnect or caller timeout).
 */
export function decodeFirstFramePng(
  input: Buffer, signal: AbortSignal, edge: typeof MAX_FRAME_EDGE | 1536 = MAX_FRAME_EDGE,
): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    if (signal.aborted) { reject(new Error('media decode aborted')); return }
    let child
    try {
      child = spawn('ffmpeg', buildArgs(edge), { stdio: ['pipe', 'pipe', 'pipe'], env: { PATH: process.env.PATH } })
    } catch {
      reject(new Error('media decode failed'))
      return
    }

    const chunks: Buffer[] = []
    let produced = 0
    let settled = false
    let overflow = false
    let aborted = false
    let failed = false

    const finish = (fn: () => void) => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      fn()
    }
    const kill = () => {
      try { child.stdin.destroy() } catch { /* already gone */ }
      try { child.kill('SIGKILL') } catch { /* already gone */ }
    }
    // Keep the caller's render slot until the killed child actually exits.
    const onAbort = () => { aborted = true; kill() }

    signal.addEventListener('abort', onAbort, { once: true })

    child.on('error', () => { failed = true })
    child.stdin.on('error', () => { /* EPIPE after kill: close/error settles */ })
    child.stderr.resume()
    child.stderr.on('error', () => { /* drain */ })

    child.stdout.on('data', (chunk: Buffer) => {
      if (aborted || overflow) return
      produced += chunk.length
      if (produced > MAX_FRAME_BYTES) {
        overflow = true
        kill()
        return
      }
      chunks.push(chunk)
    })
    child.stdout.on('error', () => { /* close settles */ })

    child.on('close', code => {
      if (aborted) return finish(() => reject(new Error('media decode aborted')))
      if (overflow) return finish(() => reject(new Error('media decode too large')))
      if (failed || code !== 0 || produced === 0) return finish(() => reject(new Error('media decode failed')))
      finish(() => resolve(Buffer.concat(chunks, produced)))
    })

    try {
      child.stdin.end(input)
    } catch {
      failed = true
      kill()
    }
  })
}
