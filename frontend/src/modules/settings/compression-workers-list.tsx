import { Button } from '@/components/ui/button'
import {
  BUILTIN_COMPRESSION_WORKER_ID,
  type CompressionWorker,
  type CompressionWorkerAction,
  compressionWorkerActionLabels,
  compressionWorkerActions,
  formatCompressionTasks,
} from './compression'

type WorkerListProps = {
  list: CompressionWorker[]
  label: string
  readBlocked: boolean
  changingWorker: string | null
  requestWorkerAction: (worker: CompressionWorker, action: CompressionWorkerAction) => void
}

export function CompressionWorkerList({ list, label, ...controls }: WorkerListProps) {
  return (
    <ul className="settings-compression-workers" aria-label={label}>
      {list.map((worker) => (
        <CompressionWorkerRow key={worker.id} worker={worker} {...controls} />
      ))}
    </ul>
  )
}

function CompressionWorkerRow({
  worker,
  ...controls
}: Omit<WorkerListProps, 'list' | 'label'> & { worker: CompressionWorker }) {
  const builtin = worker.id === BUILTIN_COMPRESSION_WORKER_ID
  const online = worker.online && !worker.paused
  return (
    <li className="settings-compression-worker">
      <div className="storage-row">
        <div className="settings-compression-worker-main">
          <div className="settings-compression-worker-name">
            <p className="font-semibold">{worker.name}</p>
            {builtin && worker.name.trim().toLowerCase() !== 'built-in' && (
              <span className="settings-compression-badge">Built-in</span>
            )}
            <span className="settings-compression-status" data-online={online}>
              <span className="settings-compression-dot" data-online={online} aria-hidden="true" />
              {worker.paused ? 'Paused' : worker.online ? 'Online' : 'Offline'}
            </span>
          </div>
          <p className="storage-meta">{formatCompressionTasks(worker.tasks)}</p>
        </div>
        <CompressionWorkerActions worker={worker} {...controls} />
      </div>
    </li>
  )
}

function CompressionWorkerActions({
  worker,
  readBlocked,
  changingWorker,
  requestWorkerAction,
}: Omit<WorkerListProps, 'list' | 'label'> & { worker: CompressionWorker }) {
  const actions = compressionWorkerActions(worker)
  if (!actions.length) return null
  return (
    <div className="storage-actions">
      {actions.map((action) => {
        const label = workerActionLabel(action)
        return (
          <Button
            key={action}
            type="button"
            size="sm"
            variant={action === 'revoke' ? 'danger' : 'outline'}
            aria-label={`${label} ${worker.name}`}
            disabled={readBlocked || changingWorker !== null}
            loading={changingWorker === worker.id}
            onClick={() => requestWorkerAction(worker, action)}
          >
            {label}
          </Button>
        )
      })}
    </div>
  )
}

function workerActionLabel(action: CompressionWorkerAction) {
  if (action === 'pause') return compressionWorkerActionLabels.pause
  if (action === 'resume') return compressionWorkerActionLabels.resume
  return compressionWorkerActionLabels.revoke
}
