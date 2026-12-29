export const verifiedTypes = [
  'image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/bmp', 'image/tiff', 'image/avif', 'image/heic', 'image/heif',
  'video/mp4', 'video/quicktime', 'video/x-msvideo', 'video/x-matroska', 'video/webm',
  'audio/mp4', 'audio/mpeg', 'audio/flac', 'audio/wav', 'application/pdf', 'application/zip',
] as const
export type VerifiedType = typeof verifiedTypes[number]
