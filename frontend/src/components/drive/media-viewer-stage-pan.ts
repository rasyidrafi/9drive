import {
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  useCallback,
  useLayoutEffect,
  useState,
} from 'react'
import { constrainPan } from '@/lib/media-viewer'
import type { Direction, Pan } from './media-viewer-types'
import type { StageDrag } from './media-viewer-stage-state'

const swipeThresholdPx = 40
const tapSlopPx = 6

export function useStagePan({
  image,
  zoom,
  rank,
}: {
  image: RefObject<HTMLImageElement | null>
  zoom: number
  rank: number
}) {
  const [pan, setPan] = useState<Pan>({ left: 0, top: 0 })
  const clamp = useCallback(
    (offsetX: number, offsetY: number) => {
      const img = image.current
      if (img)
        setPan(
          constrainPan({
            width: img.clientWidth,
            height: img.clientHeight,
            naturalWidth: img.naturalWidth,
            naturalHeight: img.naturalHeight,
            zoom,
            offsetX,
            offsetY,
          }),
        )
    },
    [image, zoom],
  )
  useLayoutEffect(() => {
    const img = image.current
    if (!img) return
    const observer = new ResizeObserver(() =>
      setPan((previous) =>
        constrainPan({
          width: img.clientWidth,
          height: img.clientHeight,
          naturalWidth: img.naturalWidth,
          naturalHeight: img.naturalHeight,
          zoom,
          offsetX: previous.left,
          offsetY: previous.top,
        }),
      ),
    )
    observer.observe(img)
    if (zoom === 1) setPan({ left: 0, top: 0 })
    return () => observer.disconnect()
  }, [image, rank, zoom])
  return { pan, clamp }
}

function measureImageSize(image: HTMLImageElement | null) {
  if (!image) return { width: 0, height: 0, aspect: 1 }
  return {
    width: image.clientWidth,
    height: image.clientHeight,
    aspect: image.naturalWidth / image.naturalHeight,
  }
}

export function useImageLayerSize(image: RefObject<HTMLImageElement | null>) {
  const [, setMeasureVersion] = useState(0)
  useLayoutEffect(() => {
    const img = image.current
    if (!img) return
    setMeasureVersion((version) => version + 1)
    const observer = new ResizeObserver(() => setMeasureVersion((version) => version + 1))
    observer.observe(img)
    return () => observer.disconnect()
  }, [image])
  return measureImageSize(image.current)
}

export function layerPointerHandlers({
  drag,
  pan,
  zoom,
  clamp,
  resize,
  step,
}: {
  drag: RefObject<StageDrag>
  pan: Pan
  zoom: number
  clamp: (offsetX: number, offsetY: number) => void
  resize: (zoom: number) => void
  step: (delta: Direction) => void
}) {
  return {
    onPointerDown: (event: ReactPointerEvent<HTMLImageElement>) => {
      if (!event.isPrimary || event.button !== 0) return
      event.currentTarget.setPointerCapture(event.pointerId)
      drag.current = {
        startX: event.clientX,
        startY: event.clientY,
        left: pan.left,
        top: pan.top,
      }
    },
    onPointerMove: (event: ReactPointerEvent<HTMLImageElement>) => {
      const start = drag.current
      if (start && event.isPrimary && zoom > 1)
        clamp(start.left + event.clientX - start.startX, start.top + event.clientY - start.startY)
    },
    onPointerCancel: () => {
      drag.current = null
    },
    onPointerUp: (event: ReactPointerEvent<HTMLImageElement>) => {
      const start = drag.current
      if (!start || !event.isPrimary) return
      drag.current = null
      const deltaX = event.clientX - start.startX
      const deltaY = event.clientY - start.startY
      if (zoom === 1 && Math.abs(deltaX) > swipeThresholdPx && Math.abs(deltaX) > Math.abs(deltaY))
        step(deltaX < 0 ? 1 : -1)
      else if (Math.hypot(deltaX, deltaY) < tapSlopPx) resize(zoom === 1 ? 2 : 1)
    },
  }
}
