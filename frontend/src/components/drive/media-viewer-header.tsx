import { Crop, Download, Info, Maximize, Minimize, Star, X, ZoomIn, ZoomOut } from 'lucide-react'
import { CompressShortcut } from './MediaCompression'
import type { MediaViewerController } from './media-viewer-controller'
import { maxZoom, zoomStep } from './media-viewer-zoom'

type ViewerProps = { viewer: MediaViewerController }

function MediaViewerStar({ viewer }: ViewerProps) {
  const { saving, starred, favorite } = viewer
  return (
    <button
      type="button"
      aria-pressed={starred}
      aria-label={starred ? 'Remove star' : 'Add star'}
      disabled={saving || starred === undefined}
      onClick={() => void favorite()}
    >
      <Star size={18} fill={starred ? 'currentColor' : 'none'} />
    </button>
  )
}

function MediaViewerZoom({ viewer }: ViewerProps) {
  return (
    <>
      <button
        type="button"
        aria-label="Zoom out"
        disabled={viewer.zoom <= 1}
        onClick={() => viewer.resize(viewer.zoom - zoomStep)}
      >
        <ZoomOut size={18} />
      </button>
      <button
        type="button"
        aria-label="Zoom in"
        disabled={viewer.zoom >= maxZoom}
        onClick={() => viewer.resize(viewer.zoom + zoomStep)}
      >
        <ZoomIn size={18} />
      </button>
    </>
  )
}

function MediaViewerCrop({ viewer }: ViewerProps) {
  return (
    <button
      type="button"
      ref={viewer.cropButton}
      aria-label={viewer.cropLabel}
      title={viewer.cropLabel}
      aria-expanded={viewer.editingNow}
      disabled={viewer.savingThumbnail}
      onClick={viewer.toggleCrop}
    >
      <Crop size={18} />
    </button>
  )
}

function MediaViewerInfo({ viewer }: ViewerProps) {
  return (
    <button
      type="button"
      ref={viewer.info}
      disabled={viewer.savingThumbnail}
      aria-label="File details"
      title="File details"
      aria-expanded={viewer.details && !viewer.editingNow}
      aria-controls={viewer.panelId}
      onClick={viewer.toggleDetails}
    >
      <Info size={18} />
    </button>
  )
}

function MediaViewerDownload({ viewer }: ViewerProps) {
  return (
    <button
      type="button"
      aria-label="Download"
      disabled={viewer.downloading}
      onClick={() => void viewer.download()}
    >
      <Download size={18} />
    </button>
  )
}

function MediaViewerFullscreen({ viewer }: ViewerProps) {
  return (
    <button
      type="button"
      aria-label={viewer.fullscreen.active ? 'Exit fullscreen' : 'Fullscreen'}
      onClick={() => void viewer.toggleFullscreen()}
    >
      {viewer.fullscreen.active ? <Minimize size={18} /> : <Maximize size={18} />}
    </button>
  )
}

function MediaViewerClose({ viewer, pending }: ViewerProps & { pending: boolean }) {
  return (
    <button
      type="button"
      aria-label="Close preview"
      disabled={!pending && viewer.savingThumbnail}
      onClick={viewer.close}
    >
      <X size={20} />
    </button>
  )
}

function MediaViewerTools({ viewer, pending }: ViewerProps & { pending: boolean }) {
  return (
    <div className="media-tools">
      <fieldset className="media-tools-group" disabled={pending}>
      <MediaViewerStar viewer={viewer} />
      {!viewer.playable && !viewer.editingNow && <MediaViewerZoom viewer={viewer} />}
      <MediaViewerCrop viewer={viewer} />
      {!viewer.editingNow && <CompressShortcut />}
      {!viewer.hideInfo && <MediaViewerInfo viewer={viewer} />}
      <MediaViewerDownload viewer={viewer} />
      {viewer.fullscreen.available && <MediaViewerFullscreen viewer={viewer} />}
      {viewer.toolbarAction}
      </fieldset>
      <MediaViewerClose viewer={viewer} pending={pending} />
    </div>
  )
}

export function MediaViewerHeader({ viewer, pending = false }: ViewerProps & { pending?: boolean }) {
  return (
    <header>
      <div className="media-name" aria-live="polite">
        <h2 id={viewer.title} title={viewer.file.name}>
          {viewer.file.name}
        </h2>
        <span>{viewer.caption}</span>
      </div>
      <MediaViewerTools viewer={viewer} pending={pending} />
    </header>
  )
}
