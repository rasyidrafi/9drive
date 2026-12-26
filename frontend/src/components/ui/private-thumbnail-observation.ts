import { hasReadyThumbnail } from '@/lib/thumbnail-cache'

const NEAR_MARGIN = 200

export type TilePriority = 'visible' | 'prefetch'
type TileRect = Pick<DOMRect, 'top' | 'bottom' | 'left' | 'right' | 'width' | 'height'>
type Viewport = { width: number; height: number }
type VisibilityCallbacks = { visible(): void; near(inside: boolean): void }

function overlapsViewport(
  rect: TileRect,
  { width, height, margin }: Viewport & { margin: number },
) {
  return (
    rect.bottom > -margin &&
    rect.top < height + margin &&
    rect.right > -margin &&
    rect.left < width + margin
  )
}

export function thumbnailObservation(
  rect: TileRect,
  { margin = NEAR_MARGIN, ...viewport }: Viewport & { margin?: number },
): TilePriority | 'none' {
  if (!(rect.width > 0) || !(rect.height > 0)) return 'none'
  if (overlapsViewport(rect, { ...viewport, margin: 0 })) return 'visible'
  if (overlapsViewport(rect, { ...viewport, margin })) return 'prefetch'
  return 'none'
}

// WHY: A gallery can mount thousands of tiles; share two observers across all of them.
const targets = new WeakMap<Element, VisibilityCallbacks>()
let visibleObserver: IntersectionObserver | undefined
let nearObserver: IntersectionObserver | undefined

function observe(element: Element, callbacks: VisibilityCallbacks) {
  visibleObserver ??= new IntersectionObserver((entries) => {
    for (const entry of entries) if (entry.isIntersecting) targets.get(entry.target)?.visible()
  })
  nearObserver ??= new IntersectionObserver(
    (entries) => {
      for (const entry of entries) targets.get(entry.target)?.near(entry.isIntersecting)
    },
    { rootMargin: `${NEAR_MARGIN}px` },
  )
  targets.set(element, callbacks)
  visibleObserver.observe(element)
  nearObserver.observe(element)
  return () => {
    targets.delete(element)
    visibleObserver?.unobserve(element)
    nearObserver?.unobserve(element)
  }
}

export function watchThumbnailTile(
  element: Element,
  {
    path,
    acquire,
    ...callbacks
  }: VisibilityCallbacks & { path: string; acquire: (priority: TilePriority) => void },
) {
  if (typeof IntersectionObserver === 'undefined') {
    callbacks.visible()
    return undefined
  }
  // WHY: Bounds ignore overflow clipping. Use them only to paint warm URLs before the first frame.
  if (hasReadyThumbnail(path)) {
    const initial = thumbnailObservation(element.getBoundingClientRect(), {
      width: window.innerWidth,
      height: window.innerHeight,
    })
    if (initial !== 'none') acquire(initial)
  }
  return observe(element, callbacks)
}
