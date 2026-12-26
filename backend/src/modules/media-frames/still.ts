import { spawn } from 'node:child_process'
import { mediaConfig } from '../../config/media.js'

// WHY: Match Sharp's input pixel cap and bound the PNG intermediate it receives.
export const MAX_INPUT_PIXELS = 40_000_000
const MAX_FRAME_BYTES = 16_777_216
const MAX_FRAME_EDGE = 1024
const DETAILED_FRAME_EDGE = 1536
type FrameEdge = typeof MAX_FRAME_EDGE | typeof DETAILED_FRAME_EDGE

// WHY: List actual raster decoders (including alternate AV1 decoders), never SVG or delegated helpers.
const CODEC_WHITELIST = 'h264,hevc,mpeg4,vp8,vp9,av1,libdav1d,libaom-av1,mjpeg,libvpx,libvpx-vp9'

// WHY: Downscale inside FFmpeg before emitting the PNG, without enlarging small sources.
function frameScaleFilter(edge: FrameEdge): string {
  return `scale=w='min(${edge},iw)':h='min(${edge},ih)':force_original_aspect_ratio=decrease`
}

// WHY: Pipe-only input/output and fixed formats/codecs prevent file, network and external references;
// WHY: Disable terminal interaction and bound pixels and threads before decoding.
function buildArgs(edge: FrameEdge): string[] {
  return [
    '-hide_banner',
    '-loglevel',
    'error',
    '-nostdin',
    '-protocol_whitelist',
    'pipe',
    '-format_whitelist',
    'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm',
    '-filter_threads',
    '1',
    '-codec_whitelist',
    CODEC_WHITELIST,
    '-threads',
    '1',
    '-max_pixels',
    String(MAX_INPUT_PIXELS),
    '-i',
    'pipe:0',
    '-frames:v',
    '1',
    '-an',
    '-sn',
    '-dn',
    '-vf',
    frameScaleFilter(edge),
    '-f',
    'image2pipe',
    '-vcodec',
    'png',
    '-threads',
    '1',
    'pipe:1',
  ]
}

function spawnStill(edge: FrameEdge) {
  // WHY: Do not surface decoder diagnostics or give the child the parent's environment.
  return spawn('ffmpeg', buildArgs(edge), {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { PATH: mediaConfig.executablePath },
  })
}

type StillProcess = ReturnType<typeof spawnStill>

function stopStill(child: StillProcess) {
  try {
    child.stdin.destroy()
  } catch {
    // WHY: A closed input pipe must not prevent the kill attempt.
  }
  try {
    child.kill('SIGKILL')
  } catch {
    // WHY: The close handler still owns settlement if the child already exited.
  }
}

function observeStill(child: StillProcess, signal: AbortSignal) {
  const chunks: Buffer[] = []
  let produced = 0
  let overflow = false
  let aborted = false
  let failed = false
  const onAbort = () => {
    aborted = true
    stopStill(child)
  }
  const markFailed = () => {
    failed = true
  }
  const collect = (chunk: Buffer) => {
    if (aborted || overflow) return
    produced += chunk.length
    if (produced > MAX_FRAME_BYTES) {
      overflow = true
      stopStill(child)
      return
    }
    chunks.push(chunk)
  }

  signal.addEventListener('abort', onAbort, { once: true })
  child.on('error', markFailed)
  child.stderr.resume()
  for (const pipe of [child.stdin, child.stderr, child.stdout]) pipe.on('error', () => undefined)
  child.stdout.on('data', collect)
  // WHY: Keep the render slot until close, even for disconnect, timeout or overflow.
  const result = new Promise<Buffer>((resolve, reject) =>
    child.once('close', (code) => {
      signal.removeEventListener('abort', onAbort)
      if (aborted) return reject(new Error('media decode aborted'))
      if (overflow) return reject(new Error('media decode too large'))
      if (failed || code !== 0 || produced === 0) return reject(new Error('media decode failed'))
      resolve(Buffer.concat(chunks, produced))
    }),
  )
  return { markFailed, result }
}

export function decodeFirstFramePng({
  input,
  signal,
  edge = MAX_FRAME_EDGE,
}: {
  input: Buffer
  signal: AbortSignal
  edge?: FrameEdge
}): Promise<Buffer> {
  if (signal.aborted) return Promise.reject(new Error('media decode aborted'))
  let child: StillProcess
  try {
    child = spawnStill(edge)
  } catch {
    return Promise.reject(new Error('media decode failed'))
  }
  const { markFailed, result } = observeStill(child, signal)
  try {
    child.stdin.end(input)
  } catch {
    markFailed()
    stopStill(child)
  }
  return result
}
