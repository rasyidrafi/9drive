import { useId } from 'react'
import { ChevronLeft, ChevronRight, Expand, EyeOff, UserRound } from 'lucide-react'
import { shifted } from '@/lib/collection-selection'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { cn } from '@/lib/utils'
import { PEOPLE_PAGE_SIZE, faceDateLabel, personLabel, type Face, type Person } from './api'
import { PeopleGridLoading, peopleGrid, personFaceGrid } from './loading'
import type { PeopleCollections, PeopleInteractions } from './people-collections'
import { faceStateText, peopleLiveSummary, plural } from './people-format'
import type { MainView } from './people-types'
import Thumbnail from './thumbnail'
import { useFacePress } from './face-press'
import { ProfileBadges } from './profile-labels'
import { useProfileLabels } from './profile-label-context'

const PHOTO_SKELETON_COUNT = 4

export function Pager({ label, offset, total, loading, busy, onChange }: {
  label: string; offset: number; total: number; loading: boolean; busy: boolean; onChange: (offset: number) => void
}) {
  const page = Math.floor(offset / PEOPLE_PAGE_SIZE) + 1
  const pages = Math.max(1, Math.ceil(total / PEOPLE_PAGE_SIZE))
  const from = total === 0 ? 0 : offset + 1
  const to = Math.min(total, offset + PEOPLE_PAGE_SIZE)
  return (
    <nav aria-label={`${label} pages`} className="mt-6 flex flex-wrap items-center justify-between gap-3">
      <Button type="button" variant="outline" size="sm" disabled={busy || loading || offset <= 0}
        onClick={() => onChange(Math.max(0, offset - PEOPLE_PAGE_SIZE))}>
        <ChevronLeft size={16} aria-hidden="true" /> Previous
      </Button>
      <span role="status" className="text-sm text-dim tabular-nums">
        {total === 0 ? `No ${label.toLowerCase()} yet` : `${from}–${to} of ${total.toLocaleString()}`}
        {total > PEOPLE_PAGE_SIZE ? ` · Page ${page} of ${pages}` : ''}
      </span>
      <Button type="button" variant="outline" size="sm" disabled={busy || loading || offset + PEOPLE_PAGE_SIZE >= total}
        onClick={() => onChange(offset + PEOPLE_PAGE_SIZE)}>
        Next <ChevronRight size={16} aria-hidden="true" />
      </Button>
    </nav>
  )
}

function PersonCard({ person, onOpen }: { person: Person; onOpen: (person: Person) => void }) {
  const label = personLabel(person)
  const models = useId()
  return (
    <article className="min-w-0">
      <button type="button" data-person-card={`${person.kind}:${person.id}`} onClick={() => onOpen(person)} className="group block w-full text-left"
        aria-label={`View ${label}: ${plural(person.photoCount, 'file')}`} aria-describedby={models}>
        <span className="relative block aspect-[16/10] overflow-hidden rounded-xl bg-inset shadow-[var(--shadow-paper)] transition-transform duration-200 group-hover:-translate-y-[3px] motion-reduce:transform-none">
          {person.coverId !== null && person.coverId !== '' ? (
            <Thumbnail id={person.coverId} alt="" className="size-full" />
          ) : (
            <span className="flex size-full items-center justify-center text-dim" aria-hidden="true"><UserRound size={36} strokeWidth={1.25} /></span>
          )}
          {person.hidden && (
            <span className="absolute top-2 left-2 inline-flex items-center gap-1 rounded-md bg-black/65 px-2 py-1 text-xs text-white">
              <EyeOff size={12} aria-hidden="true" /> Hidden
            </span>
          )}
        </span>
        <span className="mt-2 block truncate text-sm font-semibold text-ink" title={label}>{label}</span>
        <span className="block text-xs text-dim tabular-nums">
          {plural(person.photoCount, 'file')}{person.manualCover ? ' · Manual cover' : ''}
        </span>
        <span id={models}><ProfileBadges profileIds={person.profileIds} /></span>
      </button>
    </article>
  )
}

function PeopleCards({ people, label, onOpen }: { people: Person[]; label: string; onOpen: (person: Person) => void }) {
  return (
    <div className={peopleGrid} aria-label={label}>
      {people.map((person) => <PersonCard key={`${person.kind}:${person.id}`} person={person} onOpen={onOpen} />)}
    </div>
  )
}

function PeopleEmpty({ hidden, searchText, onClear }: { hidden: boolean; searchText: string; onClear: () => void }) {
  if (searchText !== '') {
    return (
      <EmptyState illustration="search" title={`No matches for “${searchText}”`}
        description={hidden ? 'Try another name among hidden people.' : 'Try another name or clear your search.'}
        action={<Button type="button" onClick={onClear}>Clear search</Button>} />
    )
  }
  return (
    <EmptyState illustration="people" title={hidden ? 'No hidden people' : 'No people yet'}
      description={hidden ? 'People you hide will appear here.' : 'Albums appear when faces recur across enough files. Naming people is optional.'} />
  )
}

function PeopleGridResult({ data, interactions }: { data: PeopleCollections; interactions: PeopleInteractions }) {
  const { nav, people, layout } = data
  if (people.loading && !people.loaded) return <PeopleGridLoading kind="people" count={layout.peopleSlots} />
  if (people.error && people.people.length === 0) {
    return (
      <div role="alert" className="grid justify-items-center gap-3 py-14 text-center">
        <p className="text-sm text-danger">Couldn’t load people right now.</p>
        <Button type="button" variant="outline" size="sm" onClick={people.refresh}>Try again</Button>
      </div>
    )
  }
  if (people.people.length === 0) {
    return <PeopleEmpty hidden={nav.hidden} searchText={nav.deferredQuery.trim()} onClear={nav.clearQuery} />
  }
  const established = people.people.filter((person) => !person.provisional)
  const candidates = people.people.filter((person) => person.provisional)
  return (
    <>
      {people.error && <p role="alert" className="mb-4 text-sm text-danger">Couldn’t refresh people. Showing the last loaded list.</p>}
      {established.length > 0 && <PeopleCards people={established} label={nav.hidden ? 'Hidden people' : 'Established people'} onOpen={interactions.openPerson} />}
      {candidates.length > 0 && <section className="mt-6" aria-labelledby="people-candidates-title">
        <h3 id="people-candidates-title" className="mb-1 text-base font-semibold">Candidate pairs</h3>
        <p className="mb-3 text-sm text-dim">These pairs are still waiting for more evidence. No action is required.</p>
        <PeopleCards people={candidates} label="Candidate pairs" onOpen={interactions.openPerson} />
      </section>}
    </>
  )
}

export function PeopleSection({ data, interactions, busy }: { data: PeopleCollections; interactions: PeopleInteractions; busy: boolean }) {
  const { nav, people } = data
  return (
    <>
      <h2 className="sr-only">{nav.hidden ? 'Hidden people' : 'People'}</h2>
      <PeopleGridResult data={data} interactions={interactions} />
      {people.total > 0 && (
        <Pager label="People" offset={people.offset} total={people.total}
          loading={people.loading} busy={busy} onChange={people.setOffset} />
      )}
    </>
  )
}

function PersonFaceTile({ face, index, selected, selecting, onOpenPhoto, onSelectFace, onToggleFace }: {
  face: Face; index: number; selected: boolean; selecting: boolean; onOpenPhoto: (fileId: string) => void
  onSelectFace: (face: Face) => void; onToggleFace: (faceId: string, shift?: boolean) => void
}) {
  const stateText = faceStateText(face)
  const dateLabel = faceDateLabel(face.date)
  const labelFor = useProfileLabels()
  const description = [`Face ${index + 1}`, stateText, dateLabel, labelFor(face.profileId)].filter(Boolean).join(' · ')
  const press = useFacePress(face, { onSelectFace, onToggleFace })
  return (
    <li className={cn('relative overflow-hidden rounded-xl bg-inset', selected && 'ring-2 ring-accent ring-offset-2 ring-offset-paper')}>
      <button type="button" data-face={face.id} aria-pressed={selecting ? selected : undefined}
        aria-label={`${selecting ? (selected ? 'Deselect' : 'Select') : 'View photo for'} ${description}`}
        className="block aspect-square w-full text-left" {...press}>
        <Thumbnail id={face.id} alt="" className="size-full" />
        {selected && <span className="pointer-events-none absolute inset-0 bg-accent/25" aria-hidden="true" />}
        {dateLabel !== null && <span className="pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/75 to-transparent px-2 pt-5 pb-2 text-xs font-medium text-white"><time dateTime={face.date}>{dateLabel}</time></span>}
      </button>
      <input type="checkbox" checked={selected} aria-label={`Select ${description}`}
        className="absolute top-2 left-2 size-5 accent-primary" onChange={event => onToggleFace(face.id, shifted(event))} />
      <Button type="button" variant="ghost" size="icon" aria-label={`View original photo for ${description}`}
        title="View original photo" onClick={() => onOpenPhoto(face.fileId)}
        className="absolute top-1 right-1 bg-black/50 text-white hover:bg-black/70 hover:text-white">
        <Expand size={16} aria-hidden="true" />
      </Button>
    </li>
  )
}

function PersonFaceGrid({ faces, selectedIds, onOpenPhoto, onSelectFace, onToggleFace }: {
  faces: Face[]; selectedIds: ReadonlySet<string>; onOpenPhoto: (fileId: string) => void
  onSelectFace: (face: Face) => void; onToggleFace: (faceId: string, shift?: boolean) => void
}) {
  return (
    <ul className={personFaceGrid} aria-label="Person faces">
      {faces.map((face, index) => <PersonFaceTile key={face.id} face={face} index={index}
        selecting={selectedIds.size > 0} selected={selectedIds.has(face.id)} onOpenPhoto={onOpenPhoto}
        onSelectFace={onSelectFace} onToggleFace={onToggleFace} />)}
    </ul>
  )
}

export function PersonPhotos({ data, interactions, busy, onSelectFace }: {
  data: PeopleCollections; interactions: PeopleInteractions; busy: boolean; onSelectFace: (face: Face) => void
}) {
  const { faces, selection, viewer } = data
  if (faces.loading && faces.faces.length === 0) return <PeopleGridLoading kind="photos" count={PHOTO_SKELETON_COUNT} />
  if (faces.error && faces.faces.length === 0) {
    return (
      <div role="alert" className="grid justify-items-center gap-3 py-10 text-center">
        <p className="text-sm text-danger">Couldn’t load this person’s photos.</p>
        <Button type="button" variant="outline" size="sm" onClick={faces.refresh}>Try again</Button>
      </div>
    )
  }
  if (faces.faces.length === 0) return <EmptyState illustration="gallery" title="No photos yet" description="Photos assigned to this person will appear here." />
  return (
    <>
      {faces.error && <p role="alert" className="mb-4 text-sm text-danger">Couldn’t refresh photos. Showing the last loaded photos.</p>}
      <p className="mb-3 text-sm font-semibold">{plural(faces.total, 'face')}</p>
      <PersonFaceGrid faces={faces.faces} selectedIds={selection.selectedIds} onOpenPhoto={viewer.openPhoto}
        onSelectFace={onSelectFace} onToggleFace={selection.toggleFace} />
      {faces.total > 0 && (
        <Pager label="Faces" offset={faces.offset} total={faces.total} loading={faces.loading} busy={busy}
          onChange={interactions.changeFacesOffset} />
      )}
    </>
  )
}

export function PeopleViewButton({ value, label, active, onSelect }: {
  value: MainView; label: string; active: boolean; onSelect: (view: MainView) => void
}) {
  return (
    <button type="button" aria-pressed={active} aria-current={active ? 'page' : undefined}
      onClick={() => onSelect(value)}>
      {label}
    </button>
  )
}

export function PeopleLiveSummary({ data }: { data: PeopleCollections }) {
  const { nav, people } = data
  const text = nav.view === 'review' && nav.profileId !== undefined ? `${plural(data.faces.total, 'face')} in review` :
    peopleLiveSummary({ view: nav.view, total: people.total, hidden: nav.hidden, query: nav.deferredQuery, status: data.status.status, facesTotal: data.faces.total })
  return <p className="sr-only" aria-live="polite">{text}</p>
}
