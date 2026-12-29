import { EyeOff, Unlink, UserPlus, Users } from 'lucide-react'
import { useRef, useState, type FormEvent, type ReactNode } from 'react'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import type { Person } from './api'
import { AssignmentChoiceRow, type AssignmentChoiceOption } from './assignment-choice-row'
import { PersonChooser, type CurrentPerson } from './person-chooser'
import { NameField } from './person-dialogs'

export type FaceAssignmentDestination = 'unassigned' | 'existing' | 'new' | 'ignore'
export type FaceAssignmentAction =
  | { type: 'unassign'; ids: string[] }
  | { type: 'create'; ids: string[]; name?: string }
  | { type: 'move'; ids: string[]; personId: string }

const baseChoices = ['unassigned', 'existing', 'new'] as const satisfies readonly FaceAssignmentDestination[]
type DestinationOption = AssignmentChoiceOption<FaceAssignmentDestination>
const destinationOptions: readonly DestinationOption[] = [
  ['unassigned', 'Unassign', { icon: Unlink }],
  ['existing', 'Existing person', { icon: Users, shortLabel: 'Existing' }],
  ['new', 'New person', { icon: UserPlus }],
  ['ignore', 'Ignore', { icon: EyeOff }],
]

function assignmentOptions({ choices, canUnassign, allowIgnore }: {
  choices: readonly FaceAssignmentDestination[]; canUnassign: boolean; allowIgnore: boolean
}): readonly DestinationOption[] {
  const values = choices.filter((value) => (value !== 'unassigned' || canUnassign) && (value !== 'ignore' || allowIgnore))
  const destinations = allowIgnore && !values.includes('ignore') ? [...values, 'ignore' as const] : values
  return destinations.map(value => destinationOptions.find(([choice]) => choice === value)).filter(row => row !== undefined)
}

function selectedDestination(choice: FaceAssignmentDestination | null, options: readonly DestinationOption[]) {
  return options.some(([value]) => value === choice) ? choice : null
}

function canUnassignFaces(ids: readonly string[], assigned: readonly boolean[]) {
  return ids.length > 0 && assigned.length === ids.length && assigned.every(Boolean)
}

function AssignmentFields({ choice, options, target, name, excluded, source, profileId, onChoice, onTarget, onName }: {
  choice: FaceAssignmentDestination | null
  options: readonly DestinationOption[]
  target: Person | null
  name: string
  excluded: string[]
  source?: CurrentPerson
  profileId: string
  onChoice: (value: FaceAssignmentDestination) => void
  onTarget: (person: Person | null) => void
  onName: (value: string) => void
}) {
  return <>
    <AssignmentChoiceRow<FaceAssignmentDestination> legend="Destination" options={options} value={choice} onChange={onChoice} />
    {choice === 'existing' && <PersonChooser source={source} exclude={excluded} selected={target} onSelect={onTarget} profileId={profileId} />}
    {choice === 'new' && <NameField value={name} onChange={onName} optional />}
    {choice === 'unassigned' && <p className="text-sm text-dim">The selected faces won’t be automatically matched back to their current group.</p>}
  </>
}

export function buildDestinationAction({ choice, ids, target, newPerson }: {
  choice: FaceAssignmentDestination | null
  ids: string[]
  target: Person | null
  newPerson: string
}): FaceAssignmentAction | null {
  if (choice === 'unassigned') return { type: 'unassign', ids }
  if (choice === 'new') return { type: 'create', ids, ...(newPerson !== '' ? { name: newPerson } : {}) }
  if (choice === 'existing' && target !== null) return { type: 'move', ids, personId: target.id }
  return null
}

function submitLabel(choice: FaceAssignmentDestination | null, emptyLabel: string): string {
  if (choice === 'unassigned') return 'Unassign faces'
  if (choice === 'existing') return 'Move faces'
  if (choice === 'new') return 'Create person'
  if (choice === 'ignore') return 'Continue to ignore'
  return emptyLabel
}

function useAssignmentSubmission({ busy, choice, action, onClose, onComplete, onIgnore, onSubmit }: {
  busy: boolean
  choice: FaceAssignmentDestination | null
  action: FaceAssignmentAction | null
  onClose: () => void
  onComplete?: () => void
  onIgnore: () => void
  onSubmit: (action: FaceAssignmentAction) => Promise<boolean>
}) {
  const [saving, setSaving] = useState(false)
  const [failed, setFailed] = useState(false)
  const inFlight = useRef(false)
  const close = () => { if (!inFlight.current) onClose() }

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (busy || inFlight.current) return
    if (choice === null) return
    if (choice === 'ignore') {
      onIgnore()
      return
    }
    if (action === null) return
    inFlight.current = true
    setSaving(true)
    setFailed(false)
    let ok = false
    try { ok = await onSubmit(action) } catch { ok = false }
    inFlight.current = false
    setSaving(false)
    if (ok) {
      onComplete?.()
      onClose()
    } else setFailed(true)
  }

  return { saving, failed, close, submit }
}

function AssignmentDialogView({ busy, description, title, form, selectedChoice, action, emptySubmitLabel, fields }: {
  busy: boolean
  description: string
  title: string
  form: ReturnType<typeof useAssignmentSubmission>
  selectedChoice: FaceAssignmentDestination | null
  action: FaceAssignmentAction | null
  emptySubmitLabel: string
  fields: ReactNode
}) {
  return (
    <Dialog open busy={form.saving} title={title} description={description} onClose={form.close} className="max-w-[30rem] p-4 sm:p-5">
      <form onSubmit={(event) => { void form.submit(event) }}>
        <fieldset className="grid min-w-0 gap-4" disabled={busy || form.saving}>
          {fields}
          <div className="flex flex-wrap justify-end gap-2 border-t border-line pt-3">
            <Button type="button" variant="outline" onClick={form.close}>Cancel</Button>
            <Button type="submit" loading={form.saving} disabled={selectedChoice !== 'ignore' && action === null}>
              {submitLabel(selectedChoice, emptySubmitLabel)}
            </Button>
          </div>
        </fieldset>
        {form.failed && <p role="alert" className="mt-2 text-sm text-danger">Couldn’t save this change. Check the current details before trying again.</p>}
      </form>
    </Dialog>
  )
}

export function FaceAssignmentDialog({
  ids,
  assigned,
  profileId,
  description,
  onClose,
  onComplete,
  onIgnore,
  onSubmit,
  busy,
  source,
  excluded = [],
  initialChoice = source ? 'existing' : null,
  choices = baseChoices,
  allowIgnore = true,
  title = 'Assign faces',
  emptySubmitLabel = 'Assign faces',
}: {
  ids: string[]
  assigned: readonly boolean[]
  profileId: string
  description: string
  onClose: () => void
  onComplete?: () => void
  onIgnore: () => void
  onSubmit: (action: FaceAssignmentAction) => Promise<boolean>
  busy: boolean
  source?: CurrentPerson
  excluded?: string[]
  initialChoice?: FaceAssignmentDestination | null
  choices?: readonly FaceAssignmentDestination[]
  allowIgnore?: boolean
  title?: string
  emptySubmitLabel?: string
}) {
  const [choice, setChoice] = useState<FaceAssignmentDestination | null>(initialChoice)
  const [target, setTarget] = useState<Person | null>(null)
  const [name, setName] = useState('')
  const options = assignmentOptions({ choices, canUnassign: canUnassignFaces(ids, assigned), allowIgnore })
  const selectedChoice = selectedDestination(choice, options)
  const action = buildDestinationAction({ choice: selectedChoice, ids, target, newPerson: name.trim() })
  const form = useAssignmentSubmission({ busy, choice: selectedChoice, action, onClose, onComplete, onIgnore, onSubmit })
  const fields = <AssignmentFields choice={selectedChoice} options={options} target={target} name={name} excluded={excluded} source={source}
    profileId={profileId} onChoice={value => { setChoice(value); setTarget(null) }} onTarget={setTarget} onName={setName} />
  return <AssignmentDialogView busy={busy} description={description} title={title} form={form} selectedChoice={selectedChoice}
    action={action} emptySubmitLabel={emptySubmitLabel} fields={fields} />
}
