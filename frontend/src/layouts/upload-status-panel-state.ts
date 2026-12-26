import {
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from 'react'
import { useUpload, type UploadProgressState } from '@/context/UploadContext'
import { focusSoon } from '@/layouts/upload-status-focus'
import type { UploadProgressSnapshot } from '@/layouts/upload-status-format'
import { deriveUploadMetrics } from '@/layouts/upload-status-metrics'

type ButtonRef = RefObject<HTMLButtonElement | null>

function useUploadProgressSnapshot(progress: UploadProgressState) {
  const previousRef = useRef<UploadProgressSnapshot | null>(null)
  const metrics = deriveUploadMetrics({
    files: progress.files,
    status: progress.status,
    percent: progress.percent,
    previous: previousRef.current,
  })
  return {
    metrics,
    previousRef,
    active: progress.status === 'uploading',
    status: progress.status,
    percent: progress.percent,
  }
}

function useMinimized(active: boolean) {
  const [minimized, setMinimized] = useState(false)
  if (!active && minimized) setMinimized(false)
  return { minimized, setMinimized }
}

function usePanelElements() {
  const headerButtonRef = useRef<HTMLButtonElement>(null)
  const restoreButtonRef = useRef<HTMLButtonElement>(null)
  const cancelAllButtonRef = useRef<HTMLButtonElement>(null)
  const rowsId = useId()
  const confirmTitleId = useId()
  const confirmDescriptionId = useId()
  return {
    headerButtonRef,
    restoreButtonRef,
    cancelAllButtonRef,
    rowsId,
    confirmTitleId,
    confirmDescriptionId,
  }
}

function useUploadAnnouncement(options: {
  status: UploadProgressState['status']
  announcementText: string | null
  signature: string
  previousRef: RefObject<UploadProgressSnapshot | null>
}) {
  const { status, announcementText, signature, previousRef } = options
  const [announcement, setAnnouncement] = useState({ text: '', seq: 0 })
  useEffect(() => {
    if (announcementText !== null && announcementText !== '') {
      setAnnouncement((current) => ({ text: announcementText, seq: current.seq + 1 }))
    }
    previousRef.current = { overall: status, signature }
  }, [announcementText, status, signature, previousRef])
  function announce(text: string) {
    setAnnouncement((current) => ({ text, seq: current.seq + 1 }))
  }
  return { announcement, announce }
}

function useCancelConfirm(options: {
  cancellableCount: number
  minimized: boolean
  headerButtonRef: ButtonRef
  cancelAllButtonRef: ButtonRef
}) {
  const { cancellableCount, minimized, headerButtonRef, cancelAllButtonRef } = options
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [cancelling, setCancelling] = useState(false)
  const [cancelError, setCancelError] = useState(false)
  const keepButtonRef = useRef<HTMLButtonElement>(null)
  if (confirmOpen && cancellableCount === 0) setConfirmOpen(false)
  useEffect(() => {
    if (confirmOpen && !minimized) keepButtonRef.current?.focus()
  }, [confirmOpen, minimized])
  function closeConfirm(restoreFocus: boolean, focusHeader = false) {
    setCancelError(false)
    setConfirmOpen(false)
    if (!restoreFocus && !focusHeader) return
    focusSoon(() => {
      const target = (restoreFocus ? cancelAllButtonRef.current : null) ?? headerButtonRef.current
      target?.focus()
    })
  }
  function onPanelKeyDown(event: ReactKeyboardEvent<HTMLElement>) {
    if (event.key === 'Escape' && confirmOpen) {
      event.preventDefault()
      if (!cancelling) closeConfirm(true)
    }
  }
  return { confirmOpen, setConfirmOpen, keepButtonRef, closeConfirm, onPanelKeyDown, cancelling, setCancelling, cancelError, setCancelError }
}

export function useUploadPanel(progress: UploadProgressState) {
  const actions = useUpload()
  const [collapsed, setCollapsed] = useState(false)
  const snapshot = useUploadProgressSnapshot(progress)
  const { minimized, setMinimized } = useMinimized(snapshot.active)
  const elements = usePanelElements()
  const confirm = useCancelConfirm({
    cancellableCount: snapshot.metrics.cancellableCount,
    minimized,
    headerButtonRef: elements.headerButtonRef,
    cancelAllButtonRef: elements.cancelAllButtonRef,
  })
  const { announcement, announce } = useUploadAnnouncement({
    status: snapshot.status,
    announcementText: snapshot.metrics.announcementText,
    signature: snapshot.metrics.signature,
    previousRef: snapshot.previousRef,
  })
  async function confirmCancelAll() {
    if (confirm.cancelling) return
    confirm.setCancelling(true)
    confirm.setCancelError(false)
    try {
      await actions.cancelAllUploads()
      confirm.closeConfirm(false, true)
    } catch {
      confirm.setCancelError(true)
    } finally {
      confirm.setCancelling(false)
    }
  }
  function retryAllFailed() {
    void actions.retryFailedUploads()
    const { failedCount } = snapshot.metrics
    announce(`Retrying ${failedCount} failed ${failedCount === 1 ? 'upload' : 'uploads'}.`)
    focusSoon(() => elements.headerButtonRef.current?.focus())
  }
  function minimize() {
    setMinimized(true)
    focusSoon(() => elements.restoreButtonRef.current?.focus())
  }
  function restore() {
    setMinimized(false)
    focusSoon(() => elements.headerButtonRef.current?.focus())
  }
  return {
    actions,
    snapshot,
    collapsed,
    setCollapsed,
    minimized,
    elements,
    confirm,
    announcement,
    handlers: { confirmCancelAll, retryAllFailed, minimize, restore },
  }
}

export type UploadPanelModel = ReturnType<typeof useUploadPanel>
