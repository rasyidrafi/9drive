import type { RefObject } from 'react'
import type { DetailBox } from '@/lib/detail-box'
import { layoutBoxes } from '@/lib/detail-box'
import type { MediaViewerController } from './media-viewer-controller'
import type { Pan } from './media-viewer-types'
import { imageLayerEvents } from './media-viewer-stage-events'
import { layerRanks } from './media-viewer-stage-state'
import { layerPointerHandlers, useImageLayerSize } from './media-viewer-stage-pan'
import type { StageRuntime } from './media-viewer-stage-runtime'

function imageTransform(pan: Pan, zoom: number) {
  return {
    transform: `translate(${pan.left}px,${pan.top}px) scale(${zoom})`,
  }
}

export function MediaImageLayer({
  viewer,
  runtime,
  src,
  layerRank,
  loaded,
}: {
  viewer: MediaViewerController
  runtime: StageRuntime
  src: string
  layerRank: number
  loaded: boolean
}) {
  if (!src) return null
  const events = imageLayerEvents({ src, layerRank, refs: runtime.refs, state: runtime.state })
  const gestures = layerPointerHandlers({
    drag: runtime.refs.drag,
    pan: runtime.pan,
    zoom: viewer.zoom,
    clamp: runtime.clamp,
    resize: viewer.resize,
    step: viewer.move,
  })
  const current = layerRank === runtime.rank
  return (
    <img
      key={layerRank}
      ref={(element) => {
        if (element && current) runtime.refs.image.current = element
      }}
      className="media-image-layer"
      data-visible={loaded && current}
      data-current={current}
      src={src}
      alt={current ? viewer.file.name : ''}
      aria-hidden={!current}
      draggable={false}
      referrerPolicy="no-referrer"
      decoding="async"
      style={imageTransform(runtime.pan, viewer.zoom)}
      onLoad={event => {
        if (layerRank === layerRanks.original) viewer.measureOriginal(event.currentTarget)
        events.onLoad(event)
      }}
      onError={events.onError}
      onPointerDown={gestures.onPointerDown}
      onPointerMove={gestures.onPointerMove}
      onPointerCancel={gestures.onPointerCancel}
      onPointerUp={gestures.onPointerUp}
    />
  )
}

type OverlayItem = ReturnType<typeof layoutBoxes>[number]

function DetectionRect({ item }: { item: OverlayItem }) {
  const { color, left, top, width, height } = item
  return <rect x={left} y={top} width={width} height={height} stroke={color} strokeWidth={2} />
}

function DetectionTag({ item }: { item: OverlayItem }) {
  const { index, color, tag, text } = item
  return (
    <span
      key={index}
      className="absolute truncate rounded px-1.5 text-left text-xs leading-5 font-semibold shadow-sm"
      style={{
        left: tag.left,
        top: tag.top,
        maxWidth: tag.width,
        background: color,
        color: '#10241e',
      }}
    >
      {text}
    </span>
  )
}

export function DetectionOverlay({
  image,
  boxes,
  zoom,
  pan,
}: {
  image: RefObject<HTMLImageElement | null>
  boxes: DetailBox[]
  zoom: number
  pan: Pan
}) {
  const size = useImageLayerSize(image)
  const items = layoutBoxes({
    boxes,
    width: size.width,
    height: size.height,
    aspect: size.aspect,
    zoom,
    pan,
  })
  return (
    <div aria-hidden="true" className="absolute inset-0 pointer-events-none select-none">
      <svg className="absolute inset-0 h-full w-full" fill="none">
        {items.map((item) => (
          <DetectionRect key={item.index} item={item} />
        ))}
      </svg>
      {items.map((item) => (
        <DetectionTag key={item.index} item={item} />
      ))}
    </div>
  )
}
