import { Select } from '@/components/ui/select'
import { SettingsFormActions } from './detail'
import { SettingsSectionTitle } from '@/components/ui/settings-section-header'
import type { Dispatch, SetStateAction } from 'react'
import { Button } from '@/components/ui/button'
import { StorageNotice } from '@/modules/storage/storage-ui'
import {
  processingTaskLabel,
  processingTasks,
  type ProcessingRegistryWorker,
  type ProcessingTask,
} from './processing-workers'
import {
  processingRoutingChoices,
  processingRoutingDescription,
  processingRoutingWorkerOptions,
  type ProcessingRouting,
  type ProcessingRoutingMode,
  type ProcessingRoutingRule,
} from './processing-workers-routing'
import {
  useProcessingRoutingEditor,
  type ProcessingDashboardData,
} from './processing-workers-state'

const routingFieldSlugs: Record<ProcessingTask, string> = {
  'image.rendition': 'image-rendition',
  'video.rendition': 'video-rendition',
  'video.frame': 'video-frame',
  'ai.preview': 'ai-preview',
  'people.thumbnail': 'people-thumbnail',
  'people.grouping': 'people-grouping',
}

function routingFieldIds(task: ProcessingTask) {
  const prefix = `processing-${routingFieldSlugs[task]}`
  return {
    mode: `${prefix}-routing`,
    modeHelp: `${prefix}-routing-help`,
    worker: `${prefix}-worker`,
  }
}

export function ProcessingRoutingSection({
  availableTasks,
  saved,
  setData,
  workers,
  readBlocked,
}: {
  availableTasks: readonly string[]
  saved: ProcessingRouting
  setData: Dispatch<SetStateAction<ProcessingDashboardData | null>>
  workers: readonly ProcessingRegistryWorker[]
  readBlocked: boolean
}) {
  const editor = useProcessingRoutingEditor({ availableTasks, saved, setData, workers, readBlocked })
  return (
    <section
      className="settings-processing-section storage-stack"
      aria-labelledby="processing-routing-title"
      aria-busy={editor.saving}
    >
      <div className="settings-processing-heading">
        <SettingsSectionTitle id="processing-routing-title">Processing routing</SettingsSectionTitle>
        <p className="storage-meta">
          Choose which workers can take queued processing tasks. A routing change cancels affected in-flight dispatches.
        </p>
      </div>
      <form
        className="storage-stack"
        onSubmit={(event) => void editor.save(event)}
        aria-labelledby="processing-routing-title"
      >
        <fieldset className="storage-stack" disabled={editor.disabled}>
          <div className="storage-columns settings-processing-routing">
            {processingTasks.filter((task) => availableTasks.includes(task)).map((task) => (
              <ProcessingRoutingTaskField
                key={task}
                task={task}
                rule={editor.draft[task]}
                workers={workers}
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
            <Button
              type="button"
              variant="outline"
              disabled={editor.disabled}
              onClick={editor.reset}
            >
              Reset changes
            </Button>
            <Button type="submit" disabled={editor.disabled} loading={editor.saving}>
              Save routing
            </Button>
          </SettingsFormActions>
        )}
      </form>
    </section>
  )
}

function ProcessingRoutingTaskField({
  task,
  rule,
  workers,
  disabled,
  onModeChange,
  onWorkerChange,
}: {
  task: ProcessingTask
  rule: ProcessingRoutingRule
  workers: readonly ProcessingRegistryWorker[]
  disabled: boolean
  onModeChange: (task: ProcessingTask, mode: ProcessingRoutingMode) => void
  onWorkerChange: (task: ProcessingTask, workerId: string) => void
}) {
  const ids = routingFieldIds(task)
  const label = processingTaskLabel(task)
  return (
    <fieldset className="settings-processing-task-choices">
      <legend className="font-semibold">{label}</legend>
      <div className="storage-stack">
        <label className="storage-field" htmlFor={ids.mode}>
          {label} routing
          <Select width="full"
            id={ids.mode}
            value={rule.mode}
            disabled={disabled}
            aria-describedby={ids.modeHelp}
            onChange={(event) =>
              onModeChange(task, event.target.value as ProcessingRoutingMode)
            }
          >
            {processingRoutingChoices.map((choice) => (
              <option key={choice.value} value={choice.value}>
                {choice.label}
              </option>
            ))}
          </Select>
          <span className="storage-meta" id={ids.modeHelp}>
            {processingRoutingDescription(rule.mode)}
          </span>
        </label>
        {rule.mode === 'specific' && (
          <ProcessingRoutingWorkerField
            id={ids.worker}
            task={task}
            rule={rule}
            workers={workers}
            disabled={disabled}
            onWorkerChange={onWorkerChange}
          />
        )}
      </div>
    </fieldset>
  )
}

function ProcessingRoutingWorkerField({
  id,
  task,
  rule,
  workers,
  disabled,
  onWorkerChange,
}: {
  id: string
  task: ProcessingTask
  rule: ProcessingRoutingRule
  workers: readonly ProcessingRegistryWorker[]
  disabled: boolean
  onWorkerChange: (task: ProcessingTask, workerId: string) => void
}) {
  const selectedWorkerId = rule.workerId ?? ''
  const options = processingRoutingWorkerOptions({ workers, task, selectedWorkerId })
  const availableCount = options.filter((option) => !option.unavailable).length
  return (
    <label className="storage-field" htmlFor={id}>
      {processingTaskLabel(task)} external worker
      <Select width="full"
        id={id}
        value={selectedWorkerId}
        disabled={disabled}
        onChange={(event) => onWorkerChange(task, event.target.value)}
      >
        {selectedWorkerId === '' && (
          <option value="" disabled>
            Choose an external worker
          </option>
        )}
        {options.map((option) => (
          <option key={option.id} value={option.id} disabled={option.unavailable}>
            {option.name}
          </option>
        ))}
      </Select>
      {availableCount === 0 && (
        <span className="storage-meta">No external worker is registered for this task.</span>
      )}
    </label>
  )
}
