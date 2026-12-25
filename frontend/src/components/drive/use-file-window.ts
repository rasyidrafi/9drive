import { useLayoutEffect, useRef, useState } from 'react'
import { anchoredTop, fileWindow, mountedFiles, type FileLayout } from '@/lib/file-window'

const threshold = 80

type WindowState = { columns: number; gap: number; itemHeight: number } & ReturnType<typeof fileWindow>

export function useFileWindow(count: number, list: boolean, scale: string) {
  const root = useRef<HTMLDivElement>(null)
  const [view, setView] = useState<WindowState>()
  const [focused, setFocused] = useState(-1)
  const [dragging, setDragging] = useState(-1)
  const enabled = count > threshold
  const previous = useRef<FileLayout | null>(null)
  const restore = useRef<number | null>(null)
  useLayoutEffect(() => {
    // Scroll only after the new total height is in the DOM so the browser
    // doesn't clamp a downward adjustment to the old scroll range.
    const top = restore.current
    restore.current = null
    if (top !== null && root.current) {
      window.scrollBy({ top: root.current.getBoundingClientRect().top + top, behavior: 'instant' })
    }
  }, [view])
  useLayoutEffect(() => {
    const grid = root.current
    if (!grid || !enabled) {
      previous.current = null
      setView(undefined)
      return
    }
    let frame = 0
    let sample: Element | null = null
    function measure() {
      frame = 0
      if (!grid) return
      const item = grid.firstElementChild as HTMLElement | null
      if (!item) return
      if (sample !== item) {
        if (sample) observer?.unobserve(sample)
        observer?.observe(item)
        sample = item
      }
      const style = getComputedStyle(grid)
      const columns = list ? 1 : Number(style.getPropertyValue('--columns'))
      const gap = list ? 0 : parseFloat(style.rowGap)
      // Subpixel rounding varies with the sampled row's absolute position.
      // A 1/64px difference across 5,000 rows can move the end by 78px.
      const height = item.offsetHeight
      if (!columns || !height || !Number.isFinite(gap)) return
      let top = -grid.getBoundingClientRect().top
      const layout: FileLayout = { columns, height, gap }
      const prior = previous.current
      if (prior && top > 0 && (prior.columns !== columns || prior.height !== height || prior.gap !== gap)) {
        top = anchoredTop(top, prior, layout)
        restore.current = top
      }
      previous.current = layout
      const next = fileWindow(count, layout, top, window.innerHeight)
      setView(old => old && old.start === next.start && old.end === next.end && old.height === next.height &&
        old.columns === columns && old.gap === gap && old.itemHeight === height ? old : { ...next, columns, gap, itemHeight: height })
    }
    function schedule() {
      if (!frame) frame = requestAnimationFrame(measure)
    }
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(schedule)
    observer?.observe(grid)
    if (grid.parentElement) observer?.observe(grid.parentElement)
    measure()
    window.addEventListener('scroll', schedule, { passive: true })
    window.addEventListener('resize', schedule)
    return () => {
      cancelAnimationFrame(frame)
      observer?.disconnect()
      window.removeEventListener('scroll', schedule)
      window.removeEventListener('resize', schedule)
    }
  }, [enabled, count, list, scale])

  const current = enabled ? view : undefined
  // Render just one sample before the first synchronous layout measurement.
  const start = Math.min(current?.start ?? 0, Math.max(0, count - 1))
  const end = Math.min(count, current?.end ?? (enabled ? 1 : count))
  return {
    root, setFocused, setDragging, height: current?.height,
    indices: mountedFiles(count, start, end, focused, dragging),
    position(index: number) {
      if (!current) return undefined
      return {
        position: 'absolute' as const,
        top: Math.floor(index / current.columns) * (current.itemHeight + current.gap),
        ...(list ? { left: 0, right: 0 } : { gridColumn: `${index % current.columns + 1} / span 1`, width: '100%' }),
      }
    },
  }
}
