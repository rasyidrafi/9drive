import { Info, List, Grid2X2, Grid3X3, Star } from 'lucide-react'
import { fileOrderChoices } from '@/lib/file-pages'
import { SortPicker } from '@/modules/files/controls'
import type { RefObject } from 'react'
import { Skeleton } from '@/components/ui/skeleton'
import { ViewSwitch } from '@/components/ui/view-switch'
import type { UseGalleryFeedResult } from '@/lib/use-gallery-feed'

import { galleryTabs, type GalleryTab } from './gallery-tabs'

type GalleryToolsProps = {
  tab: GalleryTab; chooseTab: (tab: GalleryTab) => void; activeTabRef: RefObject<HTMLButtonElement | null>
  feed: UseGalleryFeedResult; slots: number
  options: { sort: string; changeSort: (value: string) => void; mode: string; setMode: (value: string) => void; metadata: boolean; toggleMetadata: () => void }
}

export function GalleryTools({ tab, chooseTab, activeTabRef, feed, slots, options }: GalleryToolsProps) {
  return (
    <div className="gallery-tools">
      <div className="gallery-tabs" role="group" aria-label="Gallery view">
        {galleryTabs.map((view) => (
          <button
            key={view}
            type="button"
            ref={view === tab ? activeTabRef : undefined}
            aria-pressed={view === tab}
            aria-current={view === tab ? 'page' : undefined}
            onClick={() => chooseTab(view)}
          >
            {view === 'Favorites' && <Star size={14} aria-hidden="true" className="gallery-tab-star" />}
            {view}
          </button>
        ))}
      </div>
      {(feed.files.length > 0 || (feed.loading && slots > 0)) && <GalleryOptions feed={feed} options={options} />}
    </div>
  )
}

function GalleryOptions({ feed, options }: Pick<GalleryToolsProps, 'feed' | 'options'>) {
  return <div className="gallery-options">
    <GalleryItemCount feed={feed} />
    <SortPicker label="Sort gallery" choices={fileOrderChoices} value={options.sort} onChange={options.changeSort} />
    {options.mode !== 'list' && <button type="button" className="gallery-sort" aria-label="Show metadata" title="Show metadata"
      aria-pressed={options.metadata} onClick={options.toggleMetadata}><Info size={18} /></button>}
    <ViewSwitch
      label="Gallery layout"
      value={options.mode}
      onChange={options.setMode}
      options={[
        { value: 'large', label: 'Large thumbnails', icon: Grid2X2 },
        { value: 'compact', label: 'Compact thumbnails', icon: Grid3X3 },
        { value: 'list', label: 'List with metadata', icon: List },
      ]}
    />
  </div>
}

function GalleryItemCount({ feed }: { feed: UseGalleryFeedResult }) {
  const { files, error } = feed
  if ((error ?? '') !== '') return null
  return (
    <span role="status">
      {feed.loading && !files.length
        ? <Skeleton variant="inline" label="Loading item count…" />
        : `${files.length.toLocaleString()} ${files.length === 1 ? 'item' : 'items'}${feed.hasMore ? '+' : ''}`}
    </span>
  )
}
