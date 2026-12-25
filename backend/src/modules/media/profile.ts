// Pure protocol constants: safe to import in both the API and the unprivileged worker.
export const profileVersion = 1
export const maxEdge = 384
export const maxResultBytes = 2 * 1024 * 1024
export const imageFormats = ['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif', 'image/heic', 'image/heif'] as const
export const videoFormats = ['video/mp4', 'video/quicktime', 'video/webm'] as const
export const supportedFormats = [...imageFormats, ...videoFormats] as const
export const builtinSlots = { 'image.thumbnail': 3, 'video.thumbnail': 1 } as const
export const builtinCapacity = builtinSlots['image.thumbnail'] + builtinSlots['video.thumbnail']
