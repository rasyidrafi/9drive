import { useId, useState } from 'react'
import { personLabel, type Action, type Face, type Person, type Run } from './api'
import { ActionDialog, NameField } from './person-dialogs'
import { PersonChooser, type CurrentPerson } from './person-chooser'
import { plural, sameSelectedPerson } from './people-format'
import type { FaceDialogProps, FaceMode } from './people-types'
import Thumbnail from './thumbnail'

type SharedDialog = { description: string; run: Run; busy: boolean; onClose: () => void }
export type Destination = 'unassigned' | 'existing' | 'new'

function movingDecision(faces: readonly Face[], target: Person): boolean {
  return faces.some((face) => face.personId !== null && face.personId !== target.id)
}
function destinationChoice(mode: FaceMode, destination: Destination | null): Destination | null {
  if (mode === 'move') return 'existing'
  if (mode === 'create') return 'new'
  return mode === 'split' ? destination : null
}

export function buildDestinationAction({ choice, ids, target, newPerson }: {
  choice: Destination | null; ids: string[]; target: Person | null; newPerson: string
}): Action | null {
  if (choice === 'unassigned') return { type: 'split', ids }
  if (choice === 'new') return { type: 'create', ids, ...(newPerson !== '' ? { name: newPerson } : {}) }
  if (choice === 'existing' && target !== null) return { type: 'move', ids, personId: target.id }
  return null
}

function destinationNameFor({ choice, target, newPerson }: {
  choice: Destination | null; target: Person | null; newPerson: string
}): string | null {
  if (choice === 'new') return newPerson !== '' ? newPerson : 'a new unnamed person'
  return target === null ? null : personLabel(target)
}

function excludedPeople({ faces, mode, candidate }: {
  faces: readonly Face[]; mode: FaceMode; candidate: Person | null
}): string[] {
  const sourceId = faces.at(0)?.personId ?? null
  const excluded = mode === 'move' && sourceId !== null && faces.every((face) => face.personId === sourceId) ? [sourceId] : []
  if (mode === 'move' && candidate !== null) excluded.push(candidate.id)
  return excluded
}

function destinationImpact({ choice, target, grouped, name }: {
  choice: Destination | null; target: Person | null; grouped: boolean; name: string | null
}): string | undefined {
  const otherFaces = 'Other faces in the same photos won’t move.'
  if (choice === 'unassigned') return `The selected faces will leave their current group and won’t be automatically matched back to it. ${otherFaces}`
  if (name === null) return undefined
  const hidden = choice === 'existing' && target !== null && target.hidden ? ' That person will stay hidden.' : ''
  const regrouped = grouped ? ' Faces moved from another group will be rejected for their previous group.' : ''
  return `The selected faces will be confirmed for ${name}.${hidden}${regrouped} ${otherFaces}`
}

function destinationSubmit(choice: Destination | null): string {
  if (choice === 'new') return 'Create person'
  if (choice === 'existing') return 'Move faces'
  return choice === 'unassigned' ? 'Unassign faces' : 'Split faces'
}

function decisionImpact({ confirm, label, moving }: { confirm: boolean; label: string; moving: boolean }): string {
  if (!confirm) return `These faces won’t be automatically matched to ${label} again. Any selected face already in this group will be removed from it. This doesn’t assign anyone else.`
  const moved = moving ? ' Faces moved from another group will be rejected for their previous group.' : ''
  return `These faces will be confirmed as ${label} and used as matching examples.${moved} Other faces in the same photos won’t change.`
}

function DecisionAction({ faces, candidate, selectedPerson, ids, mode, description, run, busy, onClose }: {
  faces: Face[]; candidate: Person | null; selectedPerson: Person | null; ids: string[]
  mode: 'confirm' | 'reject'; description: string; run: Run; busy: boolean; onClose: () => void
}) {
  const decisionTarget = selectedPerson ?? candidate
  if (decisionTarget === null || decisionTarget.kind !== 'cluster' || decisionTarget.profileIds[0] !== faces[0]?.profileId) return null
  const confirm = mode === 'confirm'
  const label = personLabel(decisionTarget)
  const moving = movingDecision(faces, decisionTarget)
  const action: Action = { type: confirm && moving ? 'move' : mode, ids, personId: decisionTarget.id }
  return <ActionDialog title={confirm ? `Confirm for ${label}` : `Reject for ${label}`} description={description} run={run} busy={busy} onClose={onClose}
    submit={confirm ? 'Confirm faces' : 'Reject faces'} action={action} impact={decisionImpact({ confirm, label, moving })} />
}

function SkipAction({ ids, description, run, busy, onClose }: SharedDialog & { ids: string[] }) {
  return <ActionDialog title="Dismiss review" description={description} run={run} busy={busy} onClose={onClose} submit="Dismiss"
    action={{ type: 'skip', ids }} impact="These faces will leave Review without confirming or rejecting a match. You can still correct them manually." />
}

function CoverFaceAction({ selectedPerson, ids, description, run, busy, onClose }: SharedDialog & { selectedPerson: Person | null; ids: string[] }) {
  const faceId = ids.at(0)
  if (selectedPerson === null || faceId === undefined || faceId === '' || ids.length !== 1) return null
  return <ActionDialog title="Use as cover" description={description} run={run} busy={busy} onClose={onClose} submit="Use as cover"
    action={{ type: 'cover', personId: selectedPerson.id, faceId }}
    impact={`The selected face will be the cover for ${personLabel(selectedPerson)}. Its match decision won’t change.`}>
    <Thumbnail id={faceId} alt="Selected face for the cover" className="size-24 rounded-xl bg-inset object-cover" />
  </ActionDialog>
}

export function DestinationChooser({ mode, choice, target, name, excluded, profileId, onDestination, onTarget, onName, source, allowUnassign = true }: {
  source?: CurrentPerson; allowUnassign?: boolean
  mode: FaceMode; choice: Destination | null; target: Person | null; name: string; excluded: string[]
  profileId: string
  onDestination: (value: Destination) => void; onTarget: (person: Person | null) => void; onName: (value: string) => void
}) {
  const destinationId = useId()
  const radios = [['unassigned', 'Unassigned'], ['existing', 'Existing person'], ['new', 'New person']] as const
  return (
    <>
      {mode === 'split' && (
        <fieldset className="flex flex-wrap gap-2">
          <legend className="mb-1 text-sm font-semibold">Destination</legend>
          {radios.filter(([value]) => allowUnassign || value !== 'unassigned').map(([value, label]) => (
            <label key={value} className="flex min-h-10 items-center gap-2 rounded-[10px] border border-line px-2 text-sm has-checked:bg-selected">
              <input type="radio" name={destinationId} checked={choice === value} onChange={() => onDestination(value)} className="accent-primary" />
              {label}
            </label>
          ))}
        </fieldset>
      )}
      {choice === 'existing' && <PersonChooser source={source} exclude={excluded} selected={target} onSelect={onTarget} profileId={profileId} />}
      {choice === 'new' && <NameField value={name} onChange={onName} optional />}
    </>
  )
}

function DestinationAction({ faces, candidate, ids, grouped, mode, description, run, busy, onClose, source }: {
  source?: Person
  faces: Face[]; candidate: Person | null; ids: string[]; grouped: boolean
  mode: FaceMode; description: string; run: Run; busy: boolean; onClose: () => void
}) {
  const [target, setTarget] = useState<Person | null>(null)
  const [name, setName] = useState('')
  const [destination, setDestination] = useState<Destination | null>(source ? 'existing' : null)
  const profileId = faces[0].profileId
  const choice = destinationChoice(mode, destination)
  const newPerson = name.trim()
  const action = buildDestinationAction({ choice, ids, target, newPerson })
  const nameText = destinationNameFor({ choice, target, newPerson })
  const excluded = excludedPeople({ faces, mode, candidate })
  const impact = destinationImpact({ choice, target, grouped, name: nameText })
  const splitTitle = grouped ? 'Split faces' : 'Move / create faces'
  const submit = choice === null ? splitTitle : destinationSubmit(choice)
  const title = mode === 'create' ? 'Create person' : mode === 'move' ? 'Move faces' : splitTitle
  const chooseDestination = (value: Destination) => { setDestination(value); setTarget(null) }
  return (
    <ActionDialog title={title} description={description} run={run} busy={busy} onClose={onClose} submit={submit} action={action} impact={impact}>
      <DestinationChooser mode={mode} choice={choice} target={target} name={name} excluded={excluded} profileId={profileId} source={source} allowUnassign={grouped}
        onDestination={chooseDestination} onTarget={setTarget} onName={setName} />
    </ActionDialog>
  )
}

function FaceAction({ faces, person, candidate, mode, run, busy, onClose, description }: FaceDialogProps & { description: string }) {
  const ids = faces.map((face) => face.id)
  const selectedPerson = sameSelectedPerson(faces, person)
  const grouped = faces.some((face) => face.personId !== null)
  const shared = { description, run, busy, onClose }
  switch (mode) {
    case 'confirm':
    case 'reject':
      return <DecisionAction faces={faces} candidate={candidate} selectedPerson={selectedPerson} ids={ids} mode={mode} {...shared} />
    case 'skip':
      return <SkipAction ids={ids} {...shared} />
    case 'cover':
      return <CoverFaceAction selectedPerson={selectedPerson} ids={ids} {...shared} />
    case 'move':
    case 'split':
    case 'create':
      return <DestinationAction faces={faces} candidate={candidate} ids={ids} grouped={grouped} mode={mode} source={mode === 'split' ? selectedPerson ?? undefined : undefined} {...shared} />
  }
}

export function FaceActionWithDescription(props: FaceDialogProps) {
  const count = plural(props.faces.length, 'face')
  const photoCount = new Set(props.faces.map((face) => face.fileId)).size
  const description = `${count} selected across ${plural(photoCount, 'photo')}.`
  return <FaceAction {...props} description={description} />
}
