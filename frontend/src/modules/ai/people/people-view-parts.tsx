import { useId } from 'react'
import { ChevronLeft, ChevronRight, EyeOff, UserRound } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { PEOPLE_PAGE_SIZE, personLabel, type Person, type Run } from './api'
import { AlbumGrid } from './album-grid'
import { FrameGrid } from './frame-grid'
import { AlbumContentLoading, PeopleGridLoading, peopleGrid } from './loading'
import type { PeopleCollections, PeopleInteractions } from './people-collections'
import { peopleLiveSummary, plural } from './people-format'
import type { MainView } from './people-types'
import Thumbnail from './thumbnail'
import { ProfileBadges } from './profile-labels'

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

function PersonCard({ person, onOpen }: { person: Person; onOpen: PeopleInteractions['openPerson'] }) {
  const label = personLabel(person)
  const models = useId()
  return (
    <article className="min-w-0">
      <button type="button" data-person-card={`${person.kind}:${person.id}`} onClick={event => onOpen(person, event.currentTarget)} className="group block w-full text-left"
        aria-label={`View ${label}: ${plural(person.photoCount, 'file')}`} aria-describedby={models}>
        <span className="relative block aspect-square overflow-hidden rounded-xl bg-inset shadow-[var(--shadow-paper)] transition-transform duration-200 group-hover:-translate-y-[3px] motion-reduce:transform-none">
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

function PeopleCards({ people, label, onOpen }: { people: Person[]; label: string; onOpen: PeopleInteractions['openPerson'] }) {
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

export function PersonPhotos({ data, person, interactions, busy, run }: {
  data: PeopleCollections; person: Person; interactions: PeopleInteractions; busy: boolean; run: Run
}) {
  const { faces } = data
  if (faces.loading) return <AlbumContentLoading frames={data.nav.frameMode} total={data.nav.frameMode ? faces.albumInfo?.frameTotal : person.photoCount} />
  if (faces.error) {
    return (
      <div role="alert" className="grid justify-items-center gap-3 py-10 text-center">
        <p className="text-sm text-danger">{data.nav.frameMode ? 'Couldn’t load face frames.' : 'Couldn’t load this person’s photos.'}</p>
        <Button type="button" variant="outline" size="sm" onClick={faces.refresh}>Try again</Button>
      </div>
    )
  }
  if (faces.faces.length === 0) return <EmptyState illustration="gallery" title="No photos yet" description="Photos assigned to this person will appear here." />
  return (
    <>
      {data.nav.frameMode ? <FrameGrid data={data} /> : <AlbumGrid data={data} person={person} run={run} busy={busy} />}
      {faces.total > 0 && (
        <Pager label={data.nav.frameMode ? 'Faces' : 'Media'} offset={faces.offset} total={faces.total} loading={faces.loading} busy={busy}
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
    nav.view === 'ignored' ? (data.faces.total > 0 ? plural(data.faces.total, 'ignored face') : '') :
    peopleLiveSummary({ view: nav.view, total: people.total, hidden: nav.hidden, query: nav.deferredQuery, status: data.status.status, facesTotal: data.faces.total })
  return <p className="sr-only" aria-live="polite">{text}</p>
}
