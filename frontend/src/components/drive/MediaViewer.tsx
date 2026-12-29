import { useLayoutEffect, useRef, useState } from 'react'
import { MediaCompression } from './MediaCompression'
import { MediaViewerDetails, MediaViewerNav, MediaViewerRail } from './media-viewer-chrome'
import { type MediaViewerController, useMediaViewerController } from './media-viewer-controller'
import { MediaViewerHeader } from './media-viewer-header'
import { MediaStage } from './media-viewer-stage'
import type { MediaViewerProps } from './media-viewer-types'
import { TimedDetectionsProvider } from './timed-detections'
import { FileAvailabilityState, useFileAvailability } from './file-availability'
import { viewerKeyDownHandler } from './media-viewer-keyboard'
import './media-viewer.css'

export function MediaViewer(props: MediaViewerProps) {
  const viewer = useMediaViewerController(props)
  const [initial] = useState(() => ({ mediaKey: viewer.mediaKey, timestampMs: props.initialTimestampMs }))
  const availability = useFileAvailability(viewer.file.id)
  return <MediaViewerDialog viewer={viewer} availability={availability} initial={initial} preferRecovery={props.preferRecovery !== false} />
}

function MediaViewerDialog({ viewer, availability, initial, preferRecovery }: { viewer: MediaViewerController; availability: ReturnType<typeof useFileAvailability>; initial: { mediaKey: string; timestampMs?: number }; preferRecovery: boolean }) {
  const { dialog, title, details, editingNow, onCancel, onKeyDown, toast } = viewer
  const ready = availability.status === 'available'
  const host = useRef<HTMLDivElement>(null)
  const hadFocus = useRef(false)
  useLayoutEffect(() => {
    if (hadFocus.current && !dialog.current?.contains(document.activeElement)) {
      const target = document.fullscreenElement === host.current
        ? host.current
        : dialog.current?.querySelector<HTMLButtonElement>('button[aria-label="Close preview"]:not(:disabled), button[aria-label="Close viewer"]:not(:disabled)')
      target?.focus({ preventScroll: true })
    }
  }, [dialog, availability.status, viewer.mediaKey])
  const pendingKeyDown = viewerKeyDownHandler({ editingNow: false, video: true, zoom: 1, move: viewer.move, resize: viewer.resize })
  return (
    <dialog
      aria-labelledby={title}
      className="media-viewer"
      data-details={ready && (details || editingNow)}
      data-editing={ready && editingNow}
      onCancel={ready ? onCancel : (event) => { event.preventDefault(); viewer.close() }}
      onKeyDown={ready ? onKeyDown : pendingKeyDown}
      onFocusCapture={() => { hadFocus.current = true }}
      onBlurCapture={(event) => {
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) hadFocus.current = false
      }}
      ref={dialog}
    >
      <div className="media-player-host" tabIndex={-1} ref={host}>
      {ready ? <AvailableViewer viewer={viewer} preferRecovery={preferRecovery} initialTimestampMs={viewer.mediaKey === initial.mediaKey ? initial.timestampMs : undefined} /> : availability.status === 'loading' ? <MediaCompression file={viewer.file}>
        <MediaViewerHeader viewer={viewer} pending />
        <div className="media-stage" role="status"><span className="media-loading-spinner" aria-hidden="true" /><span className="sr-only">Checking file…</span></div>
        <MediaViewerRail viewer={viewer} pending />
      </MediaCompression> : <>
        <div className="absolute right-4 top-4 z-10"><button type="button" onClick={viewer.close} className="rounded-md p-2" aria-label="Close viewer">Close</button></div>
        <h2 id={title} className="sr-only">File viewer</h2>
        <div className="col-span-full row-start-2 self-center px-14"><FileAvailabilityState {...availability} /></div>
      </>}
      <MediaViewerNav viewer={viewer} />
      </div>
      {ready && toast}
    </dialog>
  )
}

function AvailableViewer({ viewer, initialTimestampMs, preferRecovery }: { viewer: MediaViewerController; initialTimestampMs?: number; preferRecovery: boolean }) {
  return <MediaCompression file={viewer.file}>
          <TimedDetectionsProvider key={viewer.mediaKey} playable={viewer.playable} video={viewer.video} initialTimestampMs={initialTimestampMs}>
            <MediaViewerHeader viewer={viewer} />
            <MediaStage key={viewer.mediaKey} viewer={viewer} preferRecovery={preferRecovery} />
            <MediaViewerDetails viewer={viewer} />
          </TimedDetectionsProvider>
          <MediaViewerRail viewer={viewer} />
      </MediaCompression>
}
