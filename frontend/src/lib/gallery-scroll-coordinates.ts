export const MAX_SCROLL_HEIGHT = 8_000_000 // WHY: Stay below browser scroll coordinate limits.

// WHY: Scale scrollbar travel, not tiles or scrolling beyond the timeline.
export function mapGalleryScrollOffset(offset: number, { from, to, viewportHeight }: { from: number; to: number; viewportHeight: number }) {
  if (from === to || offset <= 0) return offset
  const fromTravel = Math.max(1, from - viewportHeight)
  const toTravel = Math.max(1, to - viewportHeight)
  return offset >= fromTravel ? toTravel + (offset - fromTravel) : offset * toTravel / fromTravel
}
