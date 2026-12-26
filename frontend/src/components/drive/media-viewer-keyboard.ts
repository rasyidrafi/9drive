import { type KeyboardEvent as ReactKeyboardEvent, type RefObject, type SyntheticEvent, useLayoutEffect } from 'react'
import type { Direction } from './media-viewer-types'
import { zoomFromKey } from './media-viewer-zoom'

function isViewerShortcut(event: ReactKeyboardEvent<HTMLDialogElement> | KeyboardEvent) {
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
  move,
  resize,
}: {
  editingNow: boolean
  video: boolean
  zoom: number
  move: (direction: Direction) => void
  resize: (zoom: number) => void
}) {
  return (event: ReactKeyboardEvent<HTMLDialogElement>) => {
    event.stopPropagation()
    if (editingNow || event.defaultPrevented || !isViewerShortcut(event)) return
    if ((event.target as Element).closest('dialog dialog, [data-media-player]')) return
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault()
      move(event.key === 'ArrowLeft' ? -1 : 1)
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
  move,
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
  move: (direction: Direction) => void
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
    move,
    resize,
  })
  return { onCancel, onKeyDown }
}

function ownsShortcut(dialog: HTMLDialogElement, target: EventTarget | null) {
  if (target instanceof Element && target.closest('dialog') === dialog) return true
  // WHY: Focus can temporarily land on body while replacing a fullscreen player.
  return target === document.body && dialog.contains(document.fullscreenElement)
}

export function useNavigationShortcuts({ dialog, editingNow, move }: {
  dialog: RefObject<HTMLDialogElement | null>
  editingNow: boolean
  move: (direction: Direction) => void
}) {
  useLayoutEffect(() => {
    const element = dialog.current
    if (!element || editingNow) return
    const navigate = (event: KeyboardEvent) => {
      if (!element.open || !event.shiftKey || !isViewerShortcut(event) || !ownsShortcut(element, event.target)) return
      const key = event.key.toLowerCase()
      if (key !== 'n' && key !== 'p') return
      event.preventDefault()
      event.stopPropagation()
      move(key === 'n' ? 1 : -1)
    }
    document.addEventListener('keydown', navigate, true)
    return () => document.removeEventListener('keydown', navigate, true)
  }, [dialog, editingNow, move])
}
