import { AlertTriangle } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { StorageNotice } from '@/modules/storage/storage-ui'
import {
  type CompressionTask,
  compressionTaskLabel,
  compressionTasks,
  MAX_COMPRESSION_WORKER_NAME_LENGTH,
} from './compression'
import type { useCompressionRegistration } from './compression-workers-registration-state'
import { WorkerTokenDialog } from './worker-token-dialog'

type Registration = ReturnType<typeof useCompressionRegistration>

export function CompressionRegistrationDialogs({ registration }: { registration: Registration }) {
  const { token, open, closeRegister } = registration
  return (
    <>
      <Dialog
        busy={registration.attempt.pending}
        open={open}
        title="Register compression worker"
        description="External workers process leased compression jobs and need approved task grants."
        className="storage-dialog"
        onClose={closeRegister}
      >
        <CompressionRegistrationForm registration={registration} />
      </Dialog>
      <WorkerTokenDialog
        copyState={token.copyState}
        onCopy={() => void token.copy()}
        onClose={() => token.show(null)}
        worker={
          token.issued && {
            ...token.issued,
            detail: 'External compression worker · token shown once',
          }
        }
      />
    </>
  )
}

function CompressionRegistrationForm({ registration }: { registration: Registration }) {
  const {
    draft,
    trusted,
    setTrusted,
    error,
    attempt: { pending, failure },
    updateDraft,
    toggleTask,
    submit,
    closeRegister,
  } = registration
  const failed = Boolean(failure)
  return (
    <form className="storage-stack" autoComplete="off" onSubmit={submit}>
      <fieldset className="storage-stack" disabled={pending || failed}>
        <label className="storage-field">
          Worker name
          <Input
            required
            maxLength={MAX_COMPRESSION_WORKER_NAME_LENGTH}
            value={draft.name}
            onChange={(event) => updateDraft({ name: event.target.value })}
          />
        </label>
        <CompressionTaskChoices tasks={draft.tasks} toggleTask={toggleTask} />
        <div className="settings-compression-warning" role="note">
          <AlertTriangle size={17} aria-hidden="true" />
          <p>
            Compression workers receive lease-scoped access to original image and video content for
            the approved tasks. They never receive storage credentials. Only register software you
            trust.
          </p>
        </div>
        <label className="storage-check"><input type="checkbox" required checked={trusted} onChange={event => setTrusted(event.target.checked)} /> I trust this worker with the approved source content.</label>
      </fieldset>
      <StorageNotice feedback={error ? { text: error, error: true } : null} />
      <div className="storage-actions storage-actions--end">
        <Button type="button" variant="outline" disabled={pending} onClick={closeRegister}>
          {failed ? 'Close' : 'Cancel'}
        </Button>
        {!failed && (
          <Button type="submit" loading={pending}>
            Register worker
          </Button>
        )}
      </div>
    </form>
  )
}

function CompressionTaskChoices({
  tasks,
  toggleTask,
}: {
  tasks: CompressionTask[]
  toggleTask: (task: CompressionTask, checked: boolean) => void
}) {
  const selected = new Set(tasks)
  return (
    <fieldset className="settings-compression-task-choices">
      <legend className="font-semibold">Approved tasks</legend>
      {compressionTasks.map((task) => {
        const isImage = task === 'image.compress'
        return (
          <label key={task} className="storage-check items-start">
            <input
              type="checkbox"
              value={task}
              checked={selected.has(task)}
              onChange={(event) => toggleTask(task, event.target.checked)}
            />
            <span>
              <strong className="block font-semibold">{compressionTaskLabel(task)}</strong>
              <span className="storage-meta block">
                {isImage
                  ? 'Allow this worker to read and compress images. The original remains unchanged while the worker verifies and recovers media.'
                  : 'Allow this worker to read and compress videos. The original remains unchanged while the worker verifies and recovers media.'}
              </span>
            </span>
          </label>
        )
      })}
    </fieldset>
  )
}
