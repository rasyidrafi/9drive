import { SettingsSectionTitle } from '@/components/ui/settings-section-header'
import { PanelContent } from './settings-panel'
import { RegisterWorkerButton } from './register-worker-button'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { Lines, LoadingRegion } from '@/components/ui/skeleton'
import { formatDate } from '@/lib/api'
import { StorageNotice } from '@/modules/storage/storage-ui'
import { SettingsRefresh } from './detail'
import {
  processingDashboardWorkers,
  processingTaskLabel,
  processingWorkerOnline,
  type WorkerReadiness,
} from './processing-workers'
import {
  processingActiveJobs,
  processingStatsTotals,
} from './processing-workers-activity'
import {
  ProcessingFailuresSection,
  ProcessingPerformanceSection,
  ProcessingRunningJobsSection,
} from './processing-workers-jobs'
import {
  ProcessingBuiltinSection,
  ProcessingExternalWorkers,
} from './processing-workers-list'
import { ProcessingRegistrationDialogs } from './processing-workers-registration'
import { ProcessingRoutingSection } from './processing-workers-routing-panel'
import {
  useProcessingDashboard,
  useProcessingRegistration,
  useProcessingWorkerLifecycle,
  type ProcessingDashboardData,
} from './processing-workers-state'
import { WorkerFleet } from './worker-fleet'
import './processing-workers.css'

export function ProcessingWorkersDashboard() {
  const dashboard = useProcessingDashboard()
  const { data, loading, error, reload, readBlocked, checkedAt } = dashboard
  const lifecycle = useProcessingWorkerLifecycle(dashboard)
  const disabled = readBlocked || lifecycle.changingWorker !== null
  const availableTasks = data === null ? [] : data.overview.tasks
  const registration = useProcessingRegistration({
    availableTasks,
    reload,
    readBlocked: disabled,
    onSuccess: lifecycle.setWorkerFeedback,
  })
  const displayWorkers = data === null ? { builtin: null, external: [] } : processingDashboardWorkers(data.registry)
  return (
    <PanelContent><div className="storage-stack settings-processing-workers">
      <SettingsRefresh scope="workers-all" onClick={reload} disabled={loading} busy={loading} />
      <ProcessingDashboardReadError error={error} hasData={data !== null} reload={reload} />
      {loading && data === null && <ProcessingDashboardLoading />}
      {data !== null && (
        <>
          <ProcessingDashboardSummary data={data} loading={loading} checkedAt={checkedAt} />
          <ExternalReadiness readiness={data.registry.readiness} />
          <StorageNotice feedback={lifecycle.workerFeedback} />
          <WorkerFleet workers={data.fleet} />
          <ProcessingBuiltinSection state={displayWorkers.builtin} />
          <ProcessingRoutingSection
            availableTasks={availableTasks}
            saved={data.overview.routing}
            setData={dashboard.setData}
            workers={data.registry.workers}
            readBlocked={disabled}
          />
        </>
      )}
      <RegisterWorkerButton
        disabled={disabled}
        openRegister={registration.openRegister}
      />
      {data !== null && (
        <>
          <ProcessingExternalWorkers
            workers={displayWorkers.external}
            readBlocked={readBlocked}
            changingWorker={lifecycle.changingWorker}
            requestRevoke={lifecycle.requestRevoke}
          />
          <ProcessingPerformanceSection stats={data.overview.stats} />
          <ProcessingRunningJobsSection
            jobs={data.overview.jobs}
            workers={data.registry.workers}
          />
          <ProcessingFailuresSection
            jobs={data.overview.jobs}
            stats={data.overview.stats}
            workers={data.registry.workers}
          />
        </>
      )}
      <ProcessingRegistrationDialogs registration={registration} />
      <ProcessingRevokeDialog lifecycle={lifecycle} readBlocked={disabled} />
      {lifecycle.toast}
    </div></PanelContent>
  )
}

function ExternalReadiness({ readiness }: { readiness: WorkerReadiness | null }) {
  const modes = { hybrid: 'Hybrid', 'builtin-only': 'Built-in only', 'external-only': 'External only' }
  return (
    <section className="settings-processing-section storage-stack" aria-label="External-only readiness">
      <SettingsSectionTitle>External-only readiness</SettingsSectionTitle>
      {readiness === null ? <p className="storage-meta">Readiness information is unavailable.</p> : <>
        <p className="storage-meta">Current executor mode: {modes[readiness.mode]}. Readiness describes whether each task can run externally, not its current route.</p>
        {readiness.tasks.length === 0 ? <p className="storage-meta">No task readiness reported.</p> : <ul>
          {readiness.tasks.map(task => <li key={task.task}>
            {processingTaskLabel(task.task)}: {task.ready ? 'Ready' : 'Not ready'}{task.reason !== null ? ` — ${task.reason}` : ''}
          </li>)}
        </ul>}
      </>}
      <p className="storage-meta">Managed Cloud is scheduled cloud classification, not a local or external worker; it is excluded in external-only mode.</p>
    </section>
  )
}

function ProcessingDashboardReadError({
  error,
  hasData,
  reload,
}: {
  error: string
  hasData: boolean
  reload: () => void
}) {
  if (error === '') return null
  const text = hasData
    ? `${error} Showing the last known values — changes are paused until a refresh succeeds.`
    : error
  return (
    <div className="storage-row">
      <StorageNotice feedback={{ text, error: true }} />
      <Button type="button" variant="outline" size="sm" onClick={reload}>
        Retry
      </Button>
    </div>
  )
}

function ProcessingDashboardSummary({
  data,
  loading,
  checkedAt,
}: {
  data: ProcessingDashboardData
  loading: boolean
  checkedAt: string | null
}) {
  const workers = processingDashboardWorkers(data.registry)
  const onlineExternal = workers.external.filter(processingWorkerOnline).length + data.fleet.filter(worker => worker.online).length
  const onlineBuiltin = workers.builtin?.online === true ? 1 : 0
  const totalWorkers = data.fleet.length + workers.external.length + (workers.builtin === null ? 0 : 1)
  const activeJobs = processingActiveJobs(data.overview.jobs).length
  const totals = processingStatsTotals(data.overview.stats)
  return (
    <section
      className="settings-processing-section storage-stack"
      aria-label="Processing worker summary"
    >
      <div className="storage-row">
        <div className="settings-processing-heading">
          <SettingsSectionTitle>Live overview</SettingsSectionTitle>
          <p className="storage-meta" role="status">
            {loading
              ? 'Refreshing live worker status…'
              : 'Live status refreshes every 5 seconds.'}
          </p>
        </div>
        {checkedAt !== null && (
          <p className="storage-meta">
            Updated <time dateTime={checkedAt}>{formatDate(checkedAt)}</time>
          </p>
        )}
      </div>
      <dl className="settings-processing-facts" aria-label="Processing overview">
        <div>
          <dt>Workers online</dt>
          <dd>
            {onlineExternal + onlineBuiltin} / {totalWorkers}
          </dd>
        </div>
        <div>
          <dt>Running jobs</dt>
          <dd>{activeJobs.toLocaleString()}</dd>
        </div>
        <div>
          <dt>Completed</dt>
          <dd>{totals.completed.toLocaleString()}</dd>
        </div>
        <div>
          <dt>Failed</dt>
          <dd data-tone={totals.failed > 0 ? 'bad' : undefined}>
            {totals.failed.toLocaleString()}
          </dd>
        </div>
      </dl>
    </section>
  )
}

function ProcessingRevokeDialog({
  lifecycle,
  readBlocked,
}: {
  lifecycle: ReturnType<typeof useProcessingWorkerLifecycle>
  readBlocked: boolean
}) {
  const { changingWorker, revokeTarget, revokeError, confirmRevoke, closeRevoke } = lifecycle
  return (
    <Dialog
      busy={changingWorker !== null}
      open={revokeTarget !== null}
      title="Revoke worker?"
      description="This permanently disables the worker's credentials. To reconnect it, register a new worker."
      className="storage-dialog"
      onClose={closeRevoke}
    >
      {revokeTarget !== null && (
        <div className="storage-stack">
          <p className="storage-inset font-semibold">{revokeTarget.name}</p>
          <p className="storage-meta">
            Any job leased by this worker is released to another eligible worker. No new jobs are
            granted to it.
          </p>
          {revokeError !== '' && (
            <StorageNotice feedback={{ text: revokeError, error: true }} />
          )}
          <div className="storage-actions storage-actions--end">
            <Button
              type="button"
              variant="outline"
              disabled={changingWorker !== null}
              onClick={closeRevoke}
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant="danger"
              disabled={changingWorker !== null || readBlocked}
              loading={changingWorker === revokeTarget.id}
              onClick={() => void confirmRevoke()}
            >
              Revoke worker
            </Button>
          </div>
        </div>
      )}
    </Dialog>
  )
}

function ProcessingDashboardLoading() {
  return (
    <LoadingRegion label="Loading processing workers…" className="storage-stack">
      <Lines width="72%" />
      <Lines width="58%" />
    </LoadingRegion>
  )
}
