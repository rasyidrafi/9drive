import { useEffect, useId, useState } from 'react'
import { Bone, Lines, LoadingRegion } from '@/components/ui/skeleton'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { PEOPLE_PAGE_SIZE, isPeopleAccessDenied, peopleApi, personLabel, type PeopleList, type Person } from './api'
import { plural } from './people-format'
import { ProfileBadges } from './profile-labels'
import { usePeopleWithdrawal } from './profile-label-context'
import { isEligibleChoice, type ChoiceScope } from './person-choice-policy'
import Thumbnail from './thumbnail'

const SEARCH_DEBOUNCE_MS = 180
const pageSize = PEOPLE_PAGE_SIZE

type PersonResult = { request: string; scope: string; page: PeopleList | null }

function usePersonResults({ hidden, query, offset, request, scope, profileId, revision }: {
  hidden: boolean; query: string; offset: number; request: string; scope: string; profileId?: string; revision?: number
}) {
  const [result, setResult] = useState<PersonResult>()
  const withdraw = usePeopleWithdrawal()
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    const timer = window.setTimeout(() => {
      void peopleApi.listPeople({ hidden, query, offset, signal, mode: profileId === undefined ? 'unified' : 'byProfile', profileId, revision }).then(
        (page) => { if (!signal.aborted) setResult({ request, scope, page }) },
        (error: unknown) => {
          if (signal.aborted) return
          if (isPeopleAccessDenied(error)) withdraw?.()
          setResult({ request, scope, page: null })
        },
      )
    }, query !== '' ? SEARCH_DEBOUNCE_MS : 0)
    return () => { controller.abort(); window.clearTimeout(timer) }
  }, [hidden, offset, query, request, scope, profileId, revision, withdraw])
  return { result, current: result?.request === request ? result : null }
}

function PersonChooserSearch({ query, hidden, onChangeQuery, onChangeHidden }: {
  query: string; hidden: boolean; onChangeQuery: (value: string) => void; onChangeHidden?: (checked: boolean) => void
}) {
  const id = useId()
  return (
    <>
      <label htmlFor={`${id}-search`} className="text-sm font-semibold">Search people</label>
      <Input
        id={`${id}-search`} type="search" value={query} placeholder="Search by name" maxLength={191}
        onChange={(event) => onChangeQuery(event.target.value)}
        onKeyDown={(event) => { if (event.key === 'Enter') event.preventDefault() }}
      />
      {onChangeHidden && <label className="flex min-h-9 items-center gap-2 text-sm">
        <input type="checkbox" checked={hidden} className="accent-primary" onChange={(event) => onChangeHidden(event.target.checked)} />
        Search hidden people instead
      </label>}
    </>
  )
}

function PersonChooserSkeleton() {
  return <LoadingRegion label="Loading people…" className="space-y-1 p-1">
    {[0, 1, 2].map((row) => <div key={row} className="flex min-h-12 items-center gap-3 p-1.5"><Bone w={14} h={14} /><Bone w={36} h={36} /><Lines /></div>)}
  </LoadingRegion>
}

export type CurrentPerson = Pick<Person, 'id' | 'name' | 'coverId' | 'profileIds'> & Partial<Pick<Person, 'photoCount'>>

function PersonChoice({ name, person, checked, onSelect }: { name: string; person: CurrentPerson; checked: boolean; onSelect: () => void }) {
  return (
    <label className="flex min-h-12 cursor-pointer items-center gap-3 rounded-[10px] p-1.5 hover:bg-inset has-checked:bg-selected">
      <input type="radio" name={name} checked={checked} onChange={onSelect} className="shrink-0 accent-primary" />
      {person.coverId !== null && person.coverId !== '' && (
        <Thumbnail id={person.coverId} alt="" className="size-9 shrink-0 rounded-md bg-inset object-cover" />
      )}
      <span className="min-w-0 flex-1 text-sm">
        <span className="block font-semibold break-words">{personLabel(person)}</span>
        <span className="text-xs text-dim">{person.photoCount === undefined ? 'Current person' : plural(person.photoCount, 'unique file')}</span>
        <ProfileBadges profileIds={person.profileIds} />
      </span>
    </label>
  )
}

function pinnedPerson({ source, options, offset, query }: { source?: CurrentPerson; options: Person[]; offset: number; query: string }) {
  if (!source) return undefined
  return options.find(person => person.id === source.id) ?? (offset === 0 && query === '' ? source : undefined)
}

function PersonChooserOptions({ name, page, trimmedQuery, options, selected, onSelect, pinned }: {
  pinned?: CurrentPerson
  name: string; page: PeopleList | null; trimmedQuery: string; options: Person[]; selected: Person | null; onSelect: (person: Person | null) => void
}) {
  if (page === null) return null
  if (options.length === 0 && !pinned) {
    const message = page.items.length > 0 ? 'No eligible people on this page.' : trimmedQuery !== '' ? 'No people match this search.' : 'No people to choose from.'
    return <p role="status" className="text-sm text-dim">{message}</p>
  }
  return (
    <fieldset className="min-w-0">
      <legend className="sr-only">Choose a destination person</legend>
      <div className="max-h-48 space-y-1 overflow-y-auto p-1">
        {pinned && <PersonChoice name={name} person={pinned} checked={selected === null} onSelect={() => onSelect(null)} />}
        {options.filter(person => person.id !== pinned?.id).map((person) => (
          <PersonChoice key={`${person.kind}:${person.id}`} name={name} person={person} checked={selected?.id === person.id} onSelect={() => onSelect(person)} />
        ))}
      </div>
    </fieldset>
  )
}

function PersonChooserPager({ offset, result, current, scope, page, onOffset }: {
  offset: number; result: PersonResult | undefined; current: PersonResult | null; scope: string; page: PeopleList | null; onOffset: (offset: number) => void
}) {
  const canPrevious = offset > 0 && current !== null
  const canNext = page !== null && offset + pageSize < page.total
  const visible = offset > 0 || (result?.scope === scope && (result.page?.total ?? 0) > pageSize)
  if (!visible) return null
  return (
    <nav aria-label="People results pages" className="flex flex-wrap items-center justify-between gap-2">
      <Button type="button" size="sm" variant="outline" className="aria-disabled:opacity-50" aria-disabled={!canPrevious}
        onClick={() => { if (canPrevious) onOffset(offset - pageSize) }}>Previous</Button>
      <span role="status" className="text-xs text-dim">Page {Math.floor(offset / pageSize) + 1}</span>
      <Button type="button" size="sm" variant="outline" className="aria-disabled:opacity-50" aria-disabled={!canNext}
        onClick={() => { if (canNext) onOffset(offset + pageSize) }}>Next</Button>
    </nav>
  )
}

export function PersonChooser({ exclude, selected, onSelect, profileId, linkFromProfileId, mergeFromIdentityId, allowHidden = false, source }: ChoiceScope & {
  source?: CurrentPerson
  exclude: string[]; selected: Person | null; onSelect: (person: Person | null) => void
  allowHidden?: boolean
}) {
  const groupId = useId()
  const [query, setQuery] = useState('')
  const [hidden, setHidden] = useState(false)
  const [offset, setOffset] = useState(0)
  const [retry, setRetry] = useState(0)
  const [revision, setRevision] = useState<number | undefined>()
  const trimmedQuery = query.trim()
  const scope = JSON.stringify([trimmedQuery, hidden, profileId])
  const request = JSON.stringify([scope, offset, retry])
  const { result, current } = usePersonResults({ hidden, query: trimmedQuery, offset, request, scope, profileId, revision })
  const page = current?.page ?? null
  const excludedIds = new Set(exclude)
  const options = page?.items.filter((person) => !excludedIds.has(person.id) && isEligibleChoice(person, { profileId, linkFromProfileId, mergeFromIdentityId })) ?? []
  const resetSelection = () => { setOffset(0); setRevision(undefined); onSelect(null) }
  const changeQuery = (value: string) => { setQuery(value); if (value.trim() !== trimmedQuery) resetSelection() }
  const changeHidden = (checked: boolean) => { setHidden(checked); resetSelection() }

  return (
    <div className="grid gap-2">
      <PersonChooserSearch query={query} hidden={hidden} onChangeQuery={changeQuery} onChangeHidden={allowHidden ? changeHidden : undefined} />
      {current === null && <PersonChooserSkeleton />}
      {current !== null && page === null && (
        <div className="flex flex-wrap items-center gap-2">
          <p role="alert" className="text-sm text-danger">Couldn’t load people.</p>
          <Button type="button" variant="outline" size="sm" onClick={() => { setOffset(0); setRevision(undefined); onSelect(null); setRetry((value) => value + 1) }}>Retry</Button>
        </div>
      )}
      <PersonChooserOptions name={groupId} page={page} trimmedQuery={trimmedQuery} options={options} selected={selected} onSelect={onSelect}
        pinned={pinnedPerson({ source, options, offset, query: trimmedQuery })} />
      <PersonChooserPager offset={offset} result={result} current={current} scope={scope} page={page} onOffset={value => { setRevision(value === 0 ? undefined : page?.revision); setOffset(value) }} />
    </div>
  )
}
