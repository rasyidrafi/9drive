import { SettingsFormActions } from '@/modules/settings/detail'
import { SettingsSectionTitle } from '@/components/ui/settings-section-header'
import { Button } from '@/components/ui/button'
import { Lines, LoadingRegion } from '@/components/ui/skeleton'
import { StorageNotice } from '@/modules/storage/storage-ui'
import {
  taskOrder,
  type ImageWorker,
  type Task,
} from './machine-learning-workers'
import {
  aiRoute,
  aiRoutingChoices,
  aiRoutingDescription,
  aiRoutingWorkerOptions,
  type AiRouting,
  type AiRoutingMode,
  type AiRoutingRule,
} from './settings-ml-routing'
import { useAiRouting, useAiRoutingEditor } from './settings-ml-routing-state'
import { taskName } from './task-names'

type RoutingController = ReturnType<typeof useAiRouting>

export function AiRoutingSection({
  workers,
  builtinWorkerIds = [],
  readBlocked,
}: {
  workers: readonly ImageWorker[]
  builtinWorkerIds?: readonly string[]
  readBlocked: boolean
}) {
  const routing = useAiRouting()
  return (
    <section
      className="storage-stack pt-4 border-t border-line"
      aria-labelledby="ai-routing-title"
      aria-busy={routing.loading}
    >
      <div>
        <SettingsSectionTitle id="ai-routing-title">AI routing</SettingsSectionTitle>
        <p className="storage-meta">
          Choose which workers can take queued AI jobs. Jobs already running are not moved.
        </p>
      </div>
      {routing.error !== '' && (
        <div className="storage-row">
          <StorageNotice
            feedback={{
              text:
                routing.data !== null
                  ? 'Could not refresh AI routing. Showing the last known settings.'
                  : routing.error,
              error: true,
            }}
          />
          <Button type="button" variant="outline" size="sm" onClick={routing.reload}>
            Retry
          </Button>
        </div>
      )}
      {routing.loading && routing.data === null && (
        <LoadingRegion label="Loading AI routing…" className="storage-stack">
          <Lines width="72%" />
          <Lines width="58%" />
        </LoadingRegion>
      )}
      {routing.data !== null && (
        <AiRoutingForm
          saved={routing.data}
          setSaved={routing.setData}
          workers={workers}
          builtinWorkerIds={builtinWorkerIds}
          readBlocked={routing.readBlocked || readBlocked}
        />
      )}
    </section>
  )
}

type FormProps = {
  saved: AiRouting
  setSaved: RoutingController['setData']
  workers: readonly ImageWorker[]
  builtinWorkerIds: readonly string[]
  readBlocked: boolean
}

function AiRoutingForm({ saved, setSaved, workers, builtinWorkerIds, readBlocked }: FormProps) {
  const editor = useAiRoutingEditor({
    saved,
    setSaved,
    workers,
    builtinWorkerIds,
    readBlocked,
  })
  return (
    <form
      className="storage-stack"
      onSubmit={(event) => void editor.save(event)}
      aria-labelledby="ai-routing-title"
    >
      <fieldset className="storage-stack" disabled={editor.disabled}>
        <div className="storage-columns">
          {taskOrder.map((task) => (
            <AiRoutingTaskField
              key={task}
              task={task}
              rule={aiRoute(editor.draft, task)}
              workers={workers}
              builtinWorkerIds={builtinWorkerIds}
              disabled={editor.disabled}
              onModeChange={editor.changeMode}
              onWorkerChange={editor.changeWorker}
            />
          ))}
        </div>
      </fieldset>
      <StorageNotice feedback={editor.feedback} />
      {editor.dirty && (
        <SettingsFormActions>
          <Button type="button" variant="outline" disabled={editor.disabled} onClick={editor.reset}>
            Reset changes
          </Button>
          <Button type="submit" disabled={editor.disabled} loading={editor.saving}>
            Save routing
          </Button>
        </SettingsFormActions>
      )}
    </form>
  )
}

function AiRoutingTaskField({
  task,
  rule,
  workers,
  builtinWorkerIds,
  disabled,
  onModeChange,
  onWorkerChange,
}: {
  task: Task
  rule: AiRoutingRule
  workers: readonly ImageWorker[]
  builtinWorkerIds: readonly string[]
  disabled: boolean
  onModeChange: (task: Task, mode: AiRoutingMode) => void
  onWorkerChange: (task: Task, workerId: string) => void
}) {
  const ids = routingFieldIds(task)
  const label = taskName(task)
  return (
    <fieldset className="storage-stack border-0 m-0 p-0 min-w-0">
      <legend className="font-semibold">{label}</legend>
      <div className="storage-stack">
        <label className="storage-field" htmlFor={ids.mode}>
          {label} routing
          <select
            id={ids.mode}
            value={rule.mode}
            disabled={disabled}
            aria-describedby={ids.modeHelp}
            onChange={(event) => onModeChange(task, event.target.value as AiRoutingMode)}
          >
            {aiRoutingChoices.map((choice) => (
              <option key={choice.value} value={choice.value}>
                {choice.label}
              </option>
            ))}
          </select>
          <span className="storage-meta" id={ids.modeHelp}>
            {aiRoutingDescription(rule.mode)}
          </span>
        </label>
        {rule.mode === 'specific' && (
          <AiRoutingWorkerField
            id={ids.worker}
            task={task}
            rule={rule}
            workers={workers}
            builtinWorkerIds={builtinWorkerIds}
            disabled={disabled}
            onWorkerChange={onWorkerChange}
          />
        )}
      </div>
    </fieldset>
  )
}

function AiRoutingWorkerField({
  id,
  task,
  rule,
  workers,
  builtinWorkerIds,
  disabled,
  onWorkerChange,
}: {
  id: string
  task: Task
  rule: AiRoutingRule
  workers: readonly ImageWorker[]
  builtinWorkerIds: readonly string[]
  disabled: boolean
  onWorkerChange: (task: Task, workerId: string) => void
}) {
  const selectedWorkerId = rule.workerId ?? ''
  const options = aiRoutingWorkerOptions({
    workers,
    task,
    selectedWorkerId,
    builtinWorkerIds,
  })
  const availableCount = options.filter((option) => !option.unavailable).length
  return (
    <label className="storage-field" htmlFor={id}>
      {taskName(task)} worker
      <select
        id={id}
        value={selectedWorkerId}
        disabled={disabled}
        onChange={(event) => onWorkerChange(task, event.target.value)}
      >
        {selectedWorkerId === '' && (
          <option value="" disabled>
            Choose a worker
          </option>
        )}
        {options.map((option) => (
          <option key={option.id} value={option.id} disabled={option.unavailable}>
            {option.name}
          </option>
        ))}
      </select>
      {availableCount === 0 && (
        <span className="storage-meta">No worker is registered for this task.</span>
      )}
    </label>
  )
}

function routingFieldIds(task: Task) {
  const prefix = `ai-${task.replaceAll('.', '-')}`
  return {
    mode: `${prefix}-routing`,
    modeHelp: `${prefix}-routing-help`,
    worker: `${prefix}-worker`,
  }
}
