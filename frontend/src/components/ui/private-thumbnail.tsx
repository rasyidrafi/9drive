import { useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { acquireThumbnail, hasReadyThumbnail, type ThumbnailLease } from '@/lib/thumbnail-cache'

const NEAR_MARGIN = 200

type Props = { path: string; alt: string; fallback: ReactNode; objectPosition?: string }
type Priority = 'visible' | 'prefetch'
type Observation = 'visible' | 'prefetch' | 'none'

/**
 * Resolve the initial observation synchronously so a warm resident URL can be
 * painted on the first frame instead of flashing a skeleton placeholder.
 */
export function thumbnailObservation(
  rect: Pick<DOMRect, 'top' | 'bottom' | 'left' | 'right' | 'width' | 'height'>,
  viewport: { width: number; height: number },
  margin = NEAR_MARGIN,
): Observation {
  if (!(rect.width > 0) || !(rect.height > 0)) return 'none'
  if (rect.bottom > 0 && rect.top < viewport.height && rect.right > 0 && rect.left < viewport.width) return 'visible'
  if (rect.bottom > -margin && rect.top < viewport.height + margin &&
      rect.right > -margin && rect.left < viewport.width + margin) return 'prefetch'
  return 'none'
}

// Files can mount thousands of tiles at once. Share the browser observers;
// only inspect layout synchronously for a possible resident first paint.
const targets = new WeakMap<Element, { visible(): void; near(inside: boolean): void }>()
let visibleObserver: IntersectionObserver | undefined
let nearObserver: IntersectionObserver | undefined
function observe(element: Element, visible: () => void, near: (inside: boolean) => void) {
  visibleObserver ??= new IntersectionObserver(entries => {
    for (const entry of entries) if (entry.isIntersecting) targets.get(entry.target)?.visible()
  })
  nearObserver ??= new IntersectionObserver(entries => {
    for (const entry of entries) targets.get(entry.target)?.near(entry.isIntersecting)
  }, { rootMargin: `${NEAR_MARGIN}px` })
  targets.set(element, { visible, near })
  visibleObserver.observe(element)
  nearObserver.observe(element)
  return () => {
    targets.delete(element)
    visibleObserver?.unobserve(element)
    nearObserver?.unobserve(element)
  }
}

// Reset synchronously when a virtualized tile is reused for another file.
export function PrivateThumbnail(props: Props) {
  return <Tile key={props.path} {...props} />
}

function Tile({ path, alt, fallback, objectPosition }: Props) {
  const root = useRef<HTMLSpanElement>(null)
  const image = useRef<HTMLImageElement>(null)
  const [phase, setPhase] = useState<'pending' | 'ready' | 'failed'>('pending')
  const [url, setUrl] = useState<string | null>(null)
  const failRef = useRef<() => void>(() => {})
  const invalidatedRef = useRef(false)

  useLayoutEffect(() => {
    const element = root.current
    if (!element) return
    let active = true
    let failed = false
    invalidatedRef.current = false
    let lease: ThumbnailLease | undefined
    let priority: Priority | null = null

    function release(updateState = true) {
      const current = lease
      lease = undefined
      priority = null
      current?.release()
      if (updateState && active) {
        setUrl(null)
        setPhase('pending')
      }
    }

    function fail() {
      if (!active || failed) return
      failed = true
      release(false)
      setUrl(null)
      setPhase('failed')
    }
    failRef.current = fail

    function acquire(nextPriority: Priority) {
      if (!active || failed || lease) return
      const next = acquireThumbnail(path, nextPriority)
      lease = next
      priority = nextPriority
      let warm = false
      if (next.url) {
        // Warm resident URL: make it visible synchronously before paint.
        warm = true
        setUrl(next.url)
        setPhase('ready')
      }
      void next.invalidated.then(() => {
        if (!active || lease !== next) return
        failed = true
        invalidatedRef.current = true
        active = false
        release(false)
        image.current?.removeAttribute('src')
        setUrl(null)
        setPhase('failed')
      })
      next.ready.then(
        resolved => {
          if (!active || failed || lease !== next) return
          if (next.url !== resolved) return
          if (!warm) setUrl(resolved)
        },
        () => {
          if (!active || failed || lease !== next) return
          fail()
        },
      )
    }

    function activate() {
      if (!active || failed) return
      if (!lease) {
        acquire('visible')
        return
      }
      if (priority !== 'visible') {
        priority = 'visible'
        lease.promote()
      }
    }

    let stop: (() => void) | undefined
    if (typeof IntersectionObserver === 'undefined') {
      activate()
    } else {
      // Bounding boxes alone ignore overflow clipping in nested scrollers.
      // Let intersection observers, not speculative layout reads, start I/O.
      if (hasReadyThumbnail(path)) {
        const initial = thumbnailObservation(element.getBoundingClientRect(), {
          width: window.innerWidth, height: window.innerHeight,
        })
        if (initial !== 'none') acquire(initial)
      }
      stop = observe(element, activate, inside => {
        if (!active || failed) return
        if (inside) acquire('prefetch')
        else if (lease) release()
      })
    }
    return () => {
      active = false
      failRef.current = () => {}
      stop?.()
      release(false)
    }
  }, [path])

  // Decode the displayed element before revealing it. Resident warm hits skip
  // this path because the cache already decoded the blob before becoming ready.
  useLayoutEffect(() => {
    if (phase !== 'pending' || !url) return
    const element = image.current
    if (!element) return
    let cancelled = false
    void element.decode().then(
      () => { if (!cancelled && !invalidatedRef.current) setPhase('ready') },
      () => { if (!cancelled && !invalidatedRef.current) failRef.current() },
    )
    return () => { cancelled = true }
  }, [phase, url])

  return (
    <span ref={root} className="private-thumbnail" data-ready={phase === 'ready'}>
      {phase === 'failed' ? fallback : <>
        <img
          ref={image}
          src={url ?? undefined}
          alt={alt}
          draggable={false}
          decoding="async"
          style={objectPosition ? ({ objectPosition } satisfies CSSProperties) : undefined}
          onError={event => {
            if (image.current !== event.currentTarget) return
            if (url && event.currentTarget.getAttribute('src') === url) failRef.current()
          }}
        />
        <span aria-hidden="true" className="skeleton-thumbnail" />
      </>}
    </span>
  )
}
