import { type RefObject, useCallback, useId, useLayoutEffect, useRef, useState } from 'react'
import type { DetailBox } from '@/lib/detail-box'
import type { Notify } from './media-viewer-types'
import type { ThumbnailRequest } from './ThumbnailWorkflow'

export function useDialogLifecycle(dialog: RefObject<HTMLDialogElement | null>, mediaKey: string) {
  useLayoutEffect(() => {
    // WHY: Replacing the focused player otherwise sends navigation hotkeys to the page behind the dialog.
    dialog.current?.querySelector<HTMLElement>('.media-player-host:fullscreen')?.focus({ preventScroll: true })
  }, [dialog, mediaKey])
  const [fullscreen, setFullscreen] = useState({ active: false, available: false })
  const requestedFullscreen = useRef(false)
  useLayoutEffect(() => {
    const element = dialog.current
    if (!element) return
    element.showModal()
    const changed = () => {
      const host = document.fullscreenElement
      if (host?.matches('.media-player-host') && element.contains(host)) {
        host.querySelector<HTMLElement>('.video-skin')?.focus({ preventScroll: true })
      }
      setFullscreen({
        active: document.fullscreenElement !== null,
        available: document.fullscreenEnabled,
      })
    }
    changed()
    document.addEventListener('fullscreenchange', changed)
    return () => {
      document.removeEventListener('fullscreenchange', changed)
      if (requestedFullscreen.current && document.fullscreenElement === document.documentElement)
        void document.exitFullscreen().catch(() => undefined)
      element.close()
    }
  }, [dialog])
  return { fullscreen, requestedFullscreen }
}

export function useViewerReport({
  dialog,
  mediaKey,
  notify,
}: {
  dialog: RefObject<HTMLDialogElement | null>
  mediaKey: string
  notify: Notify
}) {
  const notifyRef = useRef(notify)
  const currentKey = useRef(mediaKey)
  useLayoutEffect(() => {
    notifyRef.current = notify
    currentKey.current = mediaKey
  })
  return useCallback(
    (message: string, error?: boolean) => {
      if (dialog.current && currentKey.current === mediaKey) notifyRef.current(message, error)
    },
    [dialog, mediaKey],
  )
}

export function useThumbnailEditing({
  dialog,
  mediaKey,
}: {
  dialog: RefObject<HTMLDialogElement | null>
  mediaKey: string
}) {
  const [editing, setEditing] = useState<ThumbnailRequest & { key: string }>()
  if (editing && editing.key !== mediaKey) setEditing(undefined)
  const editingNow = editing?.key === mediaKey
  const [savingThumbnail, setSavingThumbnail] = useState(false)
  const captureRef = useRef<(() => boolean) | null>(null)
  const cropButton = useRef<HTMLButtonElement>(null)
  const closeEditor = useCallback(() => {
    setEditing(undefined)
    setSavingThumbnail(false)
    cropButton.current?.focus({ preventScroll: true })
  }, [])
  const editThumbnail = useCallback(
    (action: ThumbnailRequest['action'], frame?: ThumbnailRequest['frame']) => {
      const player = dialog.current?.querySelector('video')
      if (player && !player.paused) player.pause()
      // WHY: Video.js fullscreen excludes the viewer sidebar.
      if (document.fullscreenElement && dialog.current?.contains(document.fullscreenElement)) {
        void document.exitFullscreen().catch(() => undefined)
      }
      setEditing({ action, frame, key: mediaKey })
    },
    [dialog, mediaKey],
  )
  return {
    editing,
    editingNow,
    savingThumbnail,
    setSavingThumbnail,
    captureRef,
    cropButton,
    closeEditor,
    editThumbnail,
  }
}

export function useCropAction({
  editingNow,
  video,
  closeEditor,
  editThumbnail,
  captureRef,
  report,
}: {
  editingNow: boolean
  video: boolean
  closeEditor: () => void
  editThumbnail: (action: ThumbnailRequest['action'], frame?: ThumbnailRequest['frame']) => void
  captureRef: RefObject<(() => boolean) | null>
  report: Notify
}) {
  const cropLabel = video ? 'Use current frame as thumbnail' : 'Reposition thumbnail'
  function toggleCrop() {
    if (editingNow) closeEditor()
    else if (!video) editThumbnail('position')
    else if (!captureRef.current?.())
      report('Wait for the frame to load, then try again.', true)
  }
  return { cropLabel, toggleCrop }
}

export function useDetailsPanel({
  mediaKey,
  editingNow,
  closeEditor,
}: {
  mediaKey: string
  editingNow: boolean
  closeEditor: () => void
}) {
  const [details, setDetails] = useState(false)
  const [overlay, setOverlay] = useState<{ id: string; boxes: DetailBox[] }>()
  const onBoxes = useCallback(
    (boxes: DetailBox[]) => setOverlay({ id: mediaKey, boxes }),
    [mediaKey],
  )
  const info = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLElement>(null)
  const panelId = useId()
  function closeDetails() {
    setDetails(false)
    info.current?.focus()
  }
  useLayoutEffect(() => {
    if (details && panel.current) panel.current.scrollTop = 0
  }, [details, mediaKey])
  function toggleDetails() {
    if (editingNow) {
      closeEditor()
      setDetails(true)
    } else setDetails(!details)
  }
  return {
    details,
    setDetails,
    overlay,
    onBoxes,
    info,
    panel,
    panelId,
    closeDetails,
    toggleDetails,
  }
}
