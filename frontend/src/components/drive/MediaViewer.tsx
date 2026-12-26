import { MediaCompression } from './MediaCompression'
import { MediaViewerDetails, MediaViewerNav, MediaViewerRail } from './media-viewer-chrome'
import { type MediaViewerController, useMediaViewerController } from './media-viewer-controller'
import { MediaViewerHeader } from './media-viewer-header'
import { MediaStage } from './media-viewer-stage'
import type { MediaViewerProps } from './media-viewer-types'
import { TimedDetectionsProvider } from './timed-detections'
import './media-viewer.css'

export function MediaViewer(props: MediaViewerProps) {
  const viewer = useMediaViewerController(props)
  return <MediaViewerDialog viewer={viewer} />
}

function MediaViewerDialog({ viewer }: { viewer: MediaViewerController }) {
  const mediaKey = viewer.mediaKey
  return (
    <dialog
      ref={viewer.dialog}
      aria-labelledby={viewer.title}
      className="media-viewer"
      data-details={viewer.details || viewer.editingNow}
      data-editing={viewer.editingNow}
      onCancel={viewer.onCancel}
      onKeyDown={viewer.onKeyDown}
    >
      <MediaCompression file={viewer.file}>
        <div className="media-player-host" tabIndex={-1}>
          <TimedDetectionsProvider key={mediaKey} playable={viewer.playable} video={viewer.video}>
            <MediaViewerHeader viewer={viewer} />
            <MediaStage key={mediaKey} viewer={viewer} />
            <MediaViewerDetails viewer={viewer} />
          </TimedDetectionsProvider>
          <MediaViewerNav viewer={viewer} />
          <MediaViewerRail viewer={viewer} />
        </div>
      </MediaCompression>
      {viewer.toast}
    </dialog>
  )
}
