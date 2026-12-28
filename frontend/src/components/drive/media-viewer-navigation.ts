import { type RefObject, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { Direction } from './media-viewer-types'

export function useViewerDirection(index: number, count: number) {
  const [previous, setPrevious] = useState<{ index: number; direction: Direction }>(() => ({
    index,
    direction: index > 0 && index === count - 1 ? -1 : 1,
  }))
  if (index === previous.index) return previous.direction
  const direction = index > previous.index ? 1 : -1
  setPrevious({ index, direction })
  return direction
}

const prefetchLookahead = 3

type NavigationOptions = {
  index: number
  count: number
  hasMore?: boolean
  autoLoad?: boolean
  asyncNavigation?: boolean
  loadMore?: () => void
  select: (index: number) => void
  resize: (zoom: number) => void
}

export function useChoose({ index, count, hasMore, autoLoad, loadMore, select, resize, asyncNavigation }: NavigationOptions) {
  const requested = useRef(index)
  const pendingPage = useRef<number | null>(null)
  const choose = useCallback((next: number) => {
    pendingPage.current = null
    if (next < 0 || next >= count || next === requested.current) return
    requested.current = next
    resize(1)
    select(next)
  }, [count, resize, select])

  const move = useCallback((direction: Direction) => {
    const next = requested.current + direction
    if (next === count && hasMore) {
      pendingPage.current = next
      loadMore?.()
      return
    }
    choose(next)
  }, [choose, count, hasMore, loadMore])

  useLayoutEffect(() => {
    requested.current = index
  }, [index])

  useLayoutEffect(() => {
    if (asyncNavigation) requested.current = index
  })

  useLayoutEffect(() => {
    const pending = pendingPage.current
    if (pending === null) return
    if (index !== pending - 1) pendingPage.current = null
    else if (pending < count) choose(pending)
    else if (!hasMore) pendingPage.current = null
  }, [index, count, hasMore, choose])

  useEffect(() => {
    if (autoLoad && count - index <= prefetchLookahead) loadMore?.()
  }, [index, count, autoLoad, loadMore])
  return { choose, move }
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
