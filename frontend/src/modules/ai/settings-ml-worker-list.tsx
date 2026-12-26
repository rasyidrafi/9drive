import { Button } from '@/components/ui/button'
import { CompactEmptyState } from '@/components/ui/empty-state'
import { formatDate } from '@/lib/api'
import { describeGrant, isModelAgnosticTask, workerActions, type ImageWorker, type WorkerAction } from './machine-learning'
import { workerActionLabel, workerStatusLabel } from './settings-ml-worker-presentation'

function workerStatusText(worker: ImageWorker): string {
  if (worker.status !== 'active') return workerStatusLabel(worker.status)
  return worker.online ? 'Online' : 'Offline'
}

function WorkerConfigDetails({ worker }: { worker: ImageWorker }) {
  return <details className="storage-meta">
    <summary>Worker configuration</summary>
    {worker.grants.map(grant => <p key={JSON.stringify([grant.task, grant.modelId, grant.modelRevision])}>{describeGrant(grant)}</p>)}
    {worker.grants.some(grant => isModelAgnosticTask(grant.task) && grant.modelId === '') && <p>On the worker host, fill in the blank model IDs and revisions below before registering.</p>}
    <code>NINE_DRIVE_GRANTS={JSON.stringify(worker.grants)}</code>
  </details>
}

function WorkerConnection({ worker }: { worker: ImageWorker }) {
  const expiry = worker.enrollmentExpiresAt
  if (worker.status === 'pending' && expiry !== null && expiry !== '') {
    return <p className="storage-meta">Enrollment expires <time dateTime={expiry}>{formatDate(expiry)}</time>.</p>
  }
  const lastSeen = worker.lastSeenAt
  return <p className="storage-meta">{lastSeen !== null && lastSeen !== '' ? <>Last seen <time dateTime={lastSeen}>{formatDate(lastSeen)}</time></> : 'Never connected'}</p>
}

function WorkerMeta({ worker }: { worker: ImageWorker }) {
  return <>
    <p className="font-semibold">{worker.name} <span className="storage-meta font-normal">· {workerStatusText(worker)}</span></p>
    <p className="storage-meta">Up to {worker.maxConcurrency} concurrent {worker.maxConcurrency === 1 ? 'job' : 'jobs'}</p>
    <WorkerConfigDetails worker={worker} />
    <WorkerConnection worker={worker} />
  </>
}

function WorkerActions({ worker, changing, disabled, onAction }: {
  worker: ImageWorker
  changing: string | null
  disabled: boolean
  onAction: (worker: ImageWorker, action: WorkerAction) => void
}) {
  return <div className="storage-actions">
    {workerActions(worker.status).map(action => <Button key={action} type="button" size="sm" variant={action === 'revoked' ? 'danger' : 'outline'}
      aria-label={`${workerActionLabel(action)}: ${worker.name}`} disabled={disabled} onClick={() => onAction(worker, action)}>{changing === worker.id ? 'Updating…' : workerActionLabel(action)}</Button>)}
  </div>
}

export function WorkerList({ workers, changing, disabled, onAction }: {
  workers: ImageWorker[]
  changing: string | null
  disabled: boolean
  onAction: (worker: ImageWorker, action: WorkerAction) => void
}) {
  if (workers.length === 0) return <CompactEmptyState illustration="workers" title="No workers registered" description="Register a trusted worker to process image tasks." />
  return <ul className="divide-y divide-line border-y border-line">
    {workers.map(worker => <li key={worker.id} className="storage-row gap-y-2 py-3">
      <div className="min-w-0 [overflow-wrap:anywhere]">
        <WorkerMeta worker={worker} />
      </div>
      <WorkerActions worker={worker} changing={changing} disabled={disabled} onAction={onAction} />
    </li>)}
  </ul>
}
