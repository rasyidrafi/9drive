import { useRef, useState, type FormEvent } from 'react'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { formatDate } from '@/lib/api'
import { StorageNotice } from '@/modules/storage/storage-ui'
import { faceDisclosure, isModelAgnosticTask, taskNames, type DraftGrant, type ImageWorker } from './machine-learning'
import { faceAnalysisPreset } from './machine-learning-workers'
import {
  usePagehideClose, useRegistrationRequest, useTokenExpiry, useWorkerDraft,
  type Registration, type WorkerDraftState,
} from './settings-ml-register-state'

const MAX_GRANTS = 32

function registrationTask(task: DraftGrant['task']): DraftGrant {
  if (task !== 'face.analysis') return { task, modelId: '', modelRevision: '' }
  const { modelId, modelRevision } = faceAnalysisPreset
  return { task, modelId, modelRevision }
}

function GrantRow({ grant, index, grantsLength, onUpdate, onRemove }: {
  grant: WorkerDraftState['grants'][number]
  index: number
  grantsLength: number
  onUpdate: (formId: number, fields: Partial<DraftGrant>) => void
  onRemove: (formId: number) => void
}) {
  const fixedModel = grant.task === 'face.analysis'
  return <fieldset className="storage-stack">
    <legend>Grant {index + 1}</legend>
    <label className="storage-field">Image task
      <select required value={grant.task} onChange={event => onUpdate(grant.formId, registrationTask(event.target.value as DraftGrant['task']))}>
        <option value="">Choose a task</option>
        {Object.entries(taskNames).map(([task, name]) => <option key={task} value={task}>{name}</option>)}
      </select>
    </label>
    {grant.task !== '' && (isModelAgnosticTask(grant.task)
      ? <p className="storage-meta">The worker reports its model when it connects.</p>
      : <div className="storage-columns">
        <label className="storage-field">Model ID<Input required={!fixedModel} readOnly={fixedModel} maxLength={96} autoCapitalize="off" spellCheck={false} value={grant.modelId} onChange={fixedModel ? undefined : event => onUpdate(grant.formId, { modelId: event.target.value })} /></label>
        <label className="storage-field">Model revision<Input required={!fixedModel} readOnly={fixedModel} maxLength={96} autoCapitalize="off" spellCheck={false} value={grant.modelRevision} onChange={fixedModel ? undefined : event => onUpdate(grant.formId, { modelRevision: event.target.value })} /></label>
      </div>)}
    {grantsLength > 1 && <Button type="button" variant="ghost" onClick={() => onRemove(grant.formId)}>Remove grant {index + 1}</Button>}
  </fieldset>
}

function RegisterWorkerForm({ draft, request, onClose }: {
  draft: ReturnType<typeof useWorkerDraft>
  request: ReturnType<typeof useRegistrationRequest>
  onClose: () => void
}) {
  const { error, saving, attemptFailed } = request
  const submit = (event: FormEvent) => { void request.register(event) }
  return <form className="storage-stack" autoComplete="off" onSubmit={submit}>
    <fieldset className="storage-stack" disabled={saving || attemptFailed}>
      <label className="storage-field">Worker name<Input required maxLength={80} value={draft.draft.name} onChange={event => draft.changeField('name', event.target.value)} /></label>
      <label className="storage-field">Maximum concurrent jobs<Input required type="number" min={1} max={8} step={1} value={draft.draft.maxConcurrency} onChange={event => draft.changeField('maxConcurrency', event.target.value)} /></label>
      {draft.draft.grants.map((grant, index) => <GrantRow key={grant.formId} grant={grant} index={index} grantsLength={draft.draft.grants.length} onUpdate={draft.updateGrant} onRemove={draft.removeGrant} />)}
      <Button type="button" variant="outline" disabled={draft.draft.grants.length >= MAX_GRANTS} onClick={draft.addGrant}>Add grant</Button>
      {draft.grantsFace && <label className="storage-check">
        <input type="checkbox" required checked={draft.faceConsent} onChange={event => draft.setFaceConsent(event.target.checked)} />
        I authorize this worker to analyze faces, including previously queued previews. {faceDisclosure}
      </label>}
    </fieldset>
    {error !== '' && <StorageNotice feedback={{ text: error, error: true }} />}
    <div className="storage-actions storage-actions--end">
      <Button type="button" variant="outline" onClick={onClose} disabled={saving}>{attemptFailed ? 'Close' : 'Cancel'}</Button>
      {!attemptFailed && <Button type="submit" disabled={saving || (draft.grantsFace && !draft.faceConsent)}>{saving ? 'Registering…' : 'Register worker'}</Button>}
    </div>
  </form>
}

function EnrollmentToken({ registration, saving, confirmation, tokenField, onClose }: {
  registration: Registration
  saving: boolean
  confirmation: React.RefObject<HTMLParagraphElement | null>
  tokenField: React.RefObject<HTMLLabelElement | null>
  onClose: () => void
}) {
  const [visible, setVisible] = useState(false)
  const token = registration.token
  const hasToken = token !== null && token !== ''
  return <div className="storage-stack">
    <p className="storage-meta" ref={confirmation} tabIndex={-1} role="status">{hasToken
      ? <>Use this token once to set up your worker. It expires <time dateTime={registration.expiresAt}>{formatDate(registration.expiresAt)}</time> and is invalidated if you revoke the worker.</>
      : 'The enrollment token has expired. If this worker is still pending, revoke it and register a replacement.'}</p>
    {hasToken && <>
      <p className="storage-meta">Closing this window hides the token permanently. If you lose it before enrolling, revoke the pending worker and register a replacement.</p>
      {visible && <label className="storage-field" ref={tokenField}>Enrollment token<Input readOnly defaultValue={token} autoComplete="off" spellCheck={false} onFocus={event => event.target.select()} /></label>}
    </>}
    <div className="storage-actions storage-actions--end">
      {hasToken && <Button type="button" variant="outline" aria-expanded={visible} onClick={() => setVisible(value => !value)}>{visible ? 'Hide token' : 'Reveal token'}</Button>}
      <Button type="button" onClick={() => { if (!saving) onClose() }}>Done</Button>
    </div>
  </div>
}

export function RegisterWorker({ onClose, onRegistered, onUnconfirmed }: {
  onClose: () => void
  onRegistered: (worker: ImageWorker) => void
  onUnconfirmed: () => void
}) {
  const draft = useWorkerDraft()
  const request = useRegistrationRequest({ draft: draft.draft, faceConsent: draft.faceConsent, onRegistered, onUnconfirmed })
  const confirmation = useRef<HTMLParagraphElement>(null)
  const tokenField = useRef<HTMLLabelElement>(null)
  usePagehideClose({ onClose, abort: request.abort, tokenField })
  useTokenExpiry({ expiresAt: request.registration?.expiresAt, confirmation, setRegistration: request.setRegistration })
  const close = () => { if (!request.saving) onClose() }
  const registration = request.registration
  return <Dialog open title={registration !== null ? 'One-time enrollment token' : 'Register worker'} className="storage-dialog" onClose={close}
    description={registration !== null ? 'The worker is pending until it enrolls. Registering it does not queue or process any images.' : 'Register a worker you trust. Any-model tasks enroll by task only; the worker supplies its actual model on its host. Image embedding and Face analysis must match exactly.'}>
    {registration !== null
      ? <EnrollmentToken registration={registration} saving={request.saving} confirmation={confirmation} tokenField={tokenField} onClose={close} />
      : <RegisterWorkerForm draft={draft} request={request} onClose={close} />}
  </Dialog>
}
