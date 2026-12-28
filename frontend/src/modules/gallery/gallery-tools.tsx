import { Info, List, Grid2X2, Grid3X3, Star } from 'lucide-react'
import { fileOrderChoices } from '@/lib/file-pages'
import { SortPicker } from '@/modules/files/controls'
import type { RefObject } from 'react'
import { Skeleton } from '@/components/ui/skeleton'
import { Button } from '@/components/ui/button'
import { ViewSwitch } from '@/components/ui/view-switch'
import type { UseGalleryFeedResult } from '@/lib/use-gallery-feed'

import { galleryTabs, type GalleryTab } from './gallery-tabs'

type GalleryToolsProps = {
  tab: GalleryTab; chooseTab: (tab: GalleryTab) => void; activeTabRef: RefObject<HTMLButtonElement | null>
  feed: UseGalleryFeedResult & { total?: number }; slots: number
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
    {options.mode !== 'list' && <Button type="button" variant="ghost" size="icon" className="gallery-sort shrink-0" aria-label="Show metadata" title="Show metadata"
      aria-pressed={options.metadata} onClick={options.toggleMetadata}><Info size={18} /></Button>}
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

function GalleryItemCount({ feed }: { feed: UseGalleryFeedResult & { total?: number } }) {
  const { files, error } = feed
  const count = feed.total ?? files.length
  if ((error ?? '') !== '') return null
  return (
    <span role="status">
      {feed.loading && !files.length
        ? <Skeleton variant="inline" label="Loading item count…" />
        : `${count.toLocaleString()} ${count === 1 ? 'item' : 'items'}${feed.hasMore ? '+' : ''}`}
    </span>
  )
}
