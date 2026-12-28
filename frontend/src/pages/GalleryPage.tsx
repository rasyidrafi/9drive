import { useCallback, useMemo, useRef, useState } from 'react'
import { useSearchParams } from 'react-router'
import { UploadDropZone } from '@/components/drive/UploadDropZone'
import { GalleryActions } from '@/components/gallery/GalleryActions'
import { Button } from '@/components/ui/button'
import { galleryDateInfo, type GalleryFile } from '@/lib/gallery'
import { galleryOrder } from '@/lib/file-pages'
import { indexTimeline, type TimelineItem } from '@/lib/gallery-virtualization'
import { useNumberedGallery } from '@/lib/use-numbered-gallery'
import type { GalleryFeedOrder } from '@/lib/gallery-feed'
import { NumberedFilesPager, useRequiredNumberedFileLocation } from '@/modules/files/numbered-pagination'
import { GalleryUnavailable } from '@/modules/gallery/gallery-empty'
import { useGalleryLoadingLayout } from '@/modules/gallery/gallery-loading-layout'
import { GallerySelectionBar, useGalleryPageSelection } from '@/modules/gallery/gallery-page-selection'
import { GalleryTimeline } from '@/modules/gallery/gallery-timeline'
import { LinkedGalleryPhoto } from '@/modules/gallery/gallery-timeline-preview'
import { galleryTabs, type GalleryTab } from '@/modules/gallery/gallery-tabs'
import { GalleryTools } from '@/modules/gallery/gallery-tools'
import './gallery.css'

const TAB_KIND = new Map<GalleryTab, 'photo' | 'video'>([['Photos', 'photo'], ['Videos', 'video']])
const timelineItemCache = new WeakMap<GalleryFile, TimelineItem>()

function useGalleryLayout() {
  const [mode, setMode] = useState('large')
  const [metadata, setMetadata] = useState(() => {
    try { return typeof window !== 'undefined' && window.localStorage.getItem('gallery:metadata') === 'true' } catch { return false }
  })
  function toggleMetadata() {
    setMetadata(!metadata)
    try { localStorage.setItem('gallery:metadata', String(!metadata)) } catch { return }
  }
  return { mode, setMode, metadata, toggleMetadata }
}

function useGalleryTimelineData({ files, order, sort }: { files: GalleryFile[]; order: GalleryFeedOrder; sort: string }) {
  return useMemo(() => {
    const timeline = indexTimeline(files, { dates: galleryDateInfo, cache: timelineItemCache })
    if (order === 'asc' || order === 'desc' || !timeline.items.length) return timeline
    return { ...timeline, days: [{ day: 'unknown-date', label: sort, start: 0, end: timeline.items.length }] }
  }, [files, order, sort])
}

function useGalleryView() {
  const [params, setParams] = useSearchParams()
  const tab = galleryTabs.find(view => view.toLowerCase() === params.get('tab')) ?? (params.get('starred') === '1' ? 'Favorites' : 'All')
  const layout = useGalleryLayout()
  const numbered = useRequiredNumberedFileLocation()
  const sort = numbered.order
  const requestedPage = numbered.requestedPage
  const order = galleryOrder(sort)
  const [albumId, setAlbumId] = useState<string | undefined>(undefined)

  const feed = useNumberedGallery({
    kind: TAB_KIND.get(tab) ?? 'all',
    order,
    'q': '',
    starred: tab === 'Favorites',
    albumId,
  }, requestedPage)
  const data = useGalleryTimelineData({ files: feed.files, order, sort })

  const layoutKey = `gallery:${tab}:${order}:${albumId ?? ''}`
  const { slots, firstDay } = useGalleryLoadingLayout(layoutKey, { count: feed.files.length, leadingDay: data.days[0]?.end, loading: feed.loading, error: feed.error, matchesParams: feed.matchesParams })
  const selection = useGalleryPageSelection(data)
  const { clearSelection } = selection

  function chooseTab(next: GalleryTab) {
    if (next === tab) return
    clearSelection()
    const nextParams = new URLSearchParams(params)
    if (next === 'All') nextParams.delete('tab')
    else nextParams.set('tab', next.toLowerCase())
    nextParams.delete('starred')
    nextParams.delete('page')
    setParams(nextParams)
  }

  const handleAlbumChange = useCallback((id?: string) => {
    setAlbumId(id)
    clearSelection()
    setParams(current => { const next = new URLSearchParams(current); next.delete('page'); return next })
  }, [clearSelection, setParams])

  function changeSort(value: string) {
    numbered.setOrder(value)
    clearSelection()
  }

  return { tab, chooseTab, requestedPage, options: { ...layout, sort, changeSort }, compact: layout.mode === 'compact', albumId, handleAlbumChange,
    feed, data, slots, firstDay, selection }
}

export function GalleryPage() {
  const view = useGalleryView()
  const { tab, chooseTab, options, compact, albumId, handleAlbumChange,
    feed, data, slots, firstDay, selection, requestedPage } = view
  const mediaPicker = useRef<HTMLInputElement>(null)
  const activeTabRef = useRef<HTMLButtonElement>(null)
  const hasAlbum = (albumId ?? '') !== ''
  return (
    <div className="gallery" data-mode={options.mode} data-metadata={options.metadata} data-size-sort={['Largest first', 'Smallest first'].includes(options.sort)}>
      <LinkedGalleryPhoto feed={feed} />
      <h1 className="sr-only">Gallery</h1>
      <UploadDropZone key={albumId} folderId={null} destination="My drive · Gallery" mediaPicker={mediaPicker}
        blocked={hasAlbum ? 'Choose All albums before uploading. Uploads go to My drive.' : undefined} />
      <GalleryActions selected={selection.selected} albumId={albumId} onAlbumChange={handleAlbumChange}
        onClear={selection.clearSelection} onRefresh={feed.reload} onMutation={feed.reconcile}
        toolbar={<GalleryTools tab={tab} chooseTab={chooseTab} activeTabRef={activeTabRef} feed={feed} slots={slots} options={options} />}
        selectionSummary={<GallerySelectionBar selectedIds={selection.selectedIds} atLimit={selection.atLimit} clearSelection={selection.clearSelection} />}>
        {feed.files.length ? <GalleryTimeline data={data} compact={compact} list={options.mode === 'list'} selectedIds={selection.selectedIds}
          atLimit={selection.atLimit} feed={feed} onToggle={selection.toggleSelection} onRange={selection.rangeSelection}
          fallbackFocus={activeTabRef} /> : <GalleryUnavailable tab={tab} hasAlbum={hasAlbum}
          loading={feed.loading} error={feed.error} reload={feed.reload} compact={compact} slots={slots} firstDay={firstDay}
          clearAlbum={handleAlbumChange} browse={() => chooseTab('All')} upload={() => mediaPicker.current?.click()} />}
        {feed.error !== null && feed.files.length > 0 && <p role="alert" className="mt-4 text-sm text-danger">
          Could not refresh the gallery. <Button variant="outline" size="sm" onClick={feed.reload}>Retry</Button>
        </p>}
        {feed.error === null && <NumberedFilesPager requestedPage={requestedPage} page={feed.page} total={feed.total} pending={feed.loading}
          label="Gallery pages" clearParam="photo" onNavigate={() => { selection.clearSelection(); activeTabRef.current?.focus() }} />}
      </GalleryActions>
    </div>
  )
}
