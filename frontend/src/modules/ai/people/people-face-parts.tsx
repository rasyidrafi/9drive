import { Eye } from 'lucide-react'
import { shifted } from '@/lib/collection-selection'
import { useFacePress } from './face-press'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { cn } from '@/lib/utils'
import { faceDateLabel, type Face, type Person, type Run } from './api'
import { FaceControls } from './controls'
import { PeopleGridLoading, peopleGrid } from './loading'
import type { PeopleCollections, PeopleInteractions } from './people-collections'
import { faceStateText, plural } from './people-format'
import type { FaceActionContext, MainView } from './people-types'
import { Pager, PeopleSection } from './people-view-parts'
import Thumbnail from './thumbnail'
import { ProfileBadges } from './profile-labels'

const FACE_VIEW_LABEL = new Map<MainView, string>([
  ['people', 'People'], ['review', 'Review faces'], ['unassigned', 'Unassigned faces'], ['ignored', 'Ignored faces'],
])
const EMPTY_PEOPLE_COPY = { title: 'No people yet', description: 'People appear here when faces are grouped.' }
const EMPTY_FACE_COPY = new Map<MainView, { title: string; description: string }>([
  ['people', EMPTY_PEOPLE_COPY],
  ['review', { title: 'Nothing to review', description: 'Faces that need your review will appear here.' }],
  ['unassigned', { title: 'No unassigned faces', description: 'Faces without a group will appear here.' }],
  ['ignored', { title: 'No ignored faces', description: 'Faces you ignore will appear here.' }],
])
const IGNORED_FACE_DESCRIPTION = 'These faces are excluded from automatic grouping and matching. Restore them to make them eligible again.'

function faceViewLabel(view: MainView) {
  return FACE_VIEW_LABEL.get(view) ?? 'People'
}

function selectedCluster(person: Person, faces: Face[]): Person | null {
  const first = faces.at(0)
  const clusterId = first?.personId
  if (first === undefined || clusterId == null || !person.clusterIds.includes(clusterId)) return null
  if (!faces.every(face => face.personId === clusterId && face.profileId === first.profileId)) return null
  return { ...person, kind: 'cluster', id: clusterId, clusterIds: [clusterId], profileIds: [first.profileId] }
}

function allFacesSelected(faces: Face[], selectedIds: ReadonlySet<string>) {
  return faces.length > 0 && faces.every(face => selectedIds.has(face.id))
}

function faceSelectionContext({ context, person, frameMode }: {
  context: FaceActionContext | undefined; person: Person | null; frameMode: boolean
}): FaceActionContext {
  if (context !== undefined) return context
  return person !== null || frameMode ? 'person' : 'unassigned'
}

function canEditSelection({ person, owner, context }: { person: Person | null; owner: Person | null; context: FaceActionContext }) {
  return owner !== null || (person === null && context !== 'person')
}

export function FaceSelectionBar({ data, person, context, run, busy, controlsBusy }: {
  data: PeopleCollections; person: Person | null; context?: FaceActionContext; run: Run; busy: boolean; controlsBusy: boolean
}) {
  const { chosenFaces } = data.derived
  const { faces } = data.faces
  const allSelected = allFacesSelected(faces, data.selection.selectedIds)
  const owner = person === null ? null : selectedCluster(person, chosenFaces)
  const actionContext = faceSelectionContext({ context, person, frameMode: data.nav.frameMode })
  const selectionLabel = actionContext === 'ignored' ? `${plural(chosenFaces.length, 'face')} selected` : `${chosenFaces.length} selected`
  return (
    <div className="folio-selection people-face-selection" aria-label={actionContext === 'person' ? 'Face frame selection' : 'Face selection'}>
      <label><input type="checkbox" checked={allSelected} disabled={controlsBusy || faces.length === 0}
        ref={node => { if (node) node.indeterminate = !allSelected && chosenFaces.length > 0 }}
        onChange={() => data.selection.setSelectedIds(allSelected ? new Set() : new Set(faces.map(face => face.id)))} /> Select all</label>
      {chosenFaces.length > 0 && <>
        <span aria-live="polite">{selectionLabel}</span>
        {canEditSelection({ person, owner, context: actionContext }) ? <FaceControls context={actionContext} compact faces={chosenFaces} person={owner} run={run} busy={controlsBusy} /> :
          <span role="status">Select faces from one model group to make changes.</span>}
        <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={data.selection.clearSelection}>Clear</Button>
      </>}
    </div>
  )
}

function FaceViewSelection({ data, view, run, busy, controlsBusy }: {
  data: PeopleCollections; view: MainView; run: Run; busy: boolean; controlsBusy: boolean
}) {
  const chosenFaces = data.derived.chosenFaces
  if (chosenFaces.length === 0) return null
  const first = chosenFaces.at(0)
  const suffix = view === 'review' && chosenFaces.length === 1 && first !== undefined ? ` — ${faceStateText(first)}` : ''
  return (
    <section aria-label="Selected face actions" className="mb-5 rounded-xl border border-line bg-surface p-4">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm font-semibold" aria-live="polite">{plural(chosenFaces.length, 'face')} selected{suffix}</p>
        <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={data.selection.clearSelection}>Clear selection</Button>
      </div>
      <FaceControls context="review" faces={chosenFaces} person={null} run={run} busy={controlsBusy} />
    </section>
  )
}

function FaceCard({ face, selected, selecting, onSelectFace, onToggleFace, onOpenPhoto }: {
  selecting: boolean
  face: Face; selected: boolean; onSelectFace: (face: Face) => void; onToggleFace: (faceId: string, shift?: boolean) => void; onOpenPhoto: (fileId: string) => void
}) {
  const stateText = faceStateText(face)
  const press = useFacePress(face, { onSelectFace, onToggleFace })
  const dateLabel = faceDateLabel(face.date)
  const photoLabel = dateLabel === null ? 'View full photo' : `View full photo from ${dateLabel}`
  return (
    <article data-selected={selected || undefined} className={cn('relative min-w-0 rounded-xl', selected && 'bg-selected')}>
      <span className={cn('block overflow-hidden rounded-xl', selected && 'ring-2 ring-accent ring-offset-2 ring-offset-paper')}>
        <button type="button" data-face={face.id} data-photo={selecting ? undefined : face.fileId} aria-pressed={selecting ? selected : undefined}
          aria-label={selecting ? `Toggle face — ${stateText}` : photoLabel}
          className="block w-full text-left" {...press}>
          <span className="block aspect-square"><Thumbnail id={face.id} alt="" ignored={face.ignored === true} className="size-full" /></span>
        </button>
      </span>
      <input type="checkbox" checked={selected} aria-label={`Select face — ${stateText}`}
        className="absolute top-2 left-2 size-4 accent-primary" onChange={event => onToggleFace(face.id, shifted(event))} />
      {selecting && <button type="button" data-photo={face.fileId}
        className="absolute top-2 right-2 inline-flex items-center gap-1 rounded-md bg-black/65 px-2 py-1 text-xs text-white"
        aria-label={photoLabel} onClick={() => onOpenPhoto(face.fileId)}>
        <Eye size={13} aria-hidden="true" /> Photo
      </button>}
      <p className="mt-2 truncate text-sm font-semibold text-ink" title={stateText}>{stateText}</p>
      <ProfileBadges profileIds={[face.profileId]} />
      {dateLabel !== null && <p className="text-xs text-dim"><time dateTime={face.date}>{dateLabel}</time></p>}
    </article>
  )
}

function FaceCards({ faces, selectedIds, view, onSelectFace, onToggleFace, onOpenPhoto }: {
  faces: Face[]
  selectedIds: ReadonlySet<string>
  view: MainView
  onSelectFace: (face: Face) => void
  onToggleFace: (faceId: string, shift?: boolean) => void
  onOpenPhoto: (fileId: string) => void
}) {
  const label = view === 'review' ? 'Faces awaiting review' : faceViewLabel(view)
  return (
    <div className={peopleGrid} aria-label={label}>
      {faces.map((face) => (
        <FaceCard key={face.id} face={face} selecting={selectedIds.size > 0} selected={selectedIds.has(face.id)} onSelectFace={onSelectFace}
          onToggleFace={onToggleFace} onOpenPhoto={onOpenPhoto} />
      ))}
    </div>
  )
}

function FacesGridResult({ data, onSelectFace }: { data: PeopleCollections; onSelectFace: (face: Face) => void }) {
  const { faces, selection, viewer, nav } = data
  const view = nav.view
  if (faces.loading && faces.faces.length === 0) return <PeopleGridLoading kind="faces" />
  if (faces.error && faces.faces.length === 0) {
    return (
      <div role="alert" className="grid justify-items-center gap-3 py-14 text-center">
        <p className="text-sm text-danger">Couldn’t load faces right now.</p>
        <Button type="button" variant="outline" size="sm" onClick={faces.refresh}>Try again</Button>
      </div>
    )
  }
  if (faces.faces.length === 0) {
    const empty = EMPTY_FACE_COPY.get(view) ?? EMPTY_PEOPLE_COPY
    return <EmptyState illustration="people" title={empty.title} description={empty.description} />
  }
  return (
    <>
      {faces.error && <p role="alert" className="mb-4 text-sm text-danger">Couldn’t refresh faces. Showing the last loaded faces.</p>}
      <FaceCards faces={faces.faces} selectedIds={selection.selectedIds} view={view} onSelectFace={onSelectFace}
        onToggleFace={selection.toggleFace} onOpenPhoto={viewer.openPhoto} />
    </>
  )
}

function FaceViewDescription({ view }: { view: MainView }) {
  if (view !== 'ignored') return null
  return <p className="max-w-prose text-sm text-dim">{IGNORED_FACE_DESCRIPTION}</p>
}

function FaceViewSelectionControls({ data, view, run, busy, controlsBusy }: {
  data: PeopleCollections; view: MainView; run: Run; busy: boolean; controlsBusy: boolean
}) {
  if (view === 'unassigned' || view === 'ignored')
    return <FaceSelectionBar data={data} person={null} context={view} run={run} busy={busy} controlsBusy={controlsBusy} />
  return <FaceViewSelection data={data} view={view} run={run} busy={busy} controlsBusy={controlsBusy} />
}

function hideEmptyReviewFaces({ nav, faces, status }: PeopleCollections) {
  if (nav.view !== 'review' || nav.profileId !== undefined || faces.faces.length > 0 || faces.error || faces.loading) return false
  return status.loading || status.error || (status.status !== null && status.status.review > 0)
}

function FaceViewSection({ data, interactions, busy, controlsBusy, run, onSelectFace }: {
  data: PeopleCollections; interactions: PeopleInteractions; busy: boolean; controlsBusy: boolean
  run: Run; onSelectFace: (face: Face) => void
}) {
  const { nav, faces } = data
  const view = nav.view
  if (hideEmptyReviewFaces(data)) return null
  return (
    <>
      <h2 className="sr-only">{faceViewLabel(view)}</h2>
      <FaceViewDescription view={view} />
      <FaceViewSelectionControls data={data} view={view} run={run} busy={busy} controlsBusy={controlsBusy} />
      <FacesGridResult data={data} onSelectFace={onSelectFace} />
      {faces.total > 0 && (
        <Pager label={faceViewLabel(view)} offset={faces.offset} total={faces.total}
          loading={faces.loading} busy={busy} onChange={interactions.changeFacesOffset} />
      )}
    </>
  )
}

export function PeopleViewContent({ data, interactions, busy, controlsBusy, run, onSelectFace }: {
  data: PeopleCollections; interactions: PeopleInteractions; busy: boolean; controlsBusy: boolean
  run: Run; onSelectFace: (face: Face) => void
}) {
  if (data.nav.view === 'people') return <PeopleSection data={data} interactions={interactions} busy={busy} />
  return <FaceViewSection data={data} interactions={interactions} busy={busy} controlsBusy={controlsBusy} run={run} onSelectFace={onSelectFace} />
}
