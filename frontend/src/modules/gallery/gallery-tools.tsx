import { ArrowDownWideNarrow, ArrowUpWideNarrow, Grid2X2, Grid3X3, Star } from 'lucide-react'
import type { RefObject } from 'react'
import { Skeleton } from '@/components/ui/skeleton'
import { ViewSwitch } from '@/components/ui/view-switch'
import type { UseGalleryFeedResult } from '@/lib/use-gallery-feed'

import { galleryTabs, type GalleryTab } from './gallery-tabs'

type GalleryToolsProps = {
  tab: GalleryTab; chooseTab: (tab: GalleryTab) => void; activeTabRef: RefObject<HTMLButtonElement | null>
  feed: UseGalleryFeedResult; slots: number; oldest: boolean; toggleOrder: () => void
  compact: boolean; setCompact: (compact: boolean) => void
}

export function GalleryTools({ tab, chooseTab, activeTabRef, feed, slots, oldest, toggleOrder, compact, setCompact }: GalleryToolsProps) {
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
      {(feed.files.length > 0 || (feed.loading && slots > 0)) && <GalleryOptions feed={feed} oldest={oldest}
        toggleOrder={toggleOrder} compact={compact} setCompact={setCompact} />}
    </div>
  )
}

function GalleryOptions({ feed, oldest, toggleOrder, compact, setCompact }: Pick<GalleryToolsProps, 'feed' | 'oldest' | 'toggleOrder' | 'compact' | 'setCompact'>) {
  return <div className="gallery-options">
    <GalleryItemCount feed={feed} />
    <button
      type="button"
      className="gallery-sort"
      title="Sort by gallery date"
      aria-pressed={oldest}
      onClick={toggleOrder}
    >
      {oldest ? <ArrowUpWideNarrow size={15} aria-hidden="true" /> : <ArrowDownWideNarrow size={15} aria-hidden="true" />}
      {oldest ? 'Oldest first' : 'Newest first'}
    </button>
    <ViewSwitch
      label="Grid density"
      value={compact ? 'compact' : 'large'}
      onChange={(value) => setCompact(value === 'compact')}
      options={[
        { value: 'large', label: 'Large thumbnails', icon: Grid2X2 },
        { value: 'compact', label: 'Compact thumbnails', icon: Grid3X3 },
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
