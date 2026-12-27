import { AlertTriangle } from 'lucide-react'
import { useId } from 'react'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { StorageNotice } from '@/modules/storage/storage-ui'
import {
  MAX_PROCESSING_WORKER_NAME_LENGTH,
  processingTaskAccessKind,
  processingTaskAccessLabel,
  processingTaskAccessSummary,
  processingTaskDescription,
  processingTaskLabel,
  processingTasks,
  type ProcessingTask,
} from './processing-workers'
import type { useProcessingRegistration } from './processing-workers-state'
import { WorkerTokenDialog } from './worker-token-dialog'

type Registration = ReturnType<typeof useProcessingRegistration>

export function ProcessingRegistrationDialogs({ registration }: { registration: Registration }) {
  const { token, open, closeRegister } = registration
  return (
    <>
      <Dialog
        busy={registration.attempt.pending}
        open={open}
        title="Register processing worker"
        description="External workers process leased processing tasks and need approved task grants."
        className="storage-dialog"
        onClose={closeRegister}
      >
        <ProcessingRegistrationForm registration={registration} />
      </Dialog>
      <WorkerTokenDialog
        tokenInputId="processing-worker-token"
        copyState={token.copyState}
        onCopy={() => void token.copy()}
        onClose={() => token.show(null)}
        worker={
          token.issued && {
            ...token.issued,
            detail: 'External processing worker · token shown once',
          }
        }
      />
    </>
  )
}

function ProcessingRegistrationForm({ registration }: { registration: Registration }) {
  const trustId = useId()
  const {
    draft,
    error,
    attempt: { pending, failure },
    updateDraft,
    toggleTask,
    submit,
    closeRegister,
  } = registration
  const failed = Boolean(failure)
  const access = processingTaskAccessSummary(draft.tasks)
  const accessPhrase =
    access === '' ? 'sensitive original media or face data' : access
  return (
    <form className="storage-stack" autoComplete="off" onSubmit={submit}>
      <fieldset className="storage-stack" disabled={pending || failed}>
        <label className="storage-field">
          Worker name
          <Input
            required
            maxLength={MAX_PROCESSING_WORKER_NAME_LENGTH}
            value={draft.name}
            onChange={(event) => updateDraft({ name: event.target.value })}
          />
        </label>
        <ProcessingTaskChoices availableTasks={registration.availableTasks} tasks={draft.tasks} toggleTask={toggleTask} />
        <div className="settings-processing-warning" role="note">
          <AlertTriangle size={17} aria-hidden="true" />
          <p>
            Processing workers receive lease-scoped access to original media or face data for the
            approved tasks. They never receive storage credentials. Only register software you
            trust.
          </p>
        </div>
        <label className="storage-check items-start" aria-labelledby={`${trustId}-label`}>
          <input
            type="checkbox"
            aria-labelledby={`${trustId}-label`}
            aria-describedby={`${trustId}-description`}
            name="trusted"
            value="trusted"
            checked={draft.trusted}
            onChange={(event) => updateDraft({ trusted: event.target.checked })}
          />
          <span>
            <strong id={`${trustId}-label`} className="block font-semibold">
              Trust this worker and confirm sensitive grants
            </strong>
            <span id={`${trustId}-description`} className="storage-meta block">
              I confirm this worker may receive {accessPhrase} for the selected tasks.
            </span>
          </span>
        </label>
      </fieldset>
      <StorageNotice feedback={error !== '' ? { text: error, error: true } : null} />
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

function ProcessingTaskChoices({
  availableTasks,
  tasks,
  toggleTask,
}: {
  availableTasks: readonly string[]
  tasks: ProcessingTask[]
  toggleTask: (task: ProcessingTask, checked: boolean) => void
}) {
  const selected = new Set(tasks)
  return (
    <fieldset className="settings-processing-task-choices">
      <legend className="font-semibold">Approved tasks</legend>
      {processingTasks.filter((task) => availableTasks.includes(task)).map((task) => {
        const accessKind = processingTaskAccessKind(task)
        return (
          <label key={task} className="storage-check items-start">
            <input
              type="checkbox"
              value={task}
              checked={selected.has(task)}
              onChange={(event) => toggleTask(task, event.target.checked)}
            />
            <span>
              <strong className="block font-semibold">{processingTaskLabel(task)}</strong>
              <span className="storage-meta block">{processingTaskDescription(task)}</span>
              {accessKind !== null && (
                <span
                  className="settings-processing-access"
                  data-kind={accessKind}
                >
                  {processingTaskAccessLabel(accessKind)}
                </span>
              )}
            </span>
          </label>
        )
      })}
    </fieldset>
  )
}
