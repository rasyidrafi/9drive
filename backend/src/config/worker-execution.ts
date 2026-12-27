export type WorkerMode = 'hybrid' | 'builtin-only' | 'external-only'

export function workerMode(): WorkerMode {
  const mode = process.env.WORKER_MODE ?? 'hybrid'
  if (mode === 'hybrid' || mode === 'builtin-only' || mode === 'external-only') return mode
  throw new Error('Invalid WORKER_MODE; expected hybrid, builtin-only, or external-only.')
}

// WHY: Validate on import so an invalid deployment fails at startup, not on its first claim.
workerMode()

const MAX_MEDIA_SLOTS = 64
const DEFAULT_IMAGE_SLOTS = 3
const DEFAULT_VIDEO_SLOTS = 1

function slotCount(value: string | undefined, { fallback, name }: { fallback: number; name: string }): number {
  if (value === undefined) return fallback
  if (!/^\d+$/.test(value) || Number(value) > MAX_MEDIA_SLOTS) {
    throw new Error(`${name} must be an integer from 0 to ${MAX_MEDIA_SLOTS}`)
  }
  return Number(value)
}

export function builtinSlotConfig(env: NodeJS.ProcessEnv) {
  const image = slotCount(env.MEDIA_BUILTIN_IMAGE_SLOTS, { fallback: DEFAULT_IMAGE_SLOTS, name: 'MEDIA_BUILTIN_IMAGE_SLOTS' })
  const video = slotCount(env.MEDIA_BUILTIN_VIDEO_SLOTS, { fallback: DEFAULT_VIDEO_SLOTS, name: 'MEDIA_BUILTIN_VIDEO_SLOTS' })
  if (image + video < 1 || image + video > MAX_MEDIA_SLOTS) {
    throw new Error(`Built-in media slots must total between 1 and ${MAX_MEDIA_SLOTS}`)
  }
  return { 'image.thumbnail': image, 'video.thumbnail': video }
}

export const builtinSlots = builtinSlotConfig(process.env)
export const builtinCapacity = builtinSlots['image.thumbnail'] + builtinSlots['video.thumbnail']
