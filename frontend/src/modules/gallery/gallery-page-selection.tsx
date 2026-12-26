import { useCallback, useEffect, useMemo, useState } from 'react'
import { useSelectAll } from '@/lib/collection-selection'
import { Button } from '@/components/ui/button'
import { GALLERY_SELECTION_LIMIT, toggleGallerySelection } from '@/lib/gallery-selection'
import { selectedTimelineFiles, timelineRange, type TimelineData } from '@/lib/gallery-virtualization'

export function useGalleryPageSelection(data: TimelineData) {
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(() => new Set())
  /* WHY: Reloads (e.g. after trashing) drop vanished items and their selection. */
  useEffect(() => {
    setSelectedIds((current) => {
      const pruned = new Set([...current].filter((id) => data.indexById.has(id)))
      return pruned.size === current.size ? current : pruned
    })
  }, [data])

  const selected = useMemo(() => selectedTimelineFiles(data, selectedIds), [data, selectedIds])
  const atLimit = selectedIds.size >= GALLERY_SELECTION_LIMIT
  useSelectAll(data.items.length > 0, () => {
    setSelectedIds(current => {
      const next = new Set(current)
      for (const { file } of data.items) {
        if (next.size >= GALLERY_SELECTION_LIMIT) break
        next.add(file.id)
      }
      return next
    })
  })

  const clearSelection = useCallback(() => setSelectedIds(new Set()), [])
  const toggleSelection = useCallback((id: string) => {
    setSelectedIds((current) => toggleGallerySelection(current, { id }))
  }, [])
  const rangeSelection = useCallback((anchor: string, target: string) => {
    setSelectedIds((current) => timelineRange(data, { selected: current, anchor, target, limit: GALLERY_SELECTION_LIMIT }))
  }, [data])
  useEffect(() => {
    if (!selectedIds.size) return
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return
      if (document.querySelector('dialog[open]')) return
      if (event.target instanceof HTMLElement && (event.target.isContentEditable || event.target.matches('input:not([type=checkbox]), textarea, select'))) return
      event.preventDefault()
      clearSelection()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [selectedIds.size, clearSelection])

  return { selectedIds, selected, atLimit, clearSelection, toggleSelection, rangeSelection }
}

export function GallerySelectionBar({ selectedIds, atLimit, clearSelection }: Pick<ReturnType<typeof useGalleryPageSelection>, 'selectedIds' | 'atLimit' | 'clearSelection'>) {
  if (!selectedIds.size) return null
  return <div className="gallery-selection-bar" aria-live="polite">
    <span>{selectedIds.size} selected{atLimit ? ` (limit ${GALLERY_SELECTION_LIMIT})` : ''}</span>
    <Button type="button" variant="ghost" size="sm" onClick={clearSelection}>Clear selection</Button>
  </div>
}
