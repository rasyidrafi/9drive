export const directProfiles = ['png', 'bmff', 'jpeg', 'webp', 'gif'] as const

export function presentationMime(format: string, kind: string) {
  if (kind === 'probe' && format === 'bmff') return 'video/mp4'
  if (kind === 'image' && ['png', 'jpeg', 'webp', 'gif'].includes(format)) return `image/${format}`
  return undefined
}
