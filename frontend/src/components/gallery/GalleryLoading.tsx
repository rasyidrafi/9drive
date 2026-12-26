import { useLayoutEffect, useRef, useState } from 'react'
import { Bone, LoadingRegion } from '@/components/ui/skeleton'
import { timelineDayGap, timelineHeaderGap, timelineMetrics } from '@/lib/gallery-virtualization'
import { galleryGeometry } from './gallery-geometry'
import './gallery-actions.css'
import '@/pages/gallery.css'

const MAX_PLACEHOLDER_ROWS = 3
const MAX_ALBUM_PLACEHOLDERS = 14
const COMPACT_NAME_BONE_HEIGHT = 10
const NAME_BONE_HEIGHT = 12

function useLoadingMetrics(compact: boolean) {
  const canvas = useRef<HTMLDivElement>(null)
  const [metrics, setMetrics] = useState(() => timelineMetrics({ width: 0, viewportWidth: typeof window === 'undefined' ? 0 : window.innerWidth, compact }))
  useLayoutEffect(() => {
    const element = canvas.current
    if (!element) return
    const measure = () => setMetrics(timelineMetrics({ width: element.getBoundingClientRect().width, viewportWidth: window.innerWidth, compact }))
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    window.addEventListener('resize', measure)
    return () => { observer.disconnect(); window.removeEventListener('resize', measure) }
  }, [compact])
  return { canvas, metrics }
}

function GalleryDayLoading({ length, metrics, compact }: { length: number; metrics: ReturnType<typeof timelineMetrics>; compact: boolean }) {
  if (length <= 0) return null
  const nameHeight = compact ? COMPACT_NAME_BONE_HEIGHT : NAME_BONE_HEIGHT
  const slots = Array.from({ length }, (_slot, index) => ({ id: `tile-${index}`, nameWidth: index % 2 === 0 ? '75%' : '60%' }))
  return (
    <div style={{ paddingTop: timelineDayGap }}>
      <div className="flex items-center" style={{ height: metrics.headingHeight }}><Bone w={130} h={15} /></div>
      <div className="gallery-grid" style={{ position: 'static', marginTop: timelineHeaderGap, rowGap: metrics.rowGap }}>
        {slots.map(({ id, nameWidth }) => (
          <div key={id} className="gallery-item">
            <Bone className="gallery-tile" />
            <div className="flex items-center" style={{ height: metrics.nameHeight, marginTop: metrics.nameGap }}>
              <Bone w={nameWidth} h={nameHeight} />
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}

export function GalleryGridLoading({ compact, count, firstDay }: { compact: boolean; count: number; firstDay: number }) {
  const { canvas, metrics } = useLoadingMetrics(compact)
  const slots = Math.min(count, metrics.columns * MAX_PLACEHOLDER_ROWS)
  return <div ref={canvas} data-compact={compact}>
    <LoadingRegion label="Loading gallery…" style={galleryGeometry(metrics)}>
      <GalleryDayLoading length={Math.min(firstDay, slots)} metrics={metrics} compact={compact} />
      <GalleryDayLoading length={slots - firstDay} metrics={metrics} compact={compact} />
    </LoadingRegion>
  </div>
}

export function AlbumLoading({ count }: { count: number }) {
  const slots = Array.from({ length: Math.min(count, MAX_ALBUM_PLACEHOLDERS) }, (_slot, index) => `album-${index}`)
  return <LoadingRegion label="Loading albums…" className="album-skeleton">
    {slots.map(id => <div key={id}><Bone className="album-cover" /><Bone w="52%" h={12} /><Bone w={12} h={10} /></div>)}
  </LoadingRegion>
}
