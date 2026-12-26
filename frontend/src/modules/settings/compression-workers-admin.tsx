import { ArrowRight, Plus } from 'lucide-react'
import { Link } from 'react-router'
import { Button } from '@/components/ui/button'
import { CompactEmptyState } from '@/components/ui/empty-state'
import { Lines, LoadingRegion } from '@/components/ui/skeleton'
import { StorageNotice } from '@/modules/storage/storage-ui'
import {
  BUILTIN_COMPRESSION_WORKER_ID,
  type CompressionWorker,
  compressionAvailabilityLabel,
  compressionTaskLabel,
  compressionTasks,
  compressionWorkersForTask,
} from './compression'
import { CompressionReadError } from './compression-settings-loading'
import { useCompressionOverview } from './compression-settings-overview'
import { useCompressionWorkerLifecycle } from './compression-workers-lifecycle'
import { CompressionWorkerList } from './compression-workers-list'
import { CompressionRegistrationDialogs } from './compression-workers-registration'
import { useCompressionRegistration } from './compression-workers-registration-state'
import { CompressionRevokeDialog } from './compression-workers-revoke'
import { SettingsRefresh } from './detail'
import { filteredHash } from './navigation'

export function CompressionWorkersAdmin() {
  const overview = useCompressionOverview({ failureMessage: 'Could not load compression workers.' })
  const { data, loading, error, reload, readBlocked } = overview
  const lifecycle = useCompressionWorkerLifecycle(overview)
  const { changingWorker, setWorkerFeedback } = lifecycle
  const disabled = readBlocked || changingWorker !== null
  const registration = useCompressionRegistration({
    reload,
    readBlocked: disabled,
    onSuccess: setWorkerFeedback,
  })
  return (
    <div className="storage-stack settings-compression">
      <SettingsRefresh
        scope="workers-compression"
        onClick={reload}
        disabled={loading}
        busy={loading}
      />
      <CompressionReadError error={error} hasData={Boolean(data)} reload={reload} />
      {loading && !data && <CompressionWorkersLoading />}
      {data && (
        <CompressionWorkerOverview
          workers={data.workers}
          loading={loading}
          lifecycle={lifecycle}
          readBlocked={readBlocked}
        />
      )}
      <RegisterWorkerButton disabled={disabled} openRegister={registration.openRegister} />
      {data && (
        <ExternalCompressionWorkers
          workers={data.workers}
          lifecycle={lifecycle}
          readBlocked={readBlocked}
        />
      )}
      <p>
        <Link className="settings-link" to={filteredHash('jobs', 'compression')}>
          View compression jobs <ArrowRight size={15} />
        </Link>
      </p>
      <CompressionRegistrationDialogs registration={registration} />
      <CompressionRevokeDialog lifecycle={lifecycle} readBlocked={readBlocked} />
    </div>
  )
}

type WorkerSectionProps = {
  workers: CompressionWorker[]
  lifecycle: ReturnType<typeof useCompressionWorkerLifecycle>
  readBlocked: boolean
}

function CompressionWorkerOverview({
  workers,
  loading,
  lifecycle,
  readBlocked,
}: WorkerSectionProps & { loading: boolean }) {
  const builtin = workers.filter((worker) => worker.id === BUILTIN_COMPRESSION_WORKER_ID)
  const listProps = {
    readBlocked,
    changingWorker: lifecycle.changingWorker,
    requestWorkerAction: lifecycle.requestWorkerAction,
  }
  return (
    <div className="storage-stack" aria-busy={loading}>
      <StorageNotice feedback={lifecycle.workerFeedback} />
      {lifecycle.toast}
      {builtin.length > 0 && (
        <div className="storage-stack">
          <h4 className="font-semibold">Built-in worker</h4>
          <CompressionWorkerList
            list={builtin}
            label="Built-in compression worker"
            {...listProps}
          />
        </div>
      )}
      <CompressionWorkerHealth workers={workers} />
    </div>
  )
}

function CompressionWorkerHealth({ workers }: { workers: CompressionWorker[] }) {
  return (
    <>
      {compressionTasks.some((task) => compressionWorkersForTask(workers, task).length === 0) && (
        <p className="storage-meta">
          No matching worker is online for one or more tasks. Jobs wait without consuming an
          attempt.
        </p>
      )}
      <details>
        <summary className="cursor-pointer text-[13px] font-medium text-accent">
          Health &amp; availability
        </summary>
        <dl className="settings-compression-facts mt-3" aria-label="Compression route availability">
          {compressionTasks.map((task) => (
            <div key={task}>
              <dt>{compressionTaskLabel(task)}</dt>
              <dd>{compressionAvailabilityLabel(workers, task)}</dd>
            </div>
          ))}
        </dl>
        <p className="storage-meta mt-3">
          When no matching worker is online, jobs wait without consuming an attempt. Built-in video
          support may be disabled until configured.
        </p>
      </details>
    </>
  )
}

function RegisterWorkerButton({
  disabled,
  openRegister,
}: {
  disabled: boolean
  openRegister: () => void
}) {
  return (
    <div className="storage-row">
      <div>
        <h4 className="font-semibold">External workers</h4>
        <p className="storage-meta">Your account only.</p>
      </div>
      <Button type="button" size="sm" disabled={disabled} onClick={openRegister}>
        <Plus size={16} aria-hidden="true" />
        Register worker
      </Button>
    </div>
  )
}

function ExternalCompressionWorkers({ workers, lifecycle, readBlocked }: WorkerSectionProps) {
  const external = workers.filter((worker) => worker.id !== BUILTIN_COMPRESSION_WORKER_ID)
  const listProps = {
    readBlocked,
    changingWorker: lifecycle.changingWorker,
    requestWorkerAction: lifecycle.requestWorkerAction,
  }
  return (
    <div className="storage-stack">
      {external.length > 0 ? (
        <>
          <CompressionWorkerList
            list={external}
            label="External compression workers"
            {...listProps}
          />
          <p className="storage-meta">
            Pausing or revoking a worker releases its unfinished jobs to other eligible workers.
          </p>
        </>
      ) : (
        <CompactEmptyState
          illustration="workers"
          title="No external workers"
          description="Register a trusted worker to process compression jobs elsewhere."
        />
      )}
    </div>
  )
}

function CompressionWorkersLoading() {
  return (
    <LoadingRegion label="Loading compression workers…" className="storage-stack">
      <Lines width="72%" />
      <Lines width="58%" />
    </LoadingRegion>
  )
}
