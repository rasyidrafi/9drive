import { useCallback, useDeferredValue, useMemo, useRef, useState } from 'react'
import { useSearchParams } from 'react-router'
import { PageHeader } from '@/components/drive/PageHeader'
import { UploadDropZone } from '@/components/drive/UploadDropZone'
import { GalleryActions } from '@/components/gallery/GalleryActions'
import { SearchField } from '@/components/ui/search-field'
import { galleryDateInfo, type GalleryFile } from '@/lib/gallery'
import { indexTimeline, type TimelineItem } from '@/lib/gallery-virtualization'
import { useGalleryFeed } from '@/lib/use-gallery-feed'
import { GalleryUnavailable } from '@/modules/gallery/gallery-empty'
import { useGalleryLoadingLayout } from '@/modules/gallery/gallery-loading-layout'
import { GallerySelectionBar, useGalleryPageSelection } from '@/modules/gallery/gallery-page-selection'
import { GalleryTimeline } from '@/modules/gallery/gallery-timeline'
import { galleryTabs, type GalleryTab } from '@/modules/gallery/gallery-tabs'
import { GalleryTools } from '@/modules/gallery/gallery-tools'
import './gallery.css'

const TAB_KIND = new Map<GalleryTab, 'photo' | 'video'>([['Photos', 'photo'], ['Videos', 'video']])
const timelineItemCache = new WeakMap<GalleryFile, TimelineItem>()

function useGalleryView() {
  const [params, setParams] = useSearchParams()
  const tab = galleryTabs.find(view => view.toLowerCase() === params.get('tab')) ?? (params.get('starred') === '1' ? 'Favorites' : 'All')
  const [compact, setCompact] = useState(false)
  const [oldest, setOldest] = useState(false)
  const [query, setQuery] = useState('')
  const [albumId, setAlbumId] = useState<string | undefined>(undefined)
  const term = useDeferredValue(query)

  const feed = useGalleryFeed({
    kind: TAB_KIND.get(tab) ?? 'all',
    order: oldest ? 'asc' : 'desc',
    'q': term,
    starred: tab === 'Favorites',
    albumId,
  })
  const { files } = feed
  const data = useMemo(() => indexTimeline(files, { dates: galleryDateInfo, cache: timelineItemCache }), [files])

  const layoutKey = term ? null : `gallery:${tab}:${oldest}:${albumId ?? ''}`
  const { slots, firstDay } = useGalleryLoadingLayout(layoutKey, { count: files.length, leadingDay: data.days[0]?.end, loading: feed.loading, error: feed.error })
  const selection = useGalleryPageSelection(data)
  const { clearSelection } = selection

  function chooseTab(next: GalleryTab) {
    if (next === tab) return
    clearSelection()
    const nextParams = new URLSearchParams(params)
    if (next === 'All') nextParams.delete('tab')
    else nextParams.set('tab', next.toLowerCase())
    nextParams.delete('starred')
    setParams(nextParams)
  }

  const handleAlbumChange = useCallback((id?: string) => {
    setAlbumId(id)
    clearSelection()
  }, [clearSelection])

  function toggleOrder() {
    setOldest((value) => !value)
    clearSelection()
  }

  return { tab, chooseTab, query, setQuery, term, oldest, toggleOrder, compact, setCompact, albumId, handleAlbumChange,
    feed, data, slots, firstDay, selection }
}

export function GalleryPage() {
  const view = useGalleryView()
  const { tab, chooseTab, query, setQuery, term, oldest, toggleOrder, compact, setCompact, albumId, handleAlbumChange,
    feed, data, slots, firstDay, selection } = view
  const mediaPicker = useRef<HTMLInputElement>(null)
  const activeTabRef = useRef<HTMLButtonElement>(null)
  const hasAlbum = (albumId ?? '') !== ''
  return (
    <div className="gallery">
      <PageHeader title="Gallery" actions={(
        <div className="gallery-search">
          <SearchField label="Filter gallery by filename or date" placeholder="Search gallery"
            clearLabel="Clear gallery filter" value={query} onChange={setQuery} />
        </div>
      )} />
      <UploadDropZone key={albumId} folderId={null} destination="My drive · Gallery" mediaPicker={mediaPicker}
        blocked={hasAlbum ? 'Choose All albums before uploading. Uploads go to My drive.' : undefined} />
      <GalleryActions selected={selection.selected} albumId={albumId} onAlbumChange={handleAlbumChange}
        onClear={selection.clearSelection} onRefresh={feed.reload} onMutation={feed.reconcile}>
        <GalleryTools tab={tab} chooseTab={chooseTab} activeTabRef={activeTabRef} feed={feed} slots={slots} oldest={oldest}
          toggleOrder={toggleOrder} compact={compact} setCompact={setCompact} />
        <GallerySelectionBar selectedIds={selection.selectedIds} atLimit={selection.atLimit} clearSelection={selection.clearSelection} />
        {feed.files.length ? <GalleryTimeline data={data} compact={compact} selectedIds={selection.selectedIds}
          atLimit={selection.atLimit} feed={feed} onToggle={selection.toggleSelection} onRange={selection.rangeSelection}
          fallbackFocus={activeTabRef} /> : <GalleryUnavailable tab={tab} term={term.trim()} hasAlbum={hasAlbum}
          loading={feed.loading} error={feed.error} reload={feed.reload} compact={compact} slots={slots} firstDay={firstDay}
          resetQuery={() => setQuery('')} clearAlbum={handleAlbumChange} browse={() => chooseTab('All')} upload={() => mediaPicker.current?.click()} />}
      </GalleryActions>
    </div>
  )
}
