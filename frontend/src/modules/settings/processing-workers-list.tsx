import { SettingsSectionTitle } from '@/components/ui/settings-section-header'
import { Button } from '@/components/ui/button'
import { CompactEmptyState } from '@/components/ui/empty-state'
import { CompressionJobTime as ProcessingTime } from './compression-job-presentation'
import {
  BUILTIN_PROCESSING_WORKER_ID,
  formatProcessingTasks,
  processingFactEntries,
  processingWorkerOnline,
  processingWorkerStatusLabel,
  type ProcessingFact,
  type ProcessingRegistryWorker,
  type ProcessingWorkerState,
} from './processing-workers'

export function ProcessingFactList({
  title,
  facts,
  empty,
}: {
  title: string
  facts: ProcessingFact[]
  empty: string
}) {
  return (
    <div className="settings-processing-fact-group">
      <strong className="font-semibold">{title}</strong>
      {facts.length > 0 ? (
        <dl className="settings-processing-facts" aria-label={title}>
          {facts.map((fact) => (
            <div key={fact.key}>
              <dt>{fact.key}</dt>
              <dd>{fact.value}</dd>
            </div>
          ))}
        </dl>
      ) : (
        <p className="storage-meta">{empty}</p>
      )}
    </div>
  )
}

function ProcessingWorkerDetails({ state }: { state: ProcessingWorkerState }) {
  const resources = processingFactEntries(state.resources)
  const capabilities = processingFactEntries(state.capabilities)
  return (
    <details className="settings-processing-worker-details">
      <summary>Resources &amp; capabilities</summary>
      <div className="settings-processing-fact-groups">
        <ProcessingFactList
          title="Resources"
          facts={resources}
          empty="No resources reported."
        />
        <ProcessingFactList
          title="Capabilities"
          facts={capabilities}
          empty="No capabilities reported."
        />
      </div>
    </details>
  )
}

export function ProcessingBuiltinSection({
  state,
}: {
  state: ProcessingWorkerState | null
}) {
  if (state === null) return null
  const tasks = state.advertisedTasks.length > 0 ? state.advertisedTasks : state.grants
  return (
    <section
      className="settings-processing-section"
      aria-labelledby="processing-builtin-title"
    >
      <div className="storage-row">
        <div className="settings-processing-heading">
          <SettingsSectionTitle id="processing-builtin-title">Built-in worker</SettingsSectionTitle>
          <p className="storage-meta">
            {formatProcessingTasks(tasks)} · Capacity {state.concurrency}
          </p>
        </div>
        <span className="settings-processing-status" data-online={state.online}>
          <span
            className="settings-processing-dot"
            data-online={state.online}
            aria-hidden="true"
          />
          {state.online ? 'Online' : 'Offline'}
        </span>
      </div>
      <p className="storage-meta">
        Heartbeat <ProcessingTime value={state.heartbeatAt} fallback="Never" />
      </p>
      <ProcessingWorkerDetails state={state} />
    </section>
  )
}

function ProcessingWorkerRow({
  worker,
  readBlocked,
  changingWorker,
  requestRevoke,
}: {
  worker: ProcessingRegistryWorker
  readBlocked: boolean
  changingWorker: string | null
  requestRevoke: (worker: ProcessingRegistryWorker) => void
}) {
  const { processing } = worker
  if (processing === null) return null
  const online = processingWorkerOnline(worker)
  const canRevoke =
    worker.id !== BUILTIN_PROCESSING_WORKER_ID && worker.status !== 'revoked'
  return (
    <li className="settings-processing-worker">
      <div className="storage-row">
        <div className="settings-processing-worker-main">
          <div className="settings-processing-worker-name">
            <p className="font-semibold">{worker.name}</p>
            {worker.status !== 'active' && (
              <span className="settings-processing-badge" data-status={worker.status}>
                {processingWorkerStatusLabel(worker.status)}
              </span>
            )}
            <span className="settings-processing-status" data-online={online}>
              <span
                className="settings-processing-dot"
                data-online={online}
                aria-hidden="true"
              />
              {online ? 'Online' : 'Offline'}
            </span>
          </div>
          <p className="storage-meta">
            Approved tasks: {formatProcessingTasks(processing.grants)}
          </p>
          <p className="storage-meta">
            Advertised tasks: {formatProcessingTasks(processing.advertisedTasks)} · Capacity{' '}
            {processing.concurrency}
          </p>
          <p className="storage-meta">
            Heartbeat <ProcessingTime value={processing.heartbeatAt} fallback="Never" />
          </p>
          <ProcessingWorkerDetails state={processing} />
        </div>
        {canRevoke && (
          <div className="storage-actions">
            <Button
              type="button"
              size="sm"
              variant="danger"
              aria-label={`Revoke ${worker.name}`}
              disabled={readBlocked || changingWorker !== null}
              loading={changingWorker === worker.id}
              onClick={() => requestRevoke(worker)}
            >
              Revoke
            </Button>
          </div>
        )}
      </div>
    </li>
  )
}

export function ProcessingExternalWorkers({
  workers,
  readBlocked,
  changingWorker,
  requestRevoke,
}: {
  workers: ProcessingRegistryWorker[]
  readBlocked: boolean
  changingWorker: string | null
  requestRevoke: (worker: ProcessingRegistryWorker) => void
}) {
  if (workers.length === 0) {
    return (
      <CompactEmptyState
        illustration="workers"
        title="No external workers"
        description="Register a trusted worker to process renditions, previews and people tasks elsewhere."
      />
    )
  }
  return (
    <div className="storage-stack">
      <ul className="settings-processing-workers" aria-label="External processing workers">
        {workers.map((worker) => (
          <ProcessingWorkerRow
            key={worker.id}
            worker={worker}
            readBlocked={readBlocked}
            changingWorker={changingWorker}
            requestRevoke={requestRevoke}
          />
        ))}
      </ul>
      <p className="storage-meta">
        Revoking a worker releases its unfinished jobs to other eligible workers.
      </p>
    </div>
  )
}
