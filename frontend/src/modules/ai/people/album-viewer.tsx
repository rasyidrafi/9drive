import { MediaViewer } from '@/components/drive/MediaViewer'
import { galleryDateInfo } from '@/lib/gallery'
import { useStarredFiles } from '@/lib/use-starred-files'
import type { Person } from './api'
import type { PeopleCollections } from './people-collections'
import { useAlbumViewer, type AlbumPage } from './use-album-viewer'

export function AlbumViewer({ data, person }: {
  data: PeopleCollections; person: Person
}) {
  const initial = data.faces.data ?? data.faces.previous
  if (!data.allowed || initial === null || data.viewer.viewerFileId === null) return null
  return <AlbumViewerSession data={data} person={person}
    initial={{ offset: data.faces.offset, data: initial }} fileId={data.viewer.viewerFileId} />
}

function AlbumViewerSession({ data, person, initial, fileId }: {
  data: PeopleCollections; person: Person; initial: AlbumPage; fileId: string
}) {
  const state = useAlbumViewer({ data, initial, fileId })
  const stars = useStarredFiles()
  if (state.refreshing) return <p role="status">Refreshing preview…</p>
  if (!state.page.valid || !state.current) return <div role="alert">
    This preview cannot be located. Refresh the album and try again.
    <button type="button" onClick={data.viewer.closePhoto}>Close preview</button>
  </div>
  return <AlbumViewerReady data={data} person={person} state={state} stars={stars} current={state.current} />
}

type AlbumState = ReturnType<typeof useAlbumViewer>
type Stars = ReturnType<typeof useStarredFiles>

function AlbumViewerReady({ data, person, state, stars, current }: {
  data: PeopleCollections; person: Person; state: AlbumState; stars: Stars; current: NonNullable<AlbumState['current']>
}) {
  const date = galleryDateInfo(current)
  return <MediaViewer index={state.index} count={data.nav.frameMode ? person.photoCount : state.page.data.total}
    fileAt={position => state.availableAt(position) ?? current} availableAt={state.availableAt}
    initialTimestampMs={state.openedFrame?.fileId === current.id ? state.openedFrame.timestampMs ?? undefined : undefined}
    caption={`${date.source === 'captured' ? 'Taken' : 'Added'} ${date.label}`}
    select={state.select} close={() => data.viewer.closePhotoAt(current.id)}
    starred={stars.stars?.has(current.id)} onStar={() => stars.toggleStar(current.id)}
    asyncNavigation toolbarAction={<AlbumNavigationStatus pending={state.pending} error={state.error} />} />
}

function AlbumNavigationStatus({ pending, error }: { pending: boolean; error: string }) {
  if (error !== '') return <span role="alert">{error}</span>
  return pending ? <span role="status">Loading…</span> : null
}
