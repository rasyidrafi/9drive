import { type RefObject, useCallback, useEffect, useLayoutEffect, useRef } from 'react'
import type { Direction } from './media-viewer-types'

export function useViewerDirection(index: number, count: number) {
  const previousIndex = useRef(index)
  const directionRef = useRef<Direction>(index > 0 && index === count - 1 ? -1 : 1)
  const direction =
    index > previousIndex.current ? 1 : index < previousIndex.current ? -1 : directionRef.current
  useLayoutEffect(() => {
    if (index === previousIndex.current) return
    directionRef.current = index > previousIndex.current ? 1 : -1
    previousIndex.current = index
  }, [index])
  return direction
}

export function useChoose({
  index,
  count,
  hasMore,
  loadMore,
  select,
  resize,
}: {
  index: number
  count: number
  hasMore: boolean | undefined
  loadMore: (() => void) | undefined
  select: (index: number) => void
  resize: (zoom: number) => void
}) {
  return useCallback(
    (next: number) => {
      if (next >= count && hasMore) {
        loadMore?.()
        return
      }
      if (next < 0 || next >= count || next === index) return
      resize(1)
      select(next)
    },
    [count, hasMore, index, loadMore, resize, select],
  )
}

export function useAutoLoad({
  last,
  autoLoad,
  loadMore,
}: {
  last: boolean
  autoLoad: boolean | undefined
  loadMore: (() => void) | undefined
}) {
  useEffect(() => {
    if (last && autoLoad) loadMore?.()
  }, [autoLoad, last, loadMore])
}

export function useRailCenter({
  rail,
  fileId,
  count,
  index,
  editingNow,
}: {
  rail: RefObject<HTMLDivElement | null>
  fileId: string
  count: number
  index: number
  editingNow: boolean
}) {
  useLayoutEffect(() => {
    const element = rail.current
    if (!element) return
    const center = () => {
      const active = element.querySelector<HTMLElement>('[aria-current=true]')
      if (active)
        element.scrollLeft = active.offsetLeft - (element.clientWidth - active.offsetWidth) / 2
    }
    center()
    const observer = new ResizeObserver(center)
    observer.observe(element)
    return () => observer.disconnect()
  }, [count, editingNow, fileId, index, rail])
}
