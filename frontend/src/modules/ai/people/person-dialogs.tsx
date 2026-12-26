import { useId, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { personLabel, type Action, type Person, type Run } from './api'
import { plural } from './people-format'
import type { PersonDialogProps, PersonProps } from './people-types'
import { PersonChooser } from './person-chooser'

type FormStatus = 'idle' | 'saving' | 'failed'

function useActionForm({ action, busy, run, onClose }: {
  action: Action | null; busy: boolean; run: Run; onClose: () => void
}) {
  const [status, setStatus] = useState<FormStatus>('idle')
  const inFlight = useRef(false)
  const close = () => { if (!inFlight.current) onClose() }

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (action === null || busy || inFlight.current) return
    inFlight.current = true
    setStatus('saving')
    let ok = false
    try {
      ok = await run(action)
    } catch {
      ok = false
    }
    inFlight.current = false
    setStatus(ok ? 'idle' : 'failed')
    if (ok) onClose()
  }

  return { saving: status === 'saving', failed: status === 'failed', close, submit }
}

export function ActionDialog({ title, description, submit, impact, action, run, busy, onClose, children }: {
  title: string; description?: string; submit?: string; impact?: string; action: Action | null
  run: Run; busy: boolean; onClose: () => void; children?: ReactNode
}) {
  const form = useActionForm({ action, busy, run, onClose })
  const hasImpact = impact !== undefined && impact !== ''
  const hasSubmit = submit !== undefined && submit !== ''

  return (
    <Dialog open title={title} description={description} onClose={form.close}>
      <form onSubmit={(event) => { void form.submit(event) }}>
        <fieldset className="grid min-w-0 gap-3" disabled={busy || form.saving}>
          {children}
          {hasImpact && <p className="rounded-[10px] bg-inset p-3 text-sm break-words">{impact}</p>}
          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" variant="outline" onClick={form.close}>{hasSubmit ? 'Cancel' : 'Close'}</Button>
            {hasSubmit && <Button type="submit" disabled={action === null}>{submit}</Button>}
          </div>
        </fieldset>
        {form.saving && <p role="status" className="mt-2 text-sm text-dim">Saving…</p>}
        {form.failed && <p role="alert" className="mt-2 text-sm text-danger">Couldn’t save this change. Check the current details before trying again.</p>}
      </form>
    </Dialog>
  )
}

export function NameField({ value, onChange, optional = false }: {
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

function RenamePerson({ person, ...shared }: PersonDialogProps) {
  const [name, setName] = useState(person.name ?? '')
  const trimmedName = name.trim()
  const action = trimmedName !== '' && trimmedName !== person.name ? { type: 'rename' as const, personId: person.id, name: trimmedName } : null
  return <ActionDialog {...shared} title="Rename person" description={personLabel(person)} submit="Save name" action={action}
    impact="Changing the name doesn’t confirm any faces or change how they’re grouped.">
    <NameField value={name} onChange={setName} />
  </ActionDialog>
}

function MergePeople({ person, ...shared }: PersonDialogProps) {
  const [target, setTarget] = useState<Person | null>(null)
  const label = personLabel(person)
  const action: Action | null = target === null ? null : { type: 'merge', sourceId: person.id, personId: target.id }
  const impact = target === null ? undefined : `${label} (${plural(person.photoCount, 'photo')}) will no longer appear separately. ${personLabel(target)} (${plural(target.photoCount, 'photo')} before merging) keeps its name and any valid manual cover${target.hidden ? ' and stays hidden' : ''}. Shared photos count only once. Automatic placements aren’t confirmed, and conflicting face rejections can block the merge.`
  return <ActionDialog {...shared} title="Merge people" description={`Choose the person to keep. The faces in ${label} will be merged into that group.`} submit="Merge people" action={action} impact={impact}>
    <PersonChooser exclude={[person.id]} selected={target} onSelect={setTarget} />
  </ActionDialog>
}

function HidePerson({ person, ...shared }: PersonDialogProps) {
  const label = person.hidden ? 'Show person' : 'Hide person'
  const impact = person.hidden
    ? 'This person will appear in the People list and search again.'
    : 'This person will move to the Hidden view and won’t appear in standard People search. No photos or face decisions will be deleted.'
  return <ActionDialog {...shared} title={label} description={personLabel(person)} submit={label}
    action={{ type: 'hide', personId: person.id, hidden: !person.hidden }} impact={impact} />
}

function CoverPerson({ person, ...shared }: PersonDialogProps) {
  const action: Action | null = person.manualCover ? { type: 'cover', personId: person.id, faceId: null } : null
  return <ActionDialog {...shared} title="Change cover" description="To pick a cover, select one face in this person’s photos, then choose Use as cover."
    submit={person.manualCover ? 'Use automatic cover' : undefined} action={action}
    impact={person.manualCover ? 'People will choose the cover automatically from available faces in this group.' : 'This person already uses an automatic cover.'} />
}

function PersonAction({ person, mode, ...shared }: PersonDialogProps & { mode: PersonMode }) {
  switch (mode) {
    case 'rename': return <RenamePerson person={person} {...shared} />
    case 'hide': return <HidePerson person={person} {...shared} />
    case 'cover': return <CoverPerson person={person} {...shared} />
    case 'merge': return <MergePeople person={person} {...shared} />
  }
}

export function PersonButtons({ person, run, busy }: PersonProps) {
  const [mode, setMode] = useState<PersonMode | null>(null)
  const open = (next: PersonMode) => setMode(next)
  const close = () => setMode(null)
  return (
    <div className="flex flex-wrap gap-2" role="group" aria-label="Person actions">
      <Button type="button" variant="outline" disabled={busy} onClick={() => open('rename')}>Rename</Button>
      <Button type="button" variant="outline" disabled={busy} onClick={() => open('cover')}>Change cover</Button>
      <Button type="button" variant="outline" disabled={busy} onClick={() => open('merge')}>Merge</Button>
      <Button type="button" variant="outline" disabled={busy} onClick={() => open('hide')}>{person.hidden ? 'Show person' : 'Hide person'}</Button>
      {mode !== null && <PersonAction person={person} mode={mode} run={run} busy={busy} onClose={close} />}
    </div>
  )
}
