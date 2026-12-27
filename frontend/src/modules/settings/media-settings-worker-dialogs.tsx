import { AlertTriangle } from 'lucide-react'
import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { StorageNotice } from '@/modules/storage/storage-ui'
import {
  mediaTasks,
  type MediaTask,
  type MediaWorker,
  type MediaWorkerConfig,
  type MediaWorkerDraft,
  type MediaWorkerRegistration,
  type MediaWorkerStatus,
} from './media'
import { mediaTaskLabel } from './media-settings-labels'
import { useRegisterWorkerForm } from './media-settings-workers-state'

function RegisterTaskChoices({ registeredTasks, onToggle }: {
  registeredTasks: Set<MediaTask>
  onToggle: (task: MediaTask, checked: boolean) => void
}) {
  return <fieldset className="settings-media-task-choices">
    <legend className="font-semibold">Approved tasks</legend>
    {mediaTasks.map((task) => <label key={task} className="storage-check items-start">
      <input type="checkbox" checked={registeredTasks.has(task)} onChange={(event) => onToggle(task, event.target.checked)} />
      <span>
        <strong className="block font-semibold">{mediaTaskLabel(task)}</strong>
        <span className="storage-meta block">{task === 'image.thumbnail'
          ? 'Read image content to generate thumbnails.'
          : 'Read video content to extract representative thumbnail frames.'}</span>
      </span>
    </label>)}
  </fieldset>
}

export function RegisterWorkerDialog({ validateDraft, onSubmit, onRegistered, onFailed, onClose, submitLabel }: {
  validateDraft: (draft: MediaWorkerDraft) => MediaWorkerConfig | string
  onSubmit: (config: MediaWorkerConfig) => Promise<MediaWorkerRegistration>
  onRegistered: (registration: MediaWorkerRegistration) => void
  onFailed: () => void
  onClose: () => void
  submitLabel: string
}) {
  const form = useRegisterWorkerForm({ validateDraft, onSubmit, onRegistered, onFailed })
  const [trusted, setTrusted] = useState(false)
  function close() {
    if (form.registering) return
    onClose()
  }
  return <Dialog open busy={form.registering} title="Register external worker"
    description="External workers run thumbnail jobs outside this server and need explicit approval for source access."
    className="storage-dialog" onClose={close}>
    <form className="storage-stack" autoComplete="off" onSubmit={(event) => { if (!trusted) { event.preventDefault(); return } void form.submit(event) }}>
      <fieldset className="storage-stack" disabled={form.registering || form.failed}>
        <label className="storage-field">Worker name<Input required maxLength={80} value={form.draft.name}
          onChange={(event) => form.changeName(event.target.value)} /></label>
        <RegisterTaskChoices registeredTasks={form.registeredTasks} onToggle={form.toggleTask} />
        <label className="storage-field">Maximum concurrent jobs<Input required type="number" min={1} max={8} step={1}
          value={form.draft.maxConcurrency} onChange={(event) => form.changeConcurrency(event.target.value)} /></label>
        <div className="settings-media-warning" role="note">
          <AlertTriangle size={17} aria-hidden="true" />
          <p>External workers receive lease-scoped access to the original image or video content for the tasks you approve. They never receive your storage credentials. Only register software you trust.</p>
        </div>
        <label className="storage-check"><input type="checkbox" required checked={trusted} onChange={event => setTrusted(event.target.checked)} /> I trust this worker with the approved source content.</label>
      </fieldset>
      <StorageNotice feedback={form.error !== '' ? { text: form.error, error: true } : null} />
      <div className="storage-actions storage-actions--end">
        <Button type="button" variant="outline" disabled={form.registering} onClick={close}>{form.failed ? 'Close' : 'Cancel'}</Button>
        {!form.failed && <Button type="submit" loading={form.registering}>{submitLabel}</Button>}
      </div>
    </form>
  </Dialog>
}

export function RevokeWorkerDialog({ target, changingWorker, readBlocked, error, onChange, onCancel }: {
  target: MediaWorker | null; changingWorker: string | null; readBlocked: boolean; error: string
  onChange: (worker: MediaWorker, status: MediaWorkerStatus) => void; onCancel: () => void
}) {
  const busy = changingWorker !== null
  return <Dialog open={target !== null} title="Revoke worker?"
    description="This permanently disables the worker’s credentials. To reconnect it, register a new worker."
    className="storage-dialog" busy={busy} onClose={onCancel}>
    {target !== null && <div className="storage-stack">
      <p className="storage-inset font-semibold">{target.name}</p>
      <p className="storage-meta">Any job leased by this worker is released to another eligible worker. No new jobs are granted to it.</p>
      {error !== '' && <StorageNotice feedback={{ text: error, error: true }} />}
      <div className="storage-actions storage-actions--end">
        <Button type="button" variant="outline" disabled={busy} onClick={onCancel}>Cancel</Button>
        <Button type="button" variant="danger" disabled={busy || readBlocked}
          loading={changingWorker === target.id} onClick={() => onChange(target, 'revoked')}>Revoke worker</Button>
      </div>
    </div>}
  </Dialog>
}
