// DESIGN: Pure protocol constants shared by the API and the unprivileged worker.
export const profileVersion = 1
export const maxEdge = 384
export const maxResultBytes = 2_097_152
export const imageFormats = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/avif',
  'image/heic',
  'image/heif',
] as const
export const videoFormats = ['video/mp4', 'video/quicktime', 'video/webm'] as const
// WHY: FFmpeg renditions support more containers than thumbnail extraction.
export const renditionVideoFormats = [...videoFormats, 'video/x-matroska', 'video/x-msvideo',
  'video/avi', 'video/mpeg', 'video/mp2t', 'video/ogg', 'video/x-flv', 'video/x-ms-wmv', 'video/x-m4v'] as const
export const supportedFormats = [...imageFormats, ...videoFormats] as const
export const builtinSlots = { 'image.thumbnail': 3, 'video.thumbnail': 1 } as const
export const builtinCapacity = builtinSlots['image.thumbnail'] + builtinSlots['video.thumbnail']
