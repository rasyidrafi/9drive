import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import type { RefObject } from 'react'
import {
  restoreTimelineAnchor,
  timelineAnchor,
  timelineScrollTop,
  timelineVirtualTop,
  type timelineLayout,
} from '@/lib/gallery-virtualization'

export function useTimelineViewport(canvasRef: RefObject<HTMLElement | null>) {
  const [viewport, setViewport] = useState({ top: 0, height: 0, width: 0, windowWidth: 0 })
  const measure = useCallback(() => {
    const bounds = canvasRef.current?.getBoundingClientRect()
    if (!bounds) return
    const next = {
      top: -bounds.top,
      height: window.innerHeight,
      width: bounds.width,
      windowWidth: window.innerWidth,
    }
    setViewport((previous) =>
      previous.top === next.top &&
      previous.height === next.height &&
      previous.width === next.width &&
      previous.windowWidth === next.windowWidth
        ? previous
        : next,
    )
  }, [canvasRef])

  useLayoutEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    let frame: number | null = null
    function schedule() {
      if (frame !== null) return
      frame = window.requestAnimationFrame(() => {
        frame = null
        measure()
      })
    }
    measure()
    window.addEventListener('scroll', schedule, { passive: true })
    window.addEventListener('resize', schedule)
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(schedule)
    observer?.observe(canvas)
    // WHY: Tool wrapping and the selection summary can move the timeline's origin.
    const page = canvas.closest('.gallery')
    if (page) observer?.observe(page)
    return () => {
      window.removeEventListener('scroll', schedule)
      window.removeEventListener('resize', schedule)
      observer?.disconnect()
      if (frame !== null) window.cancelAnimationFrame(frame)
    }
  }, [canvasRef, measure])
  return { viewport, measure }
}

export function useTimelineScrollAnchor(
  canvasRef: RefObject<HTMLElement | null>,
  {
    layout,
    viewport,
    measure,
  }: ReturnType<typeof useTimelineViewport> & { layout: ReturnType<typeof timelineLayout> },
) {
  const previousView = useRef({ layout, viewport })

  /* WHY: Native scroll anchoring can't track recycled rows during resize,
   * density changes or refresh. Keep the first visible file instead. */
  useLayoutEffect(() => {
    const previous = previousView.current
    previousView.current = { layout, viewport }
    if (
      (previous.layout === layout && previous.viewport.height === viewport.height) ||
      !previous.viewport.width
    )
      return
    const anchor = timelineAnchor(
      previous.layout,
      timelineVirtualTop(previous.layout, {
        scrollTop: previous.viewport.top,
        viewportHeight: previous.viewport.height,
      }),
    )
    if (!anchor || !canvasRef.current) return
    const top = timelineScrollTop(layout, {
      virtualTop: restoreTimelineAnchor(layout, anchor),
      viewportHeight: viewport.height,
    })
    const delta = top + canvasRef.current.getBoundingClientRect().top
    if (Math.abs(delta) >= 1) {
      window.scrollBy({ top: delta, behavior: 'instant' })
      measure()
    }
  }, [canvasRef, layout, viewport, measure])
}
