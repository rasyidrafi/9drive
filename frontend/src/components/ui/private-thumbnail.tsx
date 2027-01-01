import {
  type CSSProperties,
  type ReactNode,
  type RefObject,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import { ThumbnailTileLease, type ThumbnailAcquire } from './private-thumbnail-lease'

type Props = { path: string; alt: string; fallback: ReactNode; objectPosition?: string; acquire?: ThumbnailAcquire }
type ImageRef = RefObject<HTMLImageElement | null>
type RootRef = RefObject<HTMLSpanElement | null>

// WHY: A recycled tile must reset before it can paint another file's URL.
export function PrivateThumbnail(props: Props) {
  return <Tile key={props.path} {...props} />
}

function useThumbnailTile(path: string, { root, image, acquire }: { root: RootRef; image: ImageRef; acquire?: ThumbnailAcquire }) {
  const [phase, setPhase] = useState<'pending' | 'ready' | 'failed'>('pending')
  const [url, setUrl] = useState<string | null>(null)
  const leaseRef = useRef<ThumbnailTileLease | null>(null)

  useLayoutEffect(() => {
    const element = root.current
    if (!element) return
    const lease = new ThumbnailTileLease(path, {
      pending() {
        setUrl(null)
        setPhase('pending')
      },
      show(nextUrl, warm) {
        setUrl(nextUrl)
        if (warm) setPhase('ready')
      },
      fail() {
        setUrl(null)
        setPhase('failed')
      },
      invalidate() {
        image.current?.removeAttribute('src')
        setUrl(null)
        setPhase('failed')
      },
    }, acquire)
    leaseRef.current = lease
    const stop = lease.watch(element)
    return () => {
      leaseRef.current = null
      stop()
    }
  }, [path, root, image, acquire])

  useThumbnailDecode({ image, leaseRef, phase, url, onReady: setPhase })
  return { phase, url, leaseRef }
}

function useThumbnailDecode({
  image,
  leaseRef,
  phase,
  url,
  onReady,
}: {
  image: ImageRef
  leaseRef: RefObject<ThumbnailTileLease | null>
  phase: 'pending' | 'ready' | 'failed'
  url: string | null
  onReady: (phase: 'ready') => void
}) {
  // WHY: Warm URLs already decoded in the cache; only cold hits wait for the element.
  useLayoutEffect(() => {
    if (phase !== 'pending' || url === null || url === '') return
    const element = image.current
    const lease = leaseRef.current
    if (!element || !lease) return
    let cancelled = false
    void element.decode().then(
      () => {
        if (!cancelled && !lease.isInvalidated) onReady('ready')
      },
      (decodeError: unknown) => {
        console.warn('THUMB-FAIL decode-reject', String(decodeError instanceof Error ? decodeError.name : undefined), String(decodeError instanceof Error ? decodeError.message : undefined))
        if (!cancelled && !lease.isInvalidated) lease.fail('decode')
      },
    )
    return () => {
      cancelled = true
    }
  }, [phase, url, image, leaseRef, onReady])
}

function Tile({ path, alt, fallback, objectPosition = '', acquire }: Props) {
  const root = useRef<HTMLSpanElement>(null)
  const image = useRef<HTMLImageElement>(null)
  const { phase, url, leaseRef } = useThumbnailTile(path, { root, image, acquire })

  return (
    <span ref={root} className="private-thumbnail" data-ready={phase === 'ready'}>
      {phase === 'failed' ? (
        fallback
      ) : (
        <>
          <img
            ref={image}
            src={url ?? undefined}
            alt={alt}
            draggable={false}
            decoding="async"
            style={objectPosition ? ({ objectPosition } satisfies CSSProperties) : undefined}
            onError={(event) => {
              if (image.current !== event.currentTarget) return
              if (url !== null && url !== '' && event.currentTarget.getAttribute('src') === url)
                leaseRef.current?.fail('img-onerror')
            }}
          />
          <span aria-hidden="true" className="skeleton-thumbnail" />
        </>
      )}
    </span>
  )
}
