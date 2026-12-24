import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { Bone, Lines, LoadingRegion } from '@/components/ui/skeleton'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { PEOPLE_PAGE_SIZE, peopleApi, personLabel, type Action, type Face, type PeopleList, type Person, type Run } from './api'
import Thumbnail from './thumbnail'

type PersonProps = { person: Person; run: Run; busy: boolean }
type FaceProps = { faces: Face[]; person: Person | null; run: Run; busy: boolean }

const countOf = (amount: number, noun: string) => `${amount} ${noun}${amount === 1 ? '' : 's'}`
const pageSize = PEOPLE_PAGE_SIZE

function PersonChooser({ exclude, selected, onSelect }: {
  exclude: string[]; selected: Person | null; onSelect: (person: Person | null) => void
}) {
  const id = useId()
  const [query, setQuery] = useState('')
  const [hidden, setHidden] = useState(false)
  const [offset, setOffset] = useState(0)
  const [retry, setRetry] = useState(0)
  const q = query.trim()
  const scope = JSON.stringify([q, hidden])
  const request = JSON.stringify([scope, offset, retry])
  const [result, setResult] = useState<{ request: string; scope: string; page: PeopleList | null }>()
  const current = result?.request === request ? result : null
  const page = current?.page
  const options = page?.items.filter((person) => !exclude.includes(person.id)) ?? []

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    const timer = window.setTimeout(() => {
      void peopleApi.listPeople(hidden, q, offset, signal).then(
        (page) => { if (!signal.aborted) setResult({ request, scope, page }) },
        () => { if (!signal.aborted) setResult({ request, scope, page: null }) },
      )
    }, q ? 180 : 0)
    return () => { controller.abort(); window.clearTimeout(timer) }
  }, [hidden, offset, q, request, scope])

  const canPrevious = offset > 0 && !!current
  const canNext = !!page && offset + pageSize < page.total

  return (
    <div className="grid gap-2">
      <label htmlFor={`${id}-search`} className="text-sm font-semibold">Search people</label>
      <Input
        id={`${id}-search`} type="search" value={query} placeholder="Search by name" maxLength={191}
        onChange={(event) => {
          const value = event.target.value
          setQuery(value)
          if (value.trim() !== q) { setOffset(0); onSelect(null) }
        }}
        onKeyDown={(event) => { if (event.key === 'Enter') event.preventDefault() }}
      />
      <label className="flex min-h-9 items-center gap-2 text-sm">
        <input type="checkbox" checked={hidden} className="accent-primary" onChange={(event) => {
          setHidden(event.target.checked); setOffset(0); onSelect(null)
        }} />
        Search hidden people instead
      </label>
      {!current && <LoadingRegion label="Loading people…" className="space-y-1 p-1">
        {[0, 1, 2].map(i => <div key={i} className="flex min-h-12 items-center gap-3 p-1.5"><Bone w={14} h={14} /><Bone w={36} h={36} /><Lines /></div>)}
      </LoadingRegion>}
      {current && !page && (
        <div className="flex flex-wrap items-center gap-2">
          <p role="alert" className="text-sm text-danger">Couldn’t load people.</p>
          <Button type="button" variant="outline" size="sm" onClick={() => setRetry(retry + 1)}>Retry</Button>
        </div>
      )}
      {page && options.length === 0 && (
        <p role="status" className="text-sm text-dim">
          {page.items.length ? 'No eligible people on this page.' : q ? 'No people match this search.' : 'No people to choose from.'}
        </p>
      )}
      {options.length > 0 && (
        <fieldset className="min-w-0">
          <legend className="sr-only">Choose a destination person</legend>
          <div className="max-h-48 space-y-1 overflow-y-auto p-1">
            {options.map((person) => (
              <label key={person.id} className="flex min-h-12 cursor-pointer items-center gap-3 rounded-[10px] p-1.5 hover:bg-inset has-checked:bg-selected">
                <input type="radio" name={id} checked={selected?.id === person.id} onChange={() => onSelect(person)} className="shrink-0 accent-primary" />
                {person.coverId && (
                  <Thumbnail id={person.coverId} alt="" className="size-9 shrink-0 rounded-md bg-inset object-cover" />
                )}
                <span className="min-w-0 flex-1 text-sm">
                  <span className="block font-semibold break-words">{personLabel(person)}</span>
                  <span className="text-xs text-dim">{countOf(person.photoCount, 'photo')}</span>
                </span>
              </label>
            ))}
          </div>
        </fieldset>
      )}
      {(offset > 0 || (result?.scope === scope && (result.page?.total ?? 0) > pageSize)) && (
        <nav aria-label="People results pages" className="flex flex-wrap items-center justify-between gap-2">
          <Button type="button" size="sm" variant="outline" className="aria-disabled:opacity-50" aria-disabled={!canPrevious}
            onClick={() => { if (canPrevious) setOffset(offset - pageSize) }}>Previous</Button>
          <span role="status" className="text-xs text-dim">Page {Math.floor(offset / pageSize) + 1}</span>
          <Button type="button" size="sm" variant="outline" className="aria-disabled:opacity-50" aria-disabled={!canNext}
            onClick={() => { if (canNext) setOffset(offset + pageSize) }}>Next</Button>
        </nav>
      )}
    </div>
  )
}

function ActionDialog({ title, description, submit, impact, action, run, busy, onClose, children }: {
  title: string; description?: string; submit?: string; impact?: string; action: Action | null
  run: Run; busy: boolean; onClose: () => void; children?: ReactNode
}) {
  const [saving, setSaving] = useState(false)
  const [failed, setFailed] = useState(false)
  const inFlight = useRef(false)
  const close = () => { if (!inFlight.current) onClose() }

  return (
    <Dialog open title={title} description={description} onClose={close}>
      <form onSubmit={async (event) => {
        event.preventDefault()
        if (!action || busy || inFlight.current) return
        inFlight.current = true
        setSaving(true)
        setFailed(false)
        let ok = false
        try { ok = await run(action) } catch { /* Preserve the form so the user can retry. */ }
        inFlight.current = false
        setSaving(false)
        if (ok) onClose()
        else setFailed(true)
      }}>
        <fieldset className="grid min-w-0 gap-3" disabled={busy || saving}>
          {children}
          {impact && <p className="rounded-[10px] bg-inset p-3 text-sm break-words">{impact}</p>}
          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" variant="outline" onClick={close}>{submit ? 'Cancel' : 'Close'}</Button>
            {submit && <Button type="submit" disabled={!action}>{submit}</Button>}
          </div>
        </fieldset>
        {saving && <p role="status" className="mt-2 text-sm text-dim">Saving…</p>}
        {failed && <p role="alert" className="mt-2 text-sm text-danger">Couldn’t save this change. Check the current details before trying again.</p>}
      </form>
    </Dialog>
  )
}

function NameField({ value, onChange, optional = false }: {
  value: string; onChange: (value: string) => void; optional?: boolean
}) {
  const id = useId()
  return (
    <div className="grid gap-2">
      <label htmlFor={id} className="text-sm font-semibold">Name{optional ? ' (optional)' : ''}</label>
      <Input id={id} data-rename={optional ? undefined : 'name'} value={value} onChange={(event) => onChange(event.target.value)} maxLength={191} required={!optional} />
    </div>
  )
}

type PersonMode = 'rename' | 'merge' | 'hide' | 'cover'

function PersonAction({ person, mode, run, busy, onClose }: PersonProps & { mode: PersonMode; onClose: () => void }) {
  const [name, setName] = useState(person.name ?? '')
  const [target, setTarget] = useState<Person | null>(null)
  const shared = { run, busy, onClose }
  const label = personLabel(person)

  switch (mode) {
    case 'rename':
      return (
        <ActionDialog {...shared} title="Rename person" description={label} submit="Save name"
          action={name.trim() && name.trim() !== person.name ? { type: 'rename', personId: person.id, name: name.trim() } : null}
          impact="Changing the name doesn’t confirm any faces or change how they’re grouped.">
          <NameField value={name} onChange={setName} />
        </ActionDialog>
      )
    case 'hide':
      return (
        <ActionDialog {...shared} title={person.hidden ? 'Show person' : 'Hide person'} description={label}
          submit={person.hidden ? 'Show person' : 'Hide person'} action={{ type: 'hide', personId: person.id, hidden: !person.hidden }}
          impact={person.hidden
            ? 'This person will appear in the People list and search again.'
            : 'This person will move to the Hidden view and won’t appear in standard People search. No photos or face decisions will be deleted.'} />
      )
    case 'cover':
      return (
        <ActionDialog {...shared} title="Change cover" description="To pick a cover, select one face in this person’s photos, then choose Use as cover."
          submit={person.manualCover ? 'Use automatic cover' : undefined}
          action={person.manualCover ? { type: 'cover', personId: person.id, faceId: null } : null}
          impact={person.manualCover ? 'People will choose the cover automatically from available faces in this group.' : 'This person already uses an automatic cover.'} />
      )
    case 'merge':
      return (
        <ActionDialog {...shared} title="Merge people" description={`Choose the person to keep. The faces in ${label} will be merged into that group.`}
          submit="Merge people" action={target ? { type: 'merge', sourceId: person.id, personId: target.id } : null}
          impact={target
            ? `${label} (${countOf(person.photoCount, 'photo')}) will no longer appear separately. ${personLabel(target)} (${countOf(target.photoCount, 'photo')} before merging) keeps its name and any valid manual cover${target.hidden ? ' and stays hidden' : ''}. Shared photos count only once. Automatic placements aren’t confirmed, and conflicting face rejections can block the merge.`
            : undefined}>
          <PersonChooser exclude={[person.id]} selected={target} onSelect={setTarget} />
        </ActionDialog>
      )
  }
}

export function PersonControls(props: PersonProps) {
  return <PersonButtons key={props.person.id} {...props} />
}

function PersonButtons({ person, run, busy }: PersonProps) {
  const [mode, setMode] = useState<PersonMode | null>(null)
  return (
    <div className="flex flex-wrap gap-2" role="group" aria-label="Person actions">
      <Button type="button" variant="outline" disabled={busy} onClick={() => setMode('rename')}>Rename</Button>
      <Button type="button" variant="outline" disabled={busy} onClick={() => setMode('cover')}>Change cover</Button>
      <Button type="button" variant="outline" disabled={busy} onClick={() => setMode('merge')}>Merge</Button>
      <Button type="button" variant="outline" disabled={busy} onClick={() => setMode('hide')}>{person.hidden ? 'Show person' : 'Hide person'}</Button>
      {mode && <PersonAction person={person} mode={mode} run={run} busy={busy} onClose={() => setMode(null)} />}
    </div>
  )
}

type FaceMode = 'confirm' | 'reject' | 'skip' | 'move' | 'split' | 'create' | 'cover'
type Destination = 'unassigned' | 'existing' | 'new'

function FaceAction({ faces, person, candidate, mode, run, busy, onClose }: FaceProps & {
  candidate: Person | null; mode: FaceMode; onClose: () => void
}) {
  const [target, setTarget] = useState<Person | null>(null)
  const [name, setName] = useState('')
  const [destination, setDestination] = useState<Destination | null>(null)
  const destinationId = useId()
  const ids = faces.map((face) => face.id)
  const grouped = faces.some((face) => face.personId)
  const count = countOf(ids.length, 'face')
  const photoCount = new Set(faces.map((face) => face.fileId)).size
  const shared = { run, busy, onClose, description: `${count} selected across ${countOf(photoCount, 'photo')}.` }
  const selectedPerson = person && faces.every((face) => face.personId === person.id) ? person : null
  const decisionTarget = selectedPerson ?? candidate
  const newPerson = name.trim()

  switch (mode) {
    case 'confirm':
    case 'reject': {
      if (!decisionTarget) return null
      const confirm = mode === 'confirm'
      const label = personLabel(decisionTarget)
      const moving = faces.some((face) => face.personId !== null && face.personId !== decisionTarget.id)
      return (
        <ActionDialog {...shared} title={confirm ? `Confirm for ${label}` : `Reject for ${label}`}
          submit={confirm ? 'Confirm faces' : 'Reject faces'} action={{ type: confirm && moving ? 'move' : mode, ids, personId: decisionTarget.id }}
          impact={confirm
            ? `These faces will be confirmed as ${label} and used as matching examples.${moving ? ' Faces moved from another group will be rejected for their previous group.' : ''} Other faces in the same photos won’t change.`
            : `These faces won’t be automatically matched to ${label} again. Any selected face already in this group will be removed from it. This doesn’t assign anyone else.`} />
      )
    }
    case 'skip':
      return (
        <ActionDialog {...shared} title="Skip review" submit="Skip" action={{ type: 'skip', ids }}
          impact="These suggestions will be skipped without confirming or rejecting a match." />
      )
    case 'cover': {
      const faceId = ids[0]
      if (!selectedPerson || !faceId || ids.length !== 1) return null
      return (
        <ActionDialog {...shared} title="Use as cover" submit="Use as cover" action={{ type: 'cover', personId: selectedPerson.id, faceId }}
          impact={`The selected face will be the cover for ${personLabel(selectedPerson)}. Its match decision won’t change.`}>
          <Thumbnail id={faceId} alt="Selected face for the cover" className="size-24 rounded-xl bg-inset object-cover" />
        </ActionDialog>
      )
    }
    case 'move':
    case 'split':
    case 'create': {
      const choice = mode === 'move' ? 'existing' : mode === 'create' ? 'new' : destination
      const action: Action | null = choice === 'unassigned' ? { type: 'split', ids }
        : choice === 'new' ? { type: 'create', ids, ...(newPerson ? { name: newPerson } : {}) }
          : choice === 'existing' && target ? { type: 'move', ids, personId: target.id } : null
      const destinationName = choice === 'new' ? (newPerson || 'a new unnamed person') : target ? personLabel(target) : null
      const sourceId = faces[0]?.personId
      const excluded = sourceId && faces.every((face) => face.personId === sourceId) ? [sourceId] : []
      if (mode === 'move' && candidate) excluded.push(candidate.id)
      const otherFaces = 'Other faces in the same photos won’t move.'
      const impact = choice === 'unassigned'
        ? `The selected faces will leave their current group and won’t be automatically matched back to it. ${otherFaces}`
        : destinationName
          ? `The selected faces will be confirmed for ${destinationName}.${choice === 'existing' && target?.hidden ? ' That person will stay hidden.' : ''}${grouped ? ' Faces moved from another group will be rejected for their previous group.' : ''} ${otherFaces}`
          : undefined
      const submit = choice === 'new' ? 'Create person' : choice === 'existing' ? 'Move faces' : choice === 'unassigned' ? 'Unassign faces' : 'Split faces'
      return (
        <ActionDialog {...shared} title={mode === 'create' ? 'Create person' : mode === 'move' ? 'Move faces' : 'Split faces'}
          submit={submit} action={action} impact={impact}>
          {mode === 'split' && (
            <fieldset className="flex flex-wrap gap-2">
              <legend className="mb-1 text-sm font-semibold">Destination</legend>
              {([
                ['unassigned', 'Unassigned'], ['existing', 'Existing person'], ['new', 'New person'],
              ] as const).map(([value, label]) => (
                <label key={value} className="flex min-h-10 items-center gap-2 rounded-[10px] border border-line px-2 text-sm has-checked:bg-selected">
                  <input type="radio" name={destinationId} checked={choice === value} onChange={() => { setDestination(value); setTarget(null) }} className="accent-primary" />
                  {label}
                </label>
              ))}
            </fieldset>
          )}
          {choice === 'existing' && <PersonChooser exclude={excluded} selected={target} onSelect={setTarget} />}
          {choice === 'new' && <NameField value={name} onChange={setName} optional />}
        </ActionDialog>
      )
    }
  }
}

export function FaceControls(props: FaceProps) {
  const { faces, person, busy } = props
  const [active, setActive] = useState<{ mode: FaceMode; context: string } | null>(null)
  const context = JSON.stringify([person?.id, faces.map((face) => [face.id, face.personId, face.suggestion?.id])])
  if (active && active.context !== context) setActive(null)
  if (!faces.length) return null
  if (faces.length > 100) return <p role="status" className="text-sm text-dim">Select at most 100 faces to make changes.</p>

  const suggestion = faces[0]?.suggestion ?? null
  const candidate = suggestion && faces.every((face) => face.suggestion?.id === suggestion.id) ? suggestion : null
  const selectedPerson = person && faces.every((face) => face.personId === person.id) ? person : null
  const isReview = !selectedPerson && !!candidate
  const canSkip = !selectedPerson && faces.every((face) => face.suggestion)
  const grouped = faces.every((face) => face.personId)
  const open = (mode: FaceMode) => setActive({ mode, context })

  return (
    <div className="grid gap-2">
      {isReview && <p className="text-sm font-semibold break-words">{faces.length === 1 ? 'Is this' : 'Are these faces'} {personLabel(candidate)}?</p>}
      {canSkip && !candidate && <p className="text-sm text-dim">To confirm or reject a suggestion, select faces with the same suggested person.</p>}
      <div className="flex flex-wrap gap-2" role="group" aria-label="Selected face actions">
        {(selectedPerson || candidate) && (
          <>
            <Button type="button" variant="outline" disabled={busy || (!!selectedPerson && faces.every((face) => face.confirmed))} onClick={() => open('confirm')}>{isReview ? 'Yes' : 'Confirm faces'}</Button>
            <Button type="button" variant="outline" disabled={busy} onClick={() => open('reject')}>{isReview ? 'No' : 'Reject faces'}</Button>
          </>
        )}
        <Button type="button" variant="outline" disabled={busy} onClick={() => open(grouped && !isReview ? 'split' : 'move')}>
          {isReview ? 'Choose another person' : grouped ? 'Split / move' : 'Move faces'}
        </Button>
        {(!grouped || isReview) && <Button type="button" variant="outline" disabled={busy} onClick={() => open('create')}>Create person</Button>}
        {selectedPerson && faces.length === 1 && <Button type="button" variant="outline" disabled={busy} onClick={() => open('cover')}>Use as cover</Button>}
        {canSkip && <Button type="button" variant="ghost" disabled={busy} onClick={() => open('skip')}>Skip</Button>}
      </div>
      {active?.context === context && <FaceAction {...props} candidate={candidate} mode={active.mode} onClose={() => setActive(null)} />}
    </div>
  )
}
