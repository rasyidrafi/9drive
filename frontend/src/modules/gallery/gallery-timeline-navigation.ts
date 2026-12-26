import type { KeyboardEvent } from 'react'
import {
  timelineArrowTarget,
  type timelineLayout,
  type TimelineData,
} from '@/lib/gallery-virtualization'

export type TileFocus = { id: string; control: 'open' | 'select' }

export function readTileFocus(target: EventTarget | null): TileFocus | null {
  if (!(target instanceof HTMLElement)) return null
  const control = target.dataset.galleryControl
  const id = target.closest<HTMLElement>('[data-gallery-item]')?.dataset.galleryItem
  return id !== undefined && (control === 'open' || control === 'select') ? { id, control } : null
}

function isSameTileTab(
  backwards: boolean,
  {
    target,
    canSelect,
  }: {
    target: TileFocus
    canSelect: (id: string) => boolean
  },
) {
  return backwards ? target.control === 'select' : target.control === 'open' && canSelect(target.id)
}

function tabTarget(
  event: KeyboardEvent<HTMLElement>,
  {
    target,
    index,
    data,
    canSelect,
  }: {
    target: TileFocus
    index: number
    data: TimelineData
    canSelect: (id: string) => boolean
  },
): TileFocus | undefined {
  /* WHY: Adjacent items may not be mounted. Let native Tab handle the
   * controls in one tile and the true timeline boundaries. */
  const backwards = event.shiftKey
  if (isSameTileTab(backwards, { target, canSelect })) return undefined
  const nextIndex = index + (backwards ? -1 : 1)
  const next = nextIndex < 0 ? undefined : data.items.at(nextIndex)
  if (!next) return undefined
  const id = next.file.id
  return { id, control: backwards && canSelect(id) ? 'select' : 'open' }
}

type NavigationOptions = {
  target: TileFocus
  index: number
  layout: ReturnType<typeof timelineLayout>
  data: TimelineData
  canSelect: (id: string) => boolean
}

export function navigationTarget(
  event: KeyboardEvent<HTMLElement>,
  options: NavigationOptions,
): TileFocus | undefined {
  const wholeTimeline = event.ctrlKey || event.metaKey
  if (event.key === 'Tab' && !wholeTimeline) return tabTarget(event, options)
  if (wholeTimeline && event.key !== 'Home' && event.key !== 'End') return undefined
  return arrowTarget(event, options)
}

function arrowTarget(
  event: KeyboardEvent<HTMLElement>,
  options: NavigationOptions,
): TileFocus | undefined {
  const { target, index, layout, data, canSelect } = options
  const wholeTimeline = event.ctrlKey || event.metaKey
  const next = timelineArrowTarget(layout, { index, key: event.key, wholeTimeline })
  if (next === undefined) return undefined
  if (next === index) {
    event.preventDefault()
    return undefined
  }
  const id = data.items.at(next)?.file.id
  if (id === undefined) return undefined
  return { id, control: target.control === 'select' && canSelect(id) ? 'select' : 'open' }
}

export function isSelectionShortcut(
  event: KeyboardEvent<HTMLElement>,
  control: TileFocus['control'],
) {
  return (
    event.key === ' ' && !event.ctrlKey && !event.metaKey && (control === 'open' || event.shiftKey)
  )
}
