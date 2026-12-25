import { useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import { PageHeader } from '@/components/drive/PageHeader'
import { Bone, LoadingRegion } from '@/components/ui/skeleton'
import { timelineDayGap, timelineHeaderGap, timelineMetrics } from '@/lib/gallery-virtualization'
import './gallery-actions.css'
import '@/pages/gallery.css'

export function galleryGeometry(metrics: ReturnType<typeof timelineMetrics>) {
  return {
    '--gallery-columns': metrics.columns,
    '--gallery-column-gap': `${metrics.columnGap}px`,
    '--gallery-tile-height': `${metrics.tileHeight}px`,
    '--gallery-name-height': `${metrics.nameHeight}px`,
    '--gallery-name-gap': `${metrics.nameGap}px`,
    '--gallery-heading-height': `${metrics.headingHeight}px`,
  } as CSSProperties
}

export function GalleryGridLoading({ compact, count, firstDay }: { compact: boolean; count: number; firstDay: number }) {
  const canvas = useRef<HTMLDivElement>(null)
  const [metrics, setMetrics] = useState(() => timelineMetrics(0, window.innerWidth, compact))
  useLayoutEffect(() => {
    const element = canvas.current!
    const measure = () => setMetrics(timelineMetrics(element.getBoundingClientRect().width, window.innerWidth, compact))
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    window.addEventListener('resize', measure)
    return () => { observer.disconnect(); window.removeEventListener('resize', measure) }
  }, [compact])
  const slots = Math.min(count, metrics.columns * 3)
  return <div ref={canvas} data-compact={compact}>
    <LoadingRegion label="Loading gallery…" style={galleryGeometry(metrics)}>
      {[Math.min(firstDay, slots), slots - firstDay].map((length, day) => length > 0 && (
        <div key={day} style={{ paddingTop: timelineDayGap }}>
          <div className="flex items-center" style={{ height: metrics.headingHeight }}><Bone w={130} h={15} /></div>
          <div className="gallery-grid" style={{ position: 'static', marginTop: timelineHeaderGap, rowGap: metrics.rowGap }}>
            {Array.from({ length }, (_, index) => <div key={index} className="gallery-item">
              <Bone className="gallery-tile" />
              <div className="flex items-center" style={{ height: metrics.nameHeight, marginTop: metrics.nameGap }}>
                <Bone w={index % 2 ? '60%' : '75%'} h={compact ? 10 : 12} />
              </div>
            </div>)}
          </div>
        </div>
      ))}
    </LoadingRegion>
  </div>
}

export function AlbumLoading({ count }: { count: number }) {
  return <LoadingRegion label="Loading albums…" className="album-skeleton">
    {Array.from({ length: Math.min(count, 14) }, (_, i) => <div key={i}><Bone className="album-cover" /><Bone w="52%" h={12} /><Bone w={12} h={10} /></div>)}
  </LoadingRegion>
}

export function GalleryLoading() {
  return <div className="gallery">
    <PageHeader title="Gallery" actions={<span className="gallery-search" />} />
    <div className="gallery-workspace">
      <aside className="gallery-albums"><AlbumLoading count={3} /></aside>
      <div className="gallery-content">
        <LoadingRegion label="Loading gallery tools…" className="gallery-tools">
          <div className="gallery-tabs">{[40, 48, 46, 76].map(w => <span className="flex h-[42px] items-center max-[760px]:h-[38px]" key={w}><Bone w={w} h={13} /></span>)}</div>
          <div className="gallery-options"><Bone w={48} h={12} /><Bone w={96} h={12} /><Bone w={74} h={34} /></div>
        </LoadingRegion>
        <GalleryGridLoading compact={false} count={8} firstDay={8} />
      </div>
    </div>
  </div>
}
