import './run-tasks.css'
import { useEffect, useState } from 'react'
import { Link, useLocation } from 'react-router'
import { ArrowRight } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { CompactEmptyState } from '@/components/ui/empty-state'
import { StorageNotice } from '@/modules/storage/storage-ui'
import { createBackfillRunner, type AiProfile } from './machine-learning'
import { createVectorIndexSettings } from './vector-index-settings'
import { VectorIndexPanel } from './vector-index-panel'
import { PeopleSettings } from './people/settings'
import { filteredHash, settingsSectionHash } from '@/modules/settings/navigation'
import type { AdminExtensionProps } from '@/admin-extension'
import { api, vectorIndexApi } from './settings-ml-api'
import { useSnapshot } from './settings-ml-snapshot'
import { ImageJobsPanel } from './settings-ml-jobs'
import { ProcessingAiPanel, WorkersAiPanel } from './settings-ml-panels'
import { RegisterWorker } from './settings-ml-register'
import { useWorkerChanges } from './settings-ml-worker-state'

export { adminSection } from './settings-ml-admin-section'

const WORKER_REFRESH_INTERVAL_MS = 30_000

type WorkerChanges = ReturnType<typeof useWorkerChanges>

function ProcessingLinks({ className }: { className: string }) {
  return (
    <div className={className}>
      <Link className="settings-link" to={filteredHash('workers', 'ai')}>
        Manage workers <ArrowRight size={15} />
      </Link>
      <Link className="settings-link" to={filteredHash('jobs', 'ai')}>
        View jobs <ArrowRight size={15} />
      </Link>
    </div>
  )
}

function RevokeWorkerDialog({ changes }: { changes: WorkerChanges }) {
  const revoke = changes.revoke
  const busy = changes.changing !== null
  return (
    <Dialog
      open={revoke !== null}
      title="Revoke worker?"
      description="This permanently disables this worker’s credentials or enrollment token. To reconnect it, register a new worker."
      className="storage-dialog"
      onClose={changes.closeRevoke}
      busy={busy}
    >
      {revoke !== null && (
        <div className="storage-stack">
          <p className="storage-inset font-semibold [overflow-wrap:anywhere]">{revoke.name}</p>
          <StorageNotice feedback={changes.feedback} />
          <div className="storage-actions storage-actions--end">
            <Button type="button" variant="outline" disabled={busy} onClick={changes.closeRevoke}>
              Cancel
            </Button>
            <Button
              type="button"
              variant="danger"
              loading={busy}
              onClick={() => void changes.changeStatus(revoke, 'revoked')}
            >
              Revoke worker
            </Button>
          </div>
        </div>
      )}
    </Dialog>
  )
}

function ProcessingIndexSection({
  vectorSettings,
  profiles,
}: {
  vectorSettings: ReturnType<typeof createVectorIndexSettings>
  profiles: readonly AiProfile[]
}) {
  return (
    <div className="settings-index">
      <VectorIndexPanel settings={vectorSettings} profiles={profiles} />
      <PeopleSettings vectorSettings={vectorSettings} />
      <div className="not-only:hidden">
        <CompactEmptyState
          illustration="indexing"
          title="Indexing and people grouping unavailable"
          description="These features are not enabled on this server."
        />
      </div>
    </div>
  )
}

export function AdminExtension({ panel }: AdminExtensionProps) {
  const workers = useSnapshot(api.workers)
  const externalWorkers = useSnapshot(api.externalWorkers)
  const builtins = useSnapshot(api.builtins)
  const jobs = useSnapshot(api.jobs)
  const policy = useSnapshot(api.policy)
  const profiles = useSnapshot(api.profiles)
  const catalog = profiles.data?.profiles ?? []
  const [runner] = useState(() => createBackfillRunner(api.backfill))
  const [vectorSettings] = useState(() => createVectorIndexSettings(vectorIndexApi))
  const changes = useWorkerChanges({ workers, externalWorkers, jobs, runner, builtins })
  const refreshWorkers = workers.reload
  const refreshBuiltins = builtins.reload
  useEffect(() => {
    if (panel !== 'processing-ai') return
    function refresh() {
      refreshWorkers()
      refreshBuiltins()
    }
    const timer = window.setInterval(refresh, WORKER_REFRESH_INTERVAL_MS)
    return () => window.clearInterval(timer)
  }, [panel, refreshWorkers, refreshBuiltins])
  const { hash } = useLocation()
  const refreshProcessing = () => {
    changes.reloadWorkers()
    policy.reload()
    profiles.reload()
  }
  return (
    <>
      <div hidden={panel !== 'processing-ai'}>
        <ProcessingAiPanel
          workers={workers}
          externalWorkers={externalWorkers}
          builtins={builtins}
          policy={policy}
          profiles={profiles}
          runner={runner}
          changing={changes.changing}
          hash={hash}
          onRefresh={refreshProcessing}
          onJobsReload={() => { jobs.reload(); profiles.reload() }}
        />
        <ProcessingLinks className="flex gap-5 flex-wrap mt-4" />
      </div>
      <div hidden={panel !== 'processing-index'}>
        <ProcessingIndexSection vectorSettings={vectorSettings} profiles={catalog} />
        <ProcessingLinks className="flex gap-5 flex-wrap mt-3.5" />
      </div>
      <div hidden={panel !== 'workers-ai'}>
        <WorkersAiPanel
          workers={workers}
          externalWorkers={externalWorkers}
          builtins={builtins}
          changes={changes}
          active={panel === 'workers-ai'}
          onReload={changes.reloadWorkers}
          onRegister={() => changes.setRegister(true)}
        />
        <p className="mt-4">
          <Link className="settings-link" to={filteredHash('jobs', 'ai')}>
            View AI jobs <ArrowRight size={15} />
          </Link>
        </p>
        <p>
          <Link className="settings-link" to={settingsSectionHash('processing')}>
            Open Processing <ArrowRight size={15} />
          </Link>
        </p>
      </div>
      <div hidden={panel !== 'jobs-ai'}>
        <ImageJobsPanel
          snapshot={jobs}
          profiles={catalog}
          videoEnabled={!policy.failed && policy.data?.videoFaceEnabled === true}
        />
        <p className="mt-4">
          <Link className="settings-link" to={filteredHash('workers', 'ai')}>
            Manage AI workers <ArrowRight size={15} />
          </Link>
        </p>
      </div>
      {changes.register && (
        <RegisterWorker
          profiles={profiles.failed ? [] : catalog}
          onClose={changes.closeRegistration}
          onRegistered={changes.saveWorker}
          onUnconfirmed={changes.reloadWorkers}
        />
      )}
      <RevokeWorkerDialog changes={changes} />
      {changes.toast}
    </>
  )
}
