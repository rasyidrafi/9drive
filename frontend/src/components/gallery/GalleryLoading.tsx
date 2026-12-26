import { useLayoutEffect, useRef, useState } from 'react'
import { PageHeader } from '@/components/drive/PageHeader'
import { Bone, LoadingRegion } from '@/components/ui/skeleton'
import { timelineDayGap, timelineHeaderGap, timelineMetrics } from '@/lib/gallery-virtualization'
import { galleryGeometry } from './gallery-geometry'
import './gallery-actions.css'
import '@/pages/gallery.css'

const MAX_PLACEHOLDER_ROWS = 3
const MAX_ALBUM_PLACEHOLDERS = 14
const COMPACT_NAME_BONE_HEIGHT = 10
const NAME_BONE_HEIGHT = 12
const ALL_TAB_BONE_WIDTH = 40
const PHOTOS_TAB_BONE_WIDTH = 48
const VIDEOS_TAB_BONE_WIDTH = 46
const FAVORITES_TAB_BONE_WIDTH = 76
const GALLERY_TAB_BONE_WIDTHS = [ALL_TAB_BONE_WIDTH, PHOTOS_TAB_BONE_WIDTH, VIDEOS_TAB_BONE_WIDTH, FAVORITES_TAB_BONE_WIDTH]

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

export function GalleryLoading() {
  return <div className="gallery">
    <PageHeader title="Gallery" actions={<span className="gallery-search" />} />
    <div className="gallery-workspace">
      <aside className="gallery-albums"><AlbumLoading count={3} /></aside>
      <div className="gallery-content">
        <LoadingRegion label="Loading gallery tools…" className="gallery-tools">
          <div className="gallery-tabs">{GALLERY_TAB_BONE_WIDTHS.map(width => <span className="flex h-[42px] items-center max-[760px]:h-[38px]" key={width}><Bone w={width} h={13} /></span>)}</div>
          <div className="gallery-options"><Bone w={48} h={12} /><Bone w={96} h={12} /><Bone w={74} h={34} /></div>
        </LoadingRegion>
        <GalleryGridLoading compact={false} count={8} firstDay={8} />
      </div>
    </div>
  </div>
}
