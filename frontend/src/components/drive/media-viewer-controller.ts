import { type RefObject, useCallback, useId, useRef, useState } from 'react'
import { useToast } from '@/components/ui/toast'
import { useDownloadAction, useFullscreenToggle, useStarAction } from './media-viewer-actions'
import {
  useCropAction,
  useDetailsPanel,
  useDialogLifecycle,
  useThumbnailEditing,
  useViewerReport,
} from './media-viewer-dialog-hooks'
import { useNavigationShortcuts, viewerDialogEvents } from './media-viewer-keyboard'
import {
  useChoose,
  useViewerDirection,
} from './media-viewer-navigation'
import { useMediaPrefetch } from './media-viewer-prefetch'
import type { Media, MediaViewerProps, Notify } from './media-viewer-types'
import { useViewerZoom } from './media-viewer-zoom'
import { useImageDimensions } from './use-image-dimensions'

function resolveViewerVideo({ file, presentation, recovered, mediaKey, preferRecovery }: {
  file: Media
  presentation: Media['presentation']
  recovered: { key: string; mimeType: string } | undefined
  mediaKey: string
  preferRecovery: boolean
}) {
  const recoveredMime = preferRecovery && recovered?.key === mediaKey ? recovered.mimeType : undefined
  return !!(recoveredMime ?? presentation?.mimeType ?? file.mimeType)?.startsWith('video/')
}

function useViewerFrame(props: MediaViewerProps) {
  const { index, count, fileAt, hasMore } = props
  const title = useId()
  const dialog = useRef<HTMLDialogElement>(null)
  const { toast, notify } = useToast()
  const file = fileAt(index)
  const presentation = props.preferRecovery === false ? undefined : file.presentation
  const mediaKey = `${file.id}:${file.thumbnailVersion}:${presentation?.version ?? ''}`
  const [recovered, setRecovered] = useState<{ key: string; mimeType: string }>()
  const preferRecovery = props.preferRecovery !== false
  const video = resolveViewerVideo({ file, presentation, recovered, mediaKey, preferRecovery })
  const hasRecovery = preferRecovery && (presentation !== undefined || recovered?.key === mediaKey)
  const dimensions = useImageDimensions(mediaKey)
  const [animatedKey, setAnimatedKey] = useState<string | null>(null)
  const animated = animatedKey === mediaKey
  const onAnimated = useCallback((active: boolean) => {
    setAnimatedKey(active ? mediaKey : null)
  }, [mediaKey])
  const onRecoveryMime = useCallback((mimeType: string) => {
    setRecovered({ key: mediaKey, mimeType })
    setAnimatedKey(null)
  }, [mediaKey])
  const last = index === count - 1
  const multiple = count > 1 || hasMore
  const view = { title, dialog, toast, file, video, animated, onAnimated, onRecoveryMime, hasRecovery, playable: video || animated, mediaKey, last, multiple, index, count }
  return { view: { ...view, ...dimensions }, notify }
}

type ViewerFrameView = ReturnType<typeof useViewerFrame>['view']

function useViewerActionFlow({
  props,
  view,
  notify,
  requestedFullscreen,
}: {
  props: MediaViewerProps
  view: ViewerFrameView
  notify: Notify
  requestedFullscreen: RefObject<boolean>
}) {
  const { index, count, hasMore, loadMore, select, starred, onStar, autoLoad, fileAt, availableAt, asyncNavigation } = props
  const direction = useViewerDirection(index, count)
  const { zoom, resize } = useViewerZoom(view.mediaKey)
  const { choose, move } = useChoose({ index, count, hasMore, autoLoad, loadMore, select, resize, asyncNavigation })
  const { saving, favorite } = useStarAction({ starred, onStar, notify })
  const { downloading, download } = useDownloadAction({ file: view.file, notify, owner: props.preferRecovery !== false })
  const toggleFullscreen = useFullscreenToggle({ requestedFullscreen, notify })
  useMediaPrefetch({ index, count, fileAt: position => {
    const candidate = (availableAt ?? fileAt)(position)
    if (candidate?.id === view.file.id) return undefined
    if (candidate?.presentation && candidate.presentation.mimeType !== candidate.mimeType) return undefined
    return candidate
  } }, direction)
  return { zoom, resize, choose, move, saving, favorite, downloading, download, toggleFullscreen }
}

function useViewerEditingFlow({ view, notify }: { view: ViewerFrameView; notify: Notify }) {
  const report = useViewerReport({ dialog: view.dialog, mediaKey: view.mediaKey, notify })
  const editing = useThumbnailEditing({ dialog: view.dialog, mediaKey: view.mediaKey })
  const crop = useCropAction({
    editingNow: editing.editingNow,
    video: view.playable,
    closeEditor: editing.closeEditor,
    editThumbnail: editing.editThumbnail,
    captureRef: editing.captureRef,
    report,
  })
  const details = useDetailsPanel({
    mediaKey: view.mediaKey,
    editingNow: editing.editingNow,
    closeEditor: editing.closeEditor,
  })
  return { report, ...editing, ...crop, ...details }
}

export function useMediaViewerController(props: MediaViewerProps) {
  const core = useViewerFrame(props)
  const { fullscreen, requestedFullscreen } = useDialogLifecycle(core.view.dialog, core.view.mediaKey)
  const actions = useViewerActionFlow({
    props,
    view: core.view,
    notify: core.notify,
    requestedFullscreen,
  })
  const flow = useViewerEditingFlow({ view: core.view, notify: core.notify })
  useNavigationShortcuts({ dialog: core.view.dialog, editingNow: flow.editingNow, move: actions.move })
  const dialogEvents = viewerDialogEvents({
    editingNow: flow.editingNow,
    savingThumbnail: flow.savingThumbnail,
    closeEditor: flow.closeEditor,
    details: flow.details,
    closeDetails: flow.closeDetails,
    close: props.close,
    video: core.view.playable,
    zoom: actions.zoom,
    move: actions.move,
    resize: actions.resize,
  })
  return {
    ...props,
    ...core.view,
    fullscreen,
    ...actions,
    ...flow,
    ...dialogEvents,
  }
}

export type MediaViewerController = ReturnType<typeof useMediaViewerController>
