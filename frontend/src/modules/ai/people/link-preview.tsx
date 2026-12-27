import { Button } from '@/components/ui/button'
import type { Person } from './api'
import type { useLinkPreview } from './link-preview-state'
import { ProfileBadges } from './profile-labels'
import Thumbnail from './thumbnail'

export type LinkPreviewAlbum = Pick<Person, 'id' | 'name' | 'coverId' | 'profileIds'>

function LinkPreviewAlbumCard({ heading, album }: { heading: string; album: LinkPreviewAlbum }) {
  return <div className="flex min-w-0 gap-2 text-sm">
    {album.coverId === null ? <span className="grid size-12 shrink-0 place-items-center rounded-md bg-inset text-center text-xs text-dim">No cover</span> :
      <Thumbnail id={album.coverId} alt={`${heading} cover`} className="size-12 shrink-0 rounded-md object-cover" />}
    <div className="min-w-0">
      <p className="font-semibold">{heading}</p>
      <p className="break-words">{album.name ?? 'Unnamed person'}</p>
      {album.profileIds.length === 0 ? <p className="text-xs text-dim">No model group</p> : <ProfileBadges profileIds={album.profileIds} />}
    </div>
  </div>
}

function LinkPreviewCounts({ state }: { state: ReturnType<typeof useLinkPreview> }) {
  const { result } = state
  if (result === null) return <p role="status" className="text-sm text-dim">Calculating link impact…</p>
  if (result.state === 'stale') return <p role="status" className="text-sm text-danger">People changed. Close this dialog and refresh before linking.</p>
  if (result.state !== 'ready') return <div role="status" className="flex flex-wrap items-center gap-2 text-sm text-danger">
    Couldn’t calculate link impact.<Button type="button" size="sm" variant="outline" onClick={state.retry}>Retry preview</Button>
  </div>
  const { sourceFiles, targetFiles, overlap, uniqueFiles, conflict } = result.preview
  const counts = [['Files in this group', sourceFiles], ['Files in destination', targetFiles], ['Files in both', overlap], ['Unique files after linking', uniqueFiles]] as const
  return <div className="grid gap-2 text-sm" aria-live="polite">
    <dl className="grid grid-cols-2 gap-2">
      {counts.map(([label, count]) => <div key={label}><dt className="text-dim">{label}</dt><dd className="font-semibold tabular-nums">{count.toLocaleString()}</dd></div>)}
    </dl>
    {conflict ? <p role="alert" className="text-danger">This link conflicts with existing People decisions. Choose a different destination.</p> :
      <p className="text-dim">No conflicts found. Model groups and their review decisions remain separate.</p>}
  </div>
}

export function LinkPreviewPanel({ source, target, state }: { source: LinkPreviewAlbum; target: LinkPreviewAlbum; state: ReturnType<typeof useLinkPreview> }) {
  return <section aria-label="Link impact" className="grid gap-3 rounded-md border border-line p-3">
    <div className="grid grid-cols-2 gap-2">
      <LinkPreviewAlbumCard heading="Source group" album={source} />
      <LinkPreviewAlbumCard heading="Destination" album={target} />
    </div>
    <LinkPreviewCounts state={state} />
  </section>
}
