import { useCallback, useLayoutEffect, useRef } from 'react'
import type { KeyboardEvent } from 'react'
import type { TimelineData, timelineLayout } from '@/lib/gallery-virtualization'
import {
  isSelectionShortcut,
  navigationTarget,
  readTileFocus,
  type TileFocus,
} from './gallery-timeline-navigation'

type TimelineSelection = {
  data: TimelineData
  selectedIds: ReadonlySet<string>
  atLimit: boolean
  onToggle: (id: string) => void
  onRange: (anchor: string, target: string) => void
}

export function useGalleryTimelineSelection(
  { data, selectedIds, atLimit, onToggle, onRange }: TimelineSelection,
  {
    layout,
    focusTile,
  }: {
    layout: ReturnType<typeof timelineLayout>
    focusTile: (target: TileFocus) => void
  },
) {
  const anchorRef = useRef<string | null>(null)
  useLayoutEffect(() => {
    if (!selectedIds.size) anchorRef.current = null
  }, [selectedIds.size])

  const toggle = useCallback(
    (id: string, shiftKey: boolean) => {
      if (
        shiftKey &&
        anchorRef.current !== null &&
        anchorRef.current !== id &&
        data.indexById.has(anchorRef.current)
      ) {
        onRange(anchorRef.current, id)
      } else {
        onToggle(id)
        anchorRef.current = id
      }
    },
    [data.indexById, onRange, onToggle],
  )

  function onTimelineKeyDown(event: KeyboardEvent<HTMLElement>) {
    const target = readTileFocus(event.target)
    if (!target || event.defaultPrevented || event.altKey) return
    const index = data.indexById.get(target.id)
    if (index === undefined) return
    if (isSelectionShortcut(event, target.control)) {
      event.preventDefault()
      toggle(target.id, event.shiftKey)
      return
    }
    const canSelect = (id: string) => !atLimit || selectedIds.has(id)
    const next = navigationTarget(event, { target, index, layout, data, canSelect })
    if (!next) return
    event.preventDefault()
    focusTile(next)
  }

  return { toggle, onTimelineKeyDown }
}
