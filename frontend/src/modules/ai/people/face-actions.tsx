import { useRef, useState, type FormEvent } from 'react'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { personLabel, type Action, type Face, type Person, type Run } from './api'
import { ActionDialog } from './person-dialogs'
import { FaceAssignmentDialog, type FaceAssignmentDestination } from './face-assignment-dialog'
import { plural, sameSelectedPerson } from './people-format'
import type { FaceDialogProps, FaceMode } from './people-types'
import Thumbnail from './thumbnail'

export { buildDestinationAction } from './face-assignment-dialog'
export type Destination = Exclude<FaceAssignmentDestination, 'ignore'>

type SharedDialog = { description: string; run: Run; busy: boolean; onClose: () => void }

function movingDecision(faces: readonly Face[], target: Person): boolean {
  return faces.some((face) => face.personId !== null && face.personId !== target.id)
}
function excludedPeople({ faces, mode, candidate }: {
  faces: readonly Face[]; mode: FaceMode; candidate: Person | null
}): string[] {
  const sourceId = faces.at(0)?.personId ?? null
  const excluded = mode === 'move' && sourceId !== null && faces.every((face) => face.personId === sourceId) ? [sourceId] : []
  if (mode === 'move' && candidate !== null) excluded.push(candidate.id)
  return excluded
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

type DispositionMode = Extract<FaceMode, 'ignore' | 'restore' | 'resume'>

function dispositionTitle(mode: DispositionMode) {
  if (mode === 'ignore') return 'Ignore faces?'
  if (mode === 'restore') return 'Restore faces?'
  return 'Resume matching?'
}

function dispositionSubmit(mode: DispositionMode) {
  if (mode === 'ignore') return 'Ignore faces'
  if (mode === 'restore') return 'Restore faces'
  return 'Resume matching'
}

function dispositionImpact(mode: DispositionMode) {
  if (mode === 'ignore') return 'These faces will be removed from their current people and excluded from automatic grouping and matching. You can restore them later from the Ignored tab. Other faces and original files won’t change.'
  if (mode === 'restore') return 'These faces will return to Unassigned and may be grouped automatically when matching evidence is available. Previous assignments won’t be restored.'
  return 'These faces will be considered for matching again when evidence is available.'
}

function selectionDescription(faces: readonly Face[]) {
  const count = plural(faces.length, 'face')
  const files = new Set(faces.map(face => face.fileId)).size
  const frames = faces.reduce((total, face) => total + (face.frameCount ?? 1), 0)
  const frameNote = frames > faces.length ? `, including ${plural(frames, 'sampled frame')}` : ''
  return `${count} selected across ${plural(files, 'file')}${frameNote}.`
}

function FaceDispositionDialog({ faces, mode, run, busy, onClose }: {
  faces: Face[]; mode: DispositionMode; run: Run; busy: boolean; onClose: () => void
}) {
  const action: Action = { type: mode, ids: faces.map(face => face.id) }
  const [saving, setSaving] = useState(false)
  const [failed, setFailed] = useState(false)
  const inFlight = useRef(false)
  const close = () => { if (!inFlight.current) onClose() }

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (busy || inFlight.current) return
    inFlight.current = true
    setSaving(true)
    setFailed(false)
    let ok = false
    try { ok = await run(action) } catch { ok = false }
    inFlight.current = false
    setSaving(false)
    if (ok) onClose()
    else setFailed(true)
  }

  return (
    <Dialog open busy={saving} title={dispositionTitle(mode)} description={selectionDescription(faces)} onClose={close}>
      <form onSubmit={event => { void submit(event) }}>
        <fieldset disabled={busy || saving} className="grid min-w-0 gap-3">
          <p className="rounded-[10px] bg-inset p-3 text-sm break-words">{dispositionImpact(mode)}</p>
          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" variant="outline" onClick={close}>Cancel</Button>
            <Button type="submit" variant={mode === 'ignore' ? 'danger' : 'default'} loading={saving}>{dispositionSubmit(mode)}</Button>
          </div>
        </fieldset>
        {failed && <p role="alert" className="mt-2 text-sm text-danger">Couldn’t save this change. Check the current details before trying again.</p>}
      </form>
    </Dialog>
  )
}

function FaceDispositionAction({ faces, mode, run, busy, onClose }: SharedDialog & { faces: Face[]; mode: DispositionMode }) {
  const targets = mode === 'resume' ? faces.filter(face => face.skipped) : faces
  if (targets.length === 0) return null
  return <FaceDispositionDialog faces={targets} mode={mode} run={run} busy={busy} onClose={onClose} />
}

function DestinationAction({ faces, candidate, grouped, mode, description, run, busy, onClose, source, onIgnore }: {
  source?: Person
  faces: Face[]; candidate: Person | null; grouped: boolean
  mode: FaceMode; description: string; run: Run; busy: boolean; onClose: () => void
  onIgnore: () => void
}) {
  const first = faces.at(0)
  if (first === undefined) return null
  const profileId = first.profileId
  const excluded = excludedPeople({ faces, mode, candidate })
  const splitTitle = grouped ? 'Split faces' : 'Move / create faces'
  const title = mode === 'create' ? 'Create person' : mode === 'move' ? 'Move faces' : splitTitle
  const initialChoice = mode === 'move' ? 'existing' : mode === 'create' ? 'new' : source ? 'existing' : null
  return <FaceAssignmentDialog ids={faces.map(face => face.id)} assigned={faces.map(face => face.personId !== null)} profileId={profileId}
    description={description} onClose={onClose} onIgnore={onIgnore} onSubmit={action => run(action)} busy={busy}
    source={source} excluded={excluded} initialChoice={initialChoice} grouped={grouped} title={title}
    emptySubmitLabel={splitTitle} />
}

type FaceCoreMode = Exclude<FaceMode, 'ignore' | 'restore' | 'resume'>

function FaceCoreAction({ faces, person, candidate, mode, run, busy, onClose, description, onIgnore }: Omit<FaceDialogProps, 'mode'> & { mode: FaceCoreMode; description: string; onIgnore: () => void }) {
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
      return <DestinationAction faces={faces} candidate={candidate} grouped={grouped} mode={mode} source={mode === 'split' ? selectedPerson ?? undefined : undefined} onIgnore={onIgnore} {...shared} />
  }
}

function isDispositionMode(mode: FaceMode): mode is DispositionMode {
  return mode === 'ignore' || mode === 'restore' || mode === 'resume'
}

function FaceActionFlow({ mode, ...props }: FaceDialogProps & { description: string }) {
  const [currentMode, setCurrentMode] = useState(mode)
  if (isDispositionMode(currentMode)) return <FaceDispositionAction {...props} mode={currentMode} />
  return <FaceCoreAction {...props} mode={currentMode} onIgnore={() => setCurrentMode('ignore')} />
}

export function FaceActionWithDescription(props: FaceDialogProps) {
  const count = plural(props.faces.length, 'face')
  const photoCount = new Set(props.faces.map((face) => face.fileId)).size
  const description = `${count} selected across ${plural(photoCount, 'photo')}.`
  const key = JSON.stringify([props.mode, props.faces.map(face => face.id)])
  return <FaceActionFlow key={key} {...props} description={description} />
}
