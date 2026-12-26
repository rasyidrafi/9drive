import { type RefObject, useLayoutEffect, useRef, useState } from 'react'
import { anchoredTop, fileWindow, mountedFiles, type FileLayout } from '@/lib/file-window'

const threshold = 80

type WindowState = { columns: number; gap: number; itemHeight: number } & ReturnType<typeof fileWindow>
type FileWindowOptions = { count: number; list: boolean; scale: string }

function measureLayout({ grid, item, list }: { grid: HTMLElement; item: HTMLElement; list: boolean }): FileLayout | null {
  const style = getComputedStyle(grid)
  const columns = list ? 1 : Number(style.getPropertyValue('--columns'))
  const gap = list ? 0 : parseFloat(style.rowGap)
  const height = item.offsetHeight
  return !columns || !height || !Number.isFinite(gap) ? null : { columns, gap, height }
}

function sameLayout(first: FileLayout, second: FileLayout) {
  return first.columns === second.columns && first.height === second.height && first.gap === second.gap
}

function sameWindow(first: WindowState, second: WindowState) {
  return first.start === second.start && first.end === second.end && first.height === second.height &&
    first.columns === second.columns && first.gap === second.gap && first.itemHeight === second.itemHeight
}

type WindowObservation = Pick<FileWindowOptions, 'count' | 'list'> & {
  grid: HTMLDivElement
  previous: RefObject<FileLayout | null>
  restore: RefObject<number | null>
  setView: (update: (old: WindowState | undefined) => WindowState) => void
}

function observeFileWindow({ grid, count, list, previous, restore, setView }: WindowObservation) {
  let frame = 0
  let sample: HTMLElement | null = null
  function measure() {
    frame = 0
    const item = grid.firstElementChild as HTMLElement | null
    if (!item) return
    if (sample !== item) {
      if (sample) observer?.unobserve(sample)
      observer?.observe(item)
      sample = item
    }
    const layout = measureLayout({ grid, item, list })
    if (!layout) return
    let top = -grid.getBoundingClientRect().top
    const prior = previous.current
    if (prior && top > 0 && !sameLayout(prior, layout)) {
      top = anchoredTop({ top, before: prior, after: layout })
      restore.current = top
    }
    previous.current = layout
    const { columns, gap, height: itemHeight } = layout
    const next = { ...fileWindow(count, { layout, top, viewport: window.innerHeight }), columns, gap, itemHeight }
    setView(old => old && sameWindow(old, next) ? old : next)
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
}

export function useFileWindow({ count, list, scale }: FileWindowOptions) {
  const root = useRef<HTMLDivElement>(null)
  const [view, setView] = useState<WindowState>()
  const [focused, setFocused] = useState(-1)
  const [dragging, setDragging] = useState(-1)
  const enabled = count > threshold
  const [wasEnabled, setWasEnabled] = useState(enabled)
  if (wasEnabled !== enabled) {
    setWasEnabled(enabled)
    if (!enabled) setView(undefined)
  }
  const previous = useRef<FileLayout | null>(null)
  const restore = useRef<number | null>(null)
  useLayoutEffect(() => {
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
      return
    }
    return observeFileWindow({ grid, count, list, previous, restore, setView })
  }, [enabled, count, list, scale])

  const current = enabled ? view : undefined
  const start = Math.min(current?.start ?? 0, Math.max(0, count - 1))
  const end = Math.min(count, current?.end ?? (enabled ? 1 : count))
  return {
    root, setFocused, setDragging, height: current?.height,
    indices: mountedFiles(count, { start, end, focused, dragging }),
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
