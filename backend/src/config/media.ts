/* DESIGN: Read worker settings lazily so an unused renderer never needs
 * the API's database or authentication secrets. */
export const mediaConfig = {
  get driveConditionalWrites() {
    return process.env.COMPRESSION_DRIVE_CONDITIONAL_WRITES === 'true'
  },
  get processingToken() {
    return process.env.PROCESSING_WORKER_TOKEN
  },
  get compressionToken() {
    return process.env.COMPRESSION_WORKER_TOKEN
  },
  get workerToken() {
    return process.env.MEDIA_WORKER_TOKEN
  },
  get outputDirectory() {
    return process.env.MEDIA_OUTPUT_DIR?.trim()
  },
  get thumbnailRevalidation() {
    return process.env.THUMBNAIL_REVALIDATION !== 'false'
  },
  get renditionRoot() {
    return process.env.RENDITION_ROOT?.trim()
  },
  get tiers() {
    return process.env.RENDITION_TIERS
  },
  get videoOutputFileBytes() {
    return process.env.VIDEO_OUTPUT_FILE_BYTES
  },
  get videoOutputTotalBytes() {
    return process.env.VIDEO_OUTPUT_TOTAL_BYTES
  },
  get storyboard() {
    return process.env.RENDITION_STORYBOARD === 'true'
  },
  get backfill() {
    return process.env.RENDITION_IMAGE_BACKFILL === 'true'
  },
  get metrics() {
    return process.env.RENDITION_METRICS === 'true'
  },
  get compressionNvenc() {
    return process.env.VIDEO_ENCODER?.endsWith('_nvenc') === true
  },
  get nvenc() {
    return process.env.RENDITION_GPU?.toLowerCase() === 'nvenc'
  },
  get directPlayback() {
    const value = process.env.S3_DIRECT_PLAYBACK_ENABLED?.trim().toLowerCase()
    return value === undefined || value === '' || value === 'true'
  },
  get playbackEndpoints() {
    return process.env.S3_DIRECT_PLAYBACK_ENDPOINT_ALLOWLIST
  },
  get playbackTtlSeconds() {
    return process.env.S3_DIRECT_PLAYBACK_TTL_SECONDS
  },
  get executablePath() {
    return process.env.PATH
  },
}

export function videoEnvironment(): NodeJS.ProcessEnv {
  const { CUDA_VISIBLE_DEVICES, NVIDIA_VISIBLE_DEVICES, NVIDIA_DRIVER_CAPABILITIES, LD_LIBRARY_PATH } = process.env
  return {
    PATH: mediaConfig.executablePath ?? '/usr/bin:/bin',
    LANG: 'C',
    LC_ALL: 'C',
    ...(CUDA_VISIBLE_DEVICES === undefined ? {} : { CUDA_VISIBLE_DEVICES }),
    ...(NVIDIA_VISIBLE_DEVICES === undefined ? {} : { NVIDIA_VISIBLE_DEVICES }),
    ...(NVIDIA_DRIVER_CAPABILITIES === undefined ? {} : { NVIDIA_DRIVER_CAPABILITIES }),
    ...(LD_LIBRARY_PATH === undefined ? {} : { LD_LIBRARY_PATH }),
  }
}

export function boundedSetting(
  name: string,
  bounds: { fallback: number; min: number; max: number },
) {
  const value: unknown = Object.getOwnPropertyDescriptor(process.env, name)?.value
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return bounds.fallback
  const parsed = Number(value)
  return Number.isSafeInteger(parsed)
    ? Math.max(bounds.min, Math.min(bounds.max, parsed))
    : bounds.fallback
}
