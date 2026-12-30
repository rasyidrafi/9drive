import { mediaConfig } from '../../config/media.js'
import { input } from '../compression/movie-source.js'
import { decodeView } from '../compression/validate-video-container.js'
import { encodePrefix } from '../compression/validate-video-process.js'
import { localAsset } from './normalize.js'

const CLIP_TIMEOUT_MS = 60_000
const CLIP_BYTES = 4_194_304
const scale = "scale=w='min(iw,1280)':h='min(ih,1280)':force_original_aspect_ratio=decrease:force_divisible_by=2"

// WHY: A bounded, low-bitrate prefix keeps the review clip small and instantly seekable, independent of the full input or output size.
export async function createClip(path: string, parent: AbortSignal) {
  const signal = AbortSignal.any([parent, AbortSignal.timeout(CLIP_TIMEOUT_MS)])
  const asset = await decodeView(await localAsset(path, 'video/unknown'), signal)
  const encoder = mediaConfig.compressionNvenc
    ? ['-c:v', 'h264_nvenc', '-preset', 'p4'] : ['-c:v', 'libx264', '-preset', 'veryfast']
  return await encodePrefix(asset, { signal, outputLimit: CLIP_BYTES, args: [
    '-nostdin', '-filter_threads', '1', ...input, '-t', '5', '-map', '0:V:0', '-map', '0:a:0?',
    '-map_metadata', '-1', '-map_chapters', '-1', '-vf', `${scale},setsar=1,format=yuv420p`,
    ...encoder, '-threads:v', '2', '-b:v', '2500k', '-maxrate', '3200k', '-bufsize', '3200k',
    '-c:a', 'aac', '-ac', '2', '-b:a', '96k', '-movflags', 'frag_keyframe+empty_moov+default_base_moof', '-f', 'mp4', 'pipe:1',
  ] })
}
