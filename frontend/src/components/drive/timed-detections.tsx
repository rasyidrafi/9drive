import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from 'react'
import { boxColor, type DetailBox } from '@/lib/detail-box'
import './timed-detections.css'

export type TimedBox = DetailBox & { timestampMs: number; isFace: boolean }
type Seek = { timestampMs: number; id: number; selected?: TimedBox; isolate?: boolean }
type DetectionState = {
  playable: boolean
  video: boolean
  markers: TimedBox[]
  enabled: boolean
  seek: Seek | null
  show: (box: TimedBox, options?: { isolate: boolean }) => void
  setMarkers: (boxes: TimedBox[]) => void
  setEnabled: (value: boolean) => void
}

const TimedContext = createContext<DetectionState>({
  playable: false, video: false, markers: [], enabled: false, seek: null,
  show: () => undefined, setMarkers: () => undefined, setEnabled: () => undefined,
})

export function useTimedDetections() {
  return useContext(TimedContext)
}

export function TimedDetectionsProvider({ children, playable, video, initialTimestampMs }: {
  children: ReactNode; playable: boolean; video: boolean; initialTimestampMs?: number
}) {
  const [markers, updateMarkers] = useState<TimedBox[]>([])
  const [seek, setSeek] = useState<Seek | null>(() =>
    initialTimestampMs !== undefined && Number.isFinite(initialTimestampMs) && initialTimestampMs >= 0
      ? { timestampMs: initialTimestampMs, id: 1 } : null)
  const [enabled, setEnabled] = useState(true)
  const setMarkers = useCallback((boxes: TimedBox[]) => {
    updateMarkers(video ? boxes.filter(box => box.isFace) : boxes)
  }, [video])
  const show = useCallback((box: TimedBox, options?: { isolate: boolean }) => {
    if (!playable || (video && !box.isFace)) return
    setEnabled(true)
    setSeek(previous => ({ timestampMs: box.timestampMs, id: (previous?.id ?? 0) + 1, selected: box, isolate: options?.isolate }))
  }, [playable, video])
  const value = useMemo(() => ({ playable, video, markers, seek, enabled, show, setMarkers, setEnabled }),
    [playable, video, markers, seek, enabled, show, setMarkers])
  return <TimedContext.Provider value={value}>{children}</TimedContext.Provider>
}

const percent = 100
const colorFor = (box: TimedBox) => boxColor(box.isFace ? 0 : 1)

export function DetectionMarkers({ durationMs, currentMs }: { durationMs: number; currentMs?: number }) {
  const { markers, show, seek } = useTimedDetections()
  if (!markers.length || !Number.isFinite(durationMs) || durationMs <= 0) return null
  const points = new Map<string, TimedBox>()
  for (const marker of markers) {
    if (marker.timestampMs >= durationMs) continue
    points.set(`${marker.timestampMs}:${marker.isFace}`, marker)
  }
  return <div data-testid="detection-markers" className="folio-detection-markers">
    {[...points].map(([key, marker]) => <button key={key} type="button"
      className="folio-detection-marker"
      data-paired={points.has(`${marker.timestampMs}:${!marker.isFace}`) ? (marker.isFace ? 'top' : 'bottom') : undefined}
      aria-current={currentMs === marker.timestampMs && seek?.timestampMs === currentMs && seek.selected?.isFace === marker.isFace ? 'true' : undefined}
      style={{ left: `${percent * marker.timestampMs / durationMs}%`, backgroundColor: colorFor(marker) }}
      aria-label={`Show ${marker.isFace ? 'face' : 'object'} at ${marker.timestampMs} ms`}
      onPointerDownCapture={event => event.stopPropagation()}
      onClick={event => {
        event.stopPropagation()
        show(marker)
        if (event.detail > 0) event.currentTarget.closest<HTMLElement>('.video-skin')?.focus({ preventScroll: true })
      }} />)}
  </div>
}

function sameDetection(left: TimedBox, right: TimedBox) {
  return left.label === right.label && left.isFace === right.isFace && left.timestampMs === right.timestampMs &&
    left.box.every((value, index) => value === right.box.at(index))
}

export function TimedOverlay({ timestampMs }: { timestampMs: number }) {
  const { markers, enabled, seek } = useTimedDetections()
  if (!enabled) return null
  const selected = seek?.selected
  const matches = markers.filter(marker => marker.timestampMs === timestampMs)
  const visible = seek?.isolate === true && selected !== undefined
    ? matches.filter(marker => sameDetection(selected, marker)).slice(0, 1)
    : matches
  if (!visible.length) return null
  const occurrences = new Map<string, number>()
  return <div data-testid="timed-overlay" className="pointer-events-none absolute inset-0 overflow-hidden" aria-hidden="true">
    {visible.map(marker => {
      const [left, top, right, bottom] = marker.box
      const selected = seek?.selected && sameDetection(seek.selected, marker)
      const color = colorFor(marker)
      const identity = JSON.stringify([marker.label, marker.box, marker.score, marker.isFace])
      const occurrence = (occurrences.get(identity) ?? 0) + 1
      occurrences.set(identity, occurrence)
      return <div key={`${identity}:${occurrence}`}
        className="absolute border-2" style={{ left: `${left * percent}%`, top: `${top * percent}%`,
          width: `${(right - left) * percent}%`, height: `${(bottom - top) * percent}%`, borderColor: color,
          boxShadow: selected ? `0 0 0 2px ${color}, 0 0 0 4px #0008` : '0 0 0 1px #0008' }}>
        <span className="absolute left-0 top-0 max-w-full truncate px-1 text-xs font-semibold text-black" style={{ backgroundColor: color }}>{marker.label}</span>
      </div>
    })}
  </div>
}
