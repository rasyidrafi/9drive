import { lazy, Suspense, useCallback, useEffect, useState } from 'react'
import type { MediaViewerController } from './media-viewer-controller'
import { DetectionOverlay, MediaImageLayer } from './media-viewer-stage-image'
import { animationMime, type StageRuntime, useStageRuntime } from './media-viewer-stage-runtime'
import { ambientHeight, ambientWidth, layerRanks } from './media-viewer-stage-state'
import { loadVideoPlayer, SharedVideoPlayer } from './SharedVideoPlayer'
import { ThumbnailWorkflow } from './ThumbnailWorkflow'

const AnimationPlayer = lazy(async () => ({
  default: (await import('./AnimationPlayer')).AnimationPlayer,
}))

const percentPerUnit = 100

type StageViewProps = {
  viewer: MediaViewerController
  runtime: StageRuntime
}

export function MediaStage({
  viewer,
  checking,
}: {
  viewer: MediaViewerController
  checking: boolean
}) {
  const runtime = useStageRuntime({ file: viewer.file, zoom: viewer.zoom, checking })
  useEffect(() => {
    if (!runtime.video) return
    // WHY: Overlap code loading with access checks; lazy retries via the player boundary.
    void loadVideoPlayer().catch(() => undefined)
  }, [runtime.video])
  const edit = viewer.editingNow ? viewer.editing : undefined
  return (
    <>
      {!viewer.playable && (
        <canvas
          ref={runtime.refs.ambient}
          width={ambientWidth}
          height={ambientHeight}
          className="media-ambient"
          aria-hidden="true"
        />
      )}
      <div
        ref={runtime.refs.stage}
        inert={!!edit}
        className="media-stage"
        role={checking ? 'status' : undefined}
        data-ready={runtime.ready}
        data-zoomed={viewer.zoom > 1}
      >
        {checking && <span className="sr-only">Checking file…</span>}
        {runtime.state.invalidated ? (
          <p role="alert">This preview is no longer available. Close and reopen it to try again.</p>
        ) : (
          checking ? <MediaVideoPoster runtime={runtime} checking /> : <MediaStageContent viewer={viewer} runtime={runtime} />
        )}
      </div>
      {edit && <StageThumbnailEditor viewer={viewer} runtime={runtime} edit={edit} />}
    </>
  )
}

function MediaStageError({ runtime }: { runtime: StageRuntime }) {
  if (!runtime.state.accessFailed && !runtime.state.originalFailed) return null
  return (
    <div className="media-error" role="alert">
      Unable to {runtime.video ? 'open video' : 'load original preview'}.{' '}
      <button type="button" onClick={runtime.retry}>
        Retry
      </button>
    </div>
  )
}

function MediaStageContent({ viewer, runtime }: StageViewProps) {
  return (
    <>
      {!runtime.ready && !viewer.animated && !runtime.state.accessFailed && (
        <div className="media-placeholder" role="status">
          <span className="sr-only">Loading preview…</span>
        </div>
      )}
      {runtime.video ? (
        <MediaVideoStage viewer={viewer} runtime={runtime} />
      ) : (
        <MediaImageStage viewer={viewer} runtime={runtime} />
      )}
      <MediaStageError runtime={runtime} />
    </>
  )
}

function MediaVideoPoster({ runtime, checking = false }: { runtime: StageRuntime; checking?: boolean }) {
  const { state } = runtime
  const { thumb } = state
  if ((!checking && state.access) || thumb === '') return null
  return (
    <img
      className="media-video-poster"
      data-visible={state.thumbReady}
      src={thumb}
      alt=""
      referrerPolicy="no-referrer"
      onLoad={() => state.setThumbReady(true)}
      onError={() => {
        state.setThumb('')
        state.setThumbReady(false)
      }}
    />
  )
}

function videoSources(runtime: StageRuntime, access: NonNullable<StageRuntime['state']['access']>) {
  return {
    downloadUrl: undefined,
    poster: (runtime.manifestSources.poster ?? runtime.state.thumb) || undefined,
    driveUrl: access.driveUrl,
    directUrl: access.directUrl,
    directExpiresAt: access.directExpiresAt,
  }
}

function MediaVideoPlayer({ viewer, runtime }: StageViewProps) {
  const { state, manifestSources, manifestState, retryManifest, accountId, refresh, refreshAccess } = runtime
  const access = state.access
  if (!access) return null
  return (
    <SharedVideoPlayer
      {...videoSources(runtime, access)}
      captureRef={viewer.captureRef}
      onThumbnailAction={viewer.editThumbnail}
      src={access.url}
      hls={manifestSources.hls}
      remux={manifestSources.remux}
      manifestState={manifestState}
      onRetryPreview={manifestState === 'unavailable' ? runtime.retry : retryManifest}
      safeOriginal={manifestSources.safeOriginal}
      qualities={manifestSources.qualities}
      initialPoster={state.thumb || undefined}
      posterGrant={manifestSources.posterGrant}
      playback={manifestSources.playback}
      spriteGrant={manifestSources.spriteGrant}
      storyboard={manifestSources.storyboard}
      title={viewer.file.name}
      resumeKey={`${viewer.file.id}:${access.version}`}
      accountId={accountId}
      onRefresh={refresh}
      onRefreshAccess={refreshAccess}
    />
  )
}

function MediaVideoStage({ viewer, runtime }: StageViewProps) {
  return (
    <>
      <MediaVideoPoster runtime={runtime} />
      <MediaVideoPlayer viewer={viewer} runtime={runtime} />
    </>
  )
}

function MediaImageLayers({ viewer, runtime }: StageViewProps) {
  const { state } = runtime
  return (
    <>
      <MediaImageLayer
        viewer={viewer}
        runtime={runtime}
        src={state.thumb}
        layerRank={layerRanks.thumbnail}
        loaded={state.thumbReady}
      />
        <MediaImageLayer
          viewer={viewer}
          runtime={runtime}
          src={state.preview}
          layerRank={layerRanks.medium}
          loaded={state.previewReady}
        />
      <MediaImageLayer
        viewer={viewer}
        runtime={runtime}
        src={state.access?.url ?? ''}
        layerRank={layerRanks.original}
        loaded={state.originalReady}
      />
    </>
  )
}

function MediaDetection({ viewer, runtime }: StageViewProps) {
  const boxes = viewer.details && viewer.overlay?.id === viewer.mediaKey ? viewer.overlay.boxes : []
  if (runtime.rank === 0 || boxes.length === 0) return null
  return (
    <DetectionOverlay
      key={runtime.rank}
      image={runtime.refs.image}
      boxes={boxes}
      zoom={viewer.zoom}
      pan={runtime.pan}
    />
  )
}

function MediaZoomInfo({ viewer, runtime }: StageViewProps) {
  if (runtime.rank === 0 || (viewer.zoom === 1 && runtime.needOriginal)) return null
  return (
    <div className="media-info">
      {viewer.zoom > 1 && <span>{Math.round(viewer.zoom * percentPerUnit)}% </span>}
      {!runtime.needOriginal && (
        <button type="button" onClick={() => runtime.state.setWantOriginal(true)}>
          Show original
        </button>
      )}
    </div>
  )
}

function needsAnimationPlayer({
  failed,
  src,
  staticSrc,
}: {
  failed: boolean
  src: string | undefined
  staticSrc: string | undefined
}) {
  return !failed && (src === undefined || staticSrc !== src)
}

function MediaImageStage({ viewer, runtime }: StageViewProps) {
  const mimeType = animationMime(viewer.file)
  const src = runtime.state.access?.url
  const [staticSrc, setStaticSrc] = useState<string>()
  const { onAnimated } = viewer
  const resolved = useCallback(
    (animated: boolean) => {
      if (!animated) setStaticSrc(src)
      onAnimated(animated)
    },
    [onAnimated, src],
  )
  if (
    mimeType !== undefined &&
    needsAnimationPlayer({ failed: runtime.state.accessFailed, src, staticSrc })
  ) {
    return (
      <Suspense fallback={<MediaVideoPoster runtime={runtime} />}>
        <AnimationPlayer
          key={runtime.state.attempt}
          src={src}
          delaysMs={runtime.state.access?.animationDelaysMs}
          poster={runtime.state.thumb}
          mimeType={mimeType}
          title={viewer.file.name}
          onAnimated={resolved}
          captureRef={viewer.captureRef}
          onThumbnailAction={viewer.editThumbnail}
        />
      </Suspense>
    )
  }
  return (
    <>
      <MediaImageLayers viewer={viewer} runtime={runtime} />
      <MediaDetection viewer={viewer} runtime={runtime} />
      <MediaZoomInfo viewer={viewer} runtime={runtime} />
    </>
  )
}

function StageThumbnailEditor({
  viewer,
  runtime,
  edit,
}: {
  viewer: MediaViewerController
  runtime: StageRuntime
  edit: NonNullable<MediaViewerController['editing']>
}) {
  const { state } = runtime
  const imageSrc = viewer.playable
    ? undefined
    : state.originalReady
      ? state.access?.url
      : state.previewReady
        ? state.preview
        : undefined
  return (
    <ThumbnailWorkflow
      fileId={viewer.file.id}
      action={edit.action}
      frame={edit.frame}
      isAnimatedImage={viewer.animated}
      imageSrc={imageSrc}
      close={viewer.closeEditor}
      report={viewer.report}
      onSaving={viewer.setSavingThumbnail}
    />
  )
}
