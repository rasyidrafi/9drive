import { MediaViewer } from '@/components/drive/MediaViewer'
import { galleryDateInfo } from '@/lib/gallery'
import { useStarredFiles } from '@/lib/use-starred-files'
import { AlbumCoverButton } from './album-grid'
import type { Person, Run } from './api'
import type { PeopleCollections } from './people-collections'
import { useAlbumViewer, type AlbumPage } from './use-album-viewer'

export function AlbumViewer({ data, person, run, busy }: {
  data: PeopleCollections; person: Person; run: Run; busy: boolean
}) {
  const initial = data.faces.data ?? data.faces.previous
  if (!data.allowed || initial === null || data.viewer.viewerFileId === null) return null
  return <AlbumViewerSession data={data} person={person} run={run} busy={busy}
    initial={{ offset: data.faces.offset, data: initial }} fileId={data.viewer.viewerFileId} />
}

function AlbumViewerSession({ data, person, run, busy, initial, fileId }: {
  data: PeopleCollections; person: Person; run: Run; busy: boolean; initial: AlbumPage; fileId: string
}) {
  const state = useAlbumViewer({ data, initial, fileId })
  const stars = useStarredFiles()
  if (state.refreshing) return <p role="status">Refreshing preview…</p>
  if (!state.page.valid || !state.current) return <div role="alert">
    This preview cannot be located. Refresh the album and try again.
    <button type="button" onClick={data.viewer.closePhoto}>Close preview</button>
  </div>
  return <AlbumViewerReady data={data} person={person} run={run} busy={busy} state={state} stars={stars} current={state.current} />
}

type AlbumState = ReturnType<typeof useAlbumViewer>
type Stars = ReturnType<typeof useStarredFiles>

function AlbumViewerReady({ data, person, run, busy, state, stars, current }: {
  data: PeopleCollections; person: Person; run: Run; busy: boolean; state: AlbumState; stars: Stars; current: NonNullable<AlbumState['current']>
}) {
  const date = galleryDateInfo(current)
  return <MediaViewer index={state.index} count={data.nav.frameMode ? person.photoCount : state.page.data.total}
    fileAt={position => state.availableAt(position) ?? current} availableAt={state.availableAt}
    initialTimestampMs={state.openedFrame?.fileId === current.id ? state.openedFrame.timestampMs ?? undefined : undefined}
    caption={`${date.source === 'captured' ? 'Taken' : 'Added'} ${date.label}`}
    select={state.select} close={() => data.viewer.closePhotoAt(current.id)}
    starred={stars.stars?.has(current.id)} onStar={() => stars.toggleStar(current.id)}
    asyncNavigation hideInfo toolbarAction={<AlbumViewerTools state={state} person={person} run={run} busy={busy} fileId={current.id} />} />
}

function AlbumViewerTools({ state, person, run, busy, fileId }: {
  state: AlbumState; person: Person; run: Run; busy: boolean; fileId: string
}) {
  return <>
    {(state.pending || state.error) && <span role={state.error ? 'alert' : 'status'}>{state.error || 'Loading…'}</span>}
    <AlbumCoverButton key={fileId} faces={state.currentFaces} person={person} run={run} busy={busy || state.pending} iconOnly />
  </>
}
