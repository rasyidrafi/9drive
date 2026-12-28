import { useId, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { EllipsisVertical, Eye, EyeOff, GitMerge, Link2Off, RotateCcw, Users } from 'lucide-react'
import { ActionMenu, MenuItem } from '@/components/ui/action-menu'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { personLabel, type Action, type DetachedIdentity, type Person, type Run } from './api'
import { plural } from './people-format'
import type { PersonDialogProps, PersonProps } from './people-types'
import { PersonChooser } from './person-chooser'
import { canLinkToIdentity } from './person-choice-policy'
import { DetachedIdentityChooser } from './detached-identity-chooser'
import { LinkPreviewPanel, type LinkPreviewAlbum } from './link-preview'
import { useLinkPreview } from './link-preview-state'
import { ProfileBadges } from './profile-labels'
import { useProfileLabels } from './profile-label-context'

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
    <Dialog open busy={form.saving} title={title} description={description} onClose={form.close}>
      <form onSubmit={(event) => { void form.submit(event) }}>
        <fieldset className="grid min-w-0 gap-3" disabled={busy || form.saving}>
          {children}
          {hasImpact && <p className="rounded-[10px] bg-inset p-3 text-sm break-words">{impact}</p>}
          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" variant="outline" onClick={form.close}>{hasSubmit ? 'Cancel' : 'Close'}</Button>
            {hasSubmit && <Button type="submit" loading={form.saving} disabled={action === null}>{submit}</Button>}
          </div>
        </fieldset>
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

type PersonMode = 'rename' | 'merge' | 'hide' | 'cover' | 'unlink'

const identityChoices = [['new', 'Create a separate person'], ['existing', 'Link to an existing person'], ['detached', 'Link to a saved name without an album']] as const
type IdentityChoice = typeof identityChoices[number][0]

function destinationFor({ choice, selected, detached, sourceProfileId }: {
  choice: IdentityChoice; selected: Person | null; detached: DetachedIdentity | null; sourceProfileId: string
}): LinkPreviewAlbum | null {
  if (choice === 'detached' && detached !== null && !detached.hidden) return { ...detached, coverId: null, profileIds: [] }
  if (choice === 'existing' && selected !== null && canLinkToIdentity(selected, sourceProfileId)) return selected
  return null
}

function namingAction({ choice, name, clusterId, identityId, preview }: {
  choice: IdentityChoice; name: string; clusterId: string; identityId?: string; preview: ReturnType<typeof useLinkPreview>['result']
}): Action | null {
  if (choice === 'new') {
    const trimmed = name.trim()
    return trimmed === '' ? null : { type: 'rename', personId: clusterId, name: trimmed }
  }
  if (identityId === undefined || preview?.state !== 'ready' || preview.preview.conflict) return null
  return { type: 'link', clusterId, identityId }
}

function IdentityChoiceField({ value, onChange }: { value: IdentityChoice; onChange: (choice: IdentityChoice) => void }) {
  const group = useId()
  return <fieldset className="grid gap-2 text-sm">
    <legend className="sr-only">How to name this model group</legend>
    {identityChoices.map(([choice, label]) => <label key={choice} className="flex gap-2">
      <input type="radio" name={group} checked={value === choice} onChange={() => onChange(choice)} />{label}
    </label>)}
  </fieldset>
}

function useNamingChoice(person: Person, revision: number | null) {
  const [choice, setChoice] = useState<IdentityChoice>('new')
  const [name, setName] = useState('')
  const [selected, setSelected] = useState<Person | null>(null)
  const [detached, setDetached] = useState<DetachedIdentity | null>(null)
  const sourceProfileId = person.profileIds[0]
  const target = useMemo(() => destinationFor({ choice, selected, detached, sourceProfileId }), [choice, selected, detached, sourceProfileId])
  const clusterId = person.id
  const request = useMemo(() => target === null || revision === null ? null : { identityId: target.id, clusterId, revision }, [target, clusterId, revision])
  const preview = useLinkPreview(request)
  const action = namingAction({ choice, name, clusterId, identityId: target?.id, preview: preview.result })
  const changeChoice = (next: IdentityChoice) => { setChoice(next); setSelected(null); setDetached(null) }
  return { choice, changeChoice, name, setName, selected, setSelected, detached, setDetached, target, preview, action }
}

function NewIdentity({ person, revision, ...shared }: PersonDialogProps) {
  const naming = useNamingChoice(person, revision)
  const { choice, target, action, preview } = naming
  const impact = choice === 'new'
    ? 'This creates a separate person. People can have the same name without being linked.'
    : 'Future members of this model group will also appear in the linked album.'
  return <ActionDialog {...shared} title="Name group" submit={choice === 'new' ? 'Create person' : 'Link group'} action={action} impact={impact}>
    <IdentityChoiceField value={choice} onChange={naming.changeChoice} />
    {choice === 'new' && <NameField value={naming.name} onChange={naming.setName} />}
    {choice === 'existing' && <PersonChooser exclude={[]} selected={naming.selected} onSelect={naming.setSelected} linkFromProfileId={person.profileIds[0]} />}
    {choice === 'detached' && <DetachedIdentityChooser selected={naming.detached} onSelect={naming.setDetached} />}
    {target !== null && revision !== null && <LinkPreviewPanel source={person} target={target} state={preview} />}
  </ActionDialog>
}

function RenamePerson({ person, ...shared }: PersonDialogProps) {
  const [name, setName] = useState(person.name ?? '')
  const trimmedName = name.trim()
  const action = trimmedName !== '' && trimmedName !== person.name ? { type: 'rename' as const, personId: person.clusterIds[0], name: trimmedName } : null
  return <ActionDialog {...shared} title="Rename person" description={personLabel(person)} submit="Save name" action={action}
    impact="The name changes for every linked group. This doesn’t confirm any faces or change grouping.">
    <NameField value={name} onChange={setName} />
  </ActionDialog>
}

function MergePeople({ person, ...shared }: PersonDialogProps) {
  const [target, setTarget] = useState<Person | null>(null)
  const label = personLabel(person)
  const action: Action | null = target === null ? null : { type: 'merge', sourceId: person.id, personId: target.id }
  const impact = target === null ? undefined : `${label} (${plural(person.photoCount, 'photo')}) will no longer appear separately. ${personLabel(target)} (${plural(target.photoCount, 'photo')} before merging) keeps its name and any valid manual cover${target.hidden ? ' and stays hidden' : ''}. Shared photos count only once. Automatic placements aren’t confirmed, and conflicting face rejections can block the merge.`
  return <ActionDialog {...shared} title="Merge people" description={`Choose the person to keep. The faces in ${label} will be merged into that group.`} submit="Merge people" action={action} impact={impact}>
    <PersonChooser exclude={[person.id]} selected={target} onSelect={setTarget} profileId={person.profileIds[0]}
      mergeFromIdentityId={person.identityId} />
  </ActionDialog>
}

function HidePerson({ person, ...shared }: PersonDialogProps) {
  const label = person.hidden ? 'Show person' : 'Hide person'
  const impact = person.hidden
    ? 'All linked groups for this person will appear in People and search again.'
    : 'All linked groups will move to the Hidden view. No photos or face decisions will be deleted.'
  return <ActionDialog {...shared} title={label} description={personLabel(person)} submit={label}
    action={{ type: 'hide', personId: person.clusterIds[0], hidden: !person.hidden }} impact={impact} />
}

function CoverPerson({ person, ...shared }: PersonDialogProps) {
  const action: Action | null = person.manualCover ? { type: 'cover', personId: person.clusterIds[0], faceId: null } : null
  return <ActionDialog {...shared} title="Change cover" description="Choose Set as cover from a photo’s actions to pick a cover for this person."
    submit={person.manualCover ? 'Use automatic cover' : undefined} action={action}
    impact={person.manualCover ? 'People will choose the cover automatically from available faces in this group.' : 'This person already uses an automatic cover.'} />
}

function UnlinkPerson({ person, ...shared }: PersonDialogProps) {
  const [reveal, setReveal] = useState(false)
  const action: Action | null = !person.hidden || reveal ? { type: 'unlink', clusterId: person.id, ...(reveal ? { revealHidden: true } : {}) } : null
  return <ActionDialog {...shared} title="Unlink model group" description={personLabel(person)} submit="Unlink group" action={action}
    impact="This group will appear separately without a name. Its photos and review decisions stay intact. Other linked groups are not changed. If this is the last group, the saved name remains under Manage saved names in People settings.">
    <ProfileBadges profileIds={person.profileIds} />
    {person.hidden && <label className="flex gap-2 text-sm"><input type="checkbox" checked={reveal} onChange={event => setReveal(event.target.checked)} />I understand this reveals this model group in People.</label>}
  </ActionDialog>
}

export function PersonAction({ person, mode, ...shared }: PersonDialogProps & { mode: PersonMode }) {
  switch (mode) {
    case 'rename': return person.identityId === null && !person.hidden ? <NewIdentity person={person} {...shared} /> : <RenamePerson person={person} {...shared} />
    case 'hide': return <HidePerson person={person} {...shared} />
    case 'cover': return <CoverPerson person={person} {...shared} />
    case 'merge': return <MergePeople person={person} {...shared} />
    case 'unlink': return <UnlinkPerson person={person} {...shared} />
  }
}

export function PersonActionMenu({ person, revision, run, busy, onBrowse }: PersonProps & { onBrowse: (profileId: string) => void }) {
  const [menu, setMenu] = useState<{ left: number; top: number } | null>(null)
  const [mode, setMode] = useState<PersonMode | null>(null)
  const labelFor = useProfileLabels()
  const open = (next: PersonMode) => { setMenu(null); setMode(next) }
  return <>
    <Button type="button" variant="ghost" size="icon" disabled={busy} aria-label="Person actions" onClick={event => {
      const rect = event.currentTarget.getBoundingClientRect()
      setMenu({ left: rect.left, top: rect.bottom })
    }}><EllipsisVertical size={18} aria-hidden="true" /></Button>
    {menu !== null && <ActionMenu x={menu.left} y={menu.top} label="Person actions" onClose={() => setMenu(null)}>
      <MenuItem icon={person.hidden ? Eye : EyeOff} label={person.hidden ? 'Show person' : 'Hide person'} onClick={() => open('hide')} />
      {person.manualCover && <MenuItem icon={RotateCcw} label="Use automatic cover" onClick={() => open('cover')} />}
      {person.kind === 'cluster' && <MenuItem icon={GitMerge} label="Merge people" onClick={() => open('merge')} />}
      {person.kind === 'cluster' && person.identityId !== null && <MenuItem icon={Link2Off} label="Unlink group" onClick={() => open('unlink')} />}
      {person.profileIds.map(profileId => <MenuItem key={profileId} icon={Users} label={person.profileIds.length === 1 ? 'Browse group' : `Browse group: ${labelFor(profileId)}`} onClick={() => { setMenu(null); onBrowse(profileId) }} />)}
    </ActionMenu>}
    {mode !== null && <PersonAction person={person} revision={revision} mode={mode} run={run} busy={busy} onClose={() => setMode(null)} />}
  </>
}

export function PersonButtons({ person, revision, run, busy }: PersonProps) {
  const [mode, setMode] = useState<PersonMode | null>(null)
  const open = (next: PersonMode) => setMode(next)
  const close = () => setMode(null)
  return (
    <div className="flex flex-wrap gap-2" role="group" aria-label="Person actions">
      <Button type="button" variant="outline" disabled={busy} onClick={() => open('rename')}>{person.identityId === null ? 'Name group' : 'Rename'}</Button>
      <Button type="button" variant="outline" disabled={busy} onClick={() => open('cover')}>Change cover</Button>
      {person.kind === 'cluster' && <Button type="button" variant="outline" disabled={busy} onClick={() => open('merge')}>Merge</Button>}
      {person.kind === 'cluster' && person.identityId !== null && <Button type="button" variant="outline" disabled={busy} onClick={() => open('unlink')}>Unlink group</Button>}
      <Button type="button" variant="outline" disabled={busy} onClick={() => open('hide')}>{person.hidden ? 'Show person' : 'Hide person'}</Button>
      {mode !== null && <PersonAction person={person} revision={revision} mode={mode} run={run} busy={busy} onClose={close} />}
    </div>
  )
}
