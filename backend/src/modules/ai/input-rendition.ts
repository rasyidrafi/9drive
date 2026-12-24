export const MAX_PREVIEW_BYTES = 2 * 1024 * 1024

// The leased task alone selects the rendition. Workers cannot request a size
// or choose a different rendition by changing the input URL or headers.
export function inputRendition(task: string) {
  // Only call after matching the job's task/model/revision to a valid grant.
  const detailed = task === 'image.ocr' || task === 'face.analysis'
  return {
    edge: detailed ? 1536 : 384,
    descriptor: { type: 'image', rendition: detailed ? 'preview-1536' : 'preview-384', mimeType: 'image/webp' },
  } as const
}
