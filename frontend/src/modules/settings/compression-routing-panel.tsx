import { Select } from '@/components/ui/select'
import { RequestFailureNotice } from '@/components/ui/connection-notice'
import { SettingsFormActions } from './detail'
import { SettingsSectionTitle } from '@/components/ui/settings-section-header'
import { Button } from '@/components/ui/button'
import { Lines, LoadingRegion } from '@/components/ui/skeleton'
import { StorageNotice } from '@/modules/storage/storage-ui'
import {
  type CompressionTask,
  type CompressionWorker,
  compressionTaskLabel,
  compressionTasks,
} from './compression'
import {
  compressionRoute,
  compressionRoutingChoices,
  compressionRoutingDescription,
  compressionRoutingWorkerOptions,
  type CompressionRouting,
  type CompressionRoutingMode,
  type CompressionRoutingRule,
} from './compression-routing'
import {
  useCompressionRoutingEditor,
  type useCompressionRouting,
} from './compression-routing-state'

type RoutingController = ReturnType<typeof useCompressionRouting>

export function CompressionRoutingSection({
  routing,
  workers,
  readBlocked,
}: {
  routing: RoutingController
  workers: readonly CompressionWorker[]
  readBlocked: boolean
}) {
  return (
    <section
      className="settings-compression-section storage-stack"
      aria-labelledby="compression-routing-title"
      aria-busy={routing.loading}
    >
      <div className="settings-compression-heading">
        <SettingsSectionTitle id="compression-routing-title">Compression routing</SettingsSectionTitle>
        <p className="storage-meta">
          Choose which workers can take queued jobs. Jobs already running are not moved.
        </p>
      </div>
      <RequestFailureNotice title="Couldn’t refresh compression routing" error={routing.error}
        stale={routing.data !== null} retrying={routing.loading} onRetry={routing.reload} />
      {routing.loading && routing.data === null && (
        <LoadingRegion label="Loading compression routing…" className="storage-stack">
          <Lines width="72%" />
          <Lines width="58%" />
        </LoadingRegion>
      )}
      {routing.data !== null && (
        <CompressionRoutingForm
          saved={routing.data}
          setSaved={routing.setData}
          workers={workers}
          readBlocked={routing.readBlocked || readBlocked}
        />
      )}
    </section>
  )
}

function CompressionRoutingForm({
  saved,
  setSaved,
  workers,
  readBlocked,
}: {
  saved: CompressionRouting
  setSaved: RoutingController['setData']
  workers: readonly CompressionWorker[]
  readBlocked: boolean
}) {
  const editor = useCompressionRoutingEditor({ saved, setSaved, workers, readBlocked })
  return (
    <form
      className="storage-stack"
      onSubmit={(event) => void editor.save(event)}
      aria-labelledby="compression-routing-title"
    >
      <fieldset className="storage-stack" disabled={editor.disabled}>
        <div className="storage-columns">
          {compressionTasks.map((task) => (
            <CompressionRoutingTaskField
              key={task}
              task={task}
              rule={compressionRoute(editor.draft, task)}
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
  )
}

function CompressionRoutingTaskField({
  task,
  rule,
  workers,
  disabled,
  onModeChange,
  onWorkerChange,
}: {
  task: CompressionTask
  rule: CompressionRoutingRule
  workers: readonly CompressionWorker[]
  disabled: boolean
  onModeChange: (task: CompressionTask, mode: CompressionRoutingMode) => void
  onWorkerChange: (task: CompressionTask, workerId: string) => void
}) {
  const ids = routingFieldIds(task)
  const label = compressionTaskLabel(task)
  return (
    <fieldset className="settings-compression-task-choices">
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
              onModeChange(task, event.target.value as CompressionRoutingMode)
            }
          >
            {compressionRoutingChoices.map((choice) => (
              <option key={choice.value} value={choice.value}>
                {choice.label}
              </option>
            ))}
          </Select>
          <span className="storage-meta" id={ids.modeHelp}>
            {compressionRoutingDescription(rule.mode)}
          </span>
        </label>
        {rule.mode === 'specific' && (
          <CompressionRoutingWorkerField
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

function CompressionRoutingWorkerField({
  id,
  task,
  rule,
  workers,
  disabled,
  onWorkerChange,
}: {
  id: string
  task: CompressionTask
  rule: CompressionRoutingRule
  workers: readonly CompressionWorker[]
  disabled: boolean
  onWorkerChange: (task: CompressionTask, workerId: string) => void
}) {
  const selectedWorkerId = rule.workerId ?? ''
  const options = compressionRoutingWorkerOptions({
    workers,
    task,
    selectedWorkerId,
  })
  const availableCount = options.filter((option) => !option.unavailable).length
  return (
    <label className="storage-field" htmlFor={id}>
      {compressionTaskLabel(task)} external worker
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
        <span className="storage-meta">
          No external worker is registered for this task.
        </span>
      )}
    </label>
  )
}

function routingFieldIds(task: CompressionTask) {
  const slug = task === 'image.compress' ? 'image' : 'video'
  const prefix = `compression-${slug}`
  return {
    mode: `${prefix}-routing`,
    modeHelp: `${prefix}-routing-help`,
    worker: `${prefix}-worker`,
  }
}
