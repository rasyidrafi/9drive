import type { KeyboardEvent as ReactKeyboardEvent, SyntheticEvent } from 'react'
import { zoomFromKey } from './media-viewer-zoom'

function isViewerShortcut(event: ReactKeyboardEvent<HTMLDialogElement>) {
  if (event.altKey || event.metaKey || event.ctrlKey) return false
  return !(
    event.target instanceof HTMLElement &&
    event.target.closest('input, textarea, select, [contenteditable="true"], [role="textbox"]')
  )
}

export function dialogCancelHandler({
  editingNow,
  savingThumbnail,
  closeEditor,
  details,
  closeDetails,
  close,
}: {
  editingNow: boolean
  savingThumbnail: boolean
  closeEditor: () => void
  details: boolean
  closeDetails: () => void
  close: () => void
}) {
  return (event: SyntheticEvent<HTMLDialogElement>) => {
    if (event.target !== event.currentTarget) return
    event.preventDefault()
    if (editingNow) {
      if (!savingThumbnail) closeEditor()
    } else if (details) closeDetails()
    else close()
  }
}

export function viewerKeyDownHandler({
  editingNow,
  video,
  zoom,
  choose,
  index,
  resize,
}: {
  editingNow: boolean
  video: boolean
  zoom: number
  choose: (next: number) => void
  index: number
  resize: (zoom: number) => void
}) {
  return (event: ReactKeyboardEvent<HTMLDialogElement>) => {
    event.stopPropagation()
    if (editingNow || event.defaultPrevented || !isViewerShortcut(event)) return
    if ((event.target as Element).closest('[data-media-player]')) return
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault()
      choose(index + (event.key === 'ArrowLeft' ? -1 : 1))
      return
    }
    const nextZoom = video ? undefined : zoomFromKey(event.key, zoom)
    if (nextZoom === undefined) return
    event.preventDefault()
    resize(nextZoom)
  }
}

export function viewerDialogEvents({
  editingNow,
  savingThumbnail,
  closeEditor,
  details,
  closeDetails,
  close,
  video,
  zoom,
  choose,
  index,
  resize,
}: {
  editingNow: boolean
  savingThumbnail: boolean
  closeEditor: () => void
  details: boolean
  closeDetails: () => void
  close: () => void
  video: boolean
  zoom: number
  choose: (next: number) => void
  index: number
  resize: (zoom: number) => void
}) {
  const onCancel = dialogCancelHandler({
    editingNow,
    savingThumbnail,
    closeEditor,
    details,
    closeDetails,
    close,
  })
  const onKeyDown = viewerKeyDownHandler({
    editingNow,
    video,
    zoom,
    choose,
    index,
    resize,
  })
  const onKeyDownCapture = (event: ReactKeyboardEvent<HTMLDialogElement>) => {
    if (editingNow || !event.shiftKey || !isViewerShortcut(event)) return
    const key = event.key.toLowerCase()
    if (key !== 'n' && key !== 'p') return
    event.preventDefault()
    event.stopPropagation()
    if (!event.repeat) choose(index + (key === 'n' ? 1 : -1))
  }
  return { onCancel, onKeyDown, onKeyDownCapture }
}
