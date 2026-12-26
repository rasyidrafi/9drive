import { Upload } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { EmptySkeleton } from '@/components/ui/skeleton'
import { GalleryGridLoading } from '@/components/gallery/GalleryLoading'
import type { GalleryTab } from './gallery-tabs'

function GalleryEmpty({ tab, term, hasAlbum, resetQuery, clearAlbum, browse, upload }: {
  tab: GalleryTab; term: string; hasAlbum: boolean; resetQuery: () => void; clearAlbum: () => void; browse: () => void; upload: () => void
}) {
  if (term) return <EmptyState illustration="search" title={`No matches for “${term}”`}
    description="Try a different filename or date."
    action={<Button type="button" onClick={resetQuery}>Clear filters</Button>} />
  if (hasAlbum) return <EmptyState illustration="gallery" title="No matching items in this album"
    description="Choose another album or browse your whole gallery."
    action={<Button type="button" onClick={() => clearAlbum()}>Show all albums</Button>} />
  if (tab === 'Favorites') return <EmptyState illustration="starred" title="No favorites yet"
    description="Star a photo or video to keep it here."
    action={<Button type="button" onClick={browse}>Browse gallery</Button>} />
  return <EmptyState illustration="gallery" title={tab === 'All' ? 'No photos or videos yet' : `No ${tab.toLowerCase()} yet`}
    description="Photos and videos you upload to My drive will appear here."
    action={<Button type="button" onClick={upload}><Upload aria-hidden="true" />Upload media</Button>} />
}

type GalleryUnavailableProps = Parameters<typeof GalleryEmpty>[0] & {
  loading: boolean; error: string | null; reload: () => void; compact: boolean; slots: number; firstDay: number
}

export function GalleryUnavailable({ loading, error, reload, compact, slots, firstDay, ...empty }: GalleryUnavailableProps) {
  if (loading) return slots ? <GalleryGridLoading compact={compact} count={slots} firstDay={firstDay} /> : <EmptySkeleton label="Loading gallery…" />
  if ((error ?? '') !== '') return <div className="gallery-message" role="alert">
    <p>{error}</p>
    <Button type="button" variant="outline" onClick={reload}>Try again</Button>
  </div>
  return <GalleryEmpty {...empty} />
}
