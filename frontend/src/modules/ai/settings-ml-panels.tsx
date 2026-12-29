import { SettingsSectionTitle } from '@/components/ui/settings-section-header'
import { useVisited } from '@/modules/settings/settings-panel'
import { Server } from 'lucide-react'
import { Bone, LoadingRegion } from '@/components/ui/skeleton'
import { Button } from '@/components/ui/button'
import { StorageNotice } from '@/modules/storage/storage-ui'
import { SettingsRefresh, SettingsSubtabs } from '@/modules/settings/detail'
import { processingAiHash, processingAiTabForHash, processingAiTabs, type ProcessingAiTab } from '@/modules/settings/navigation'
import { LibraryBackfill, LibraryBackfillLoading } from './settings-ml-backfill'
import type { BackfillRunner } from './settings-ml-backfill-model'
import { AutomaticPolicyPanel } from './settings-ml-policy-panel'
import type { AiPolicy, ImageWorker, Profiles } from './machine-learning'
import { ProfilesPanel } from './settings-ml-profiles'
import type { Snapshot } from './settings-ml-snapshot'
import type { useWorkerChanges } from './settings-ml-worker-state'
import { WorkerList } from './settings-ml-worker-list'
import { AiRoutingSection } from './settings-ml-routing-panel'

type WorkersSnapshot = Snapshot<{ workers: ImageWorker[] }>

function aiTabLabel(tab: ProcessingAiTab) {
  if (tab === 'profiles') return 'Historical profiles'
  return tab === 'settings' ? 'Settings' : 'Tasks'
}

function ProcessingAiTabs({ tab }: { tab: ProcessingAiTab }) {
  return <SettingsSubtabs label="AI features" value={tab} href={processingAiHash}
    items={processingAiTabs.map(id => ({ id, label: aiTabLabel(id) }))} />
}

function ProcessingStatus({ workers, policy, profiles, onRefresh }: {
  workers: WorkersSnapshot
  policy: Snapshot<AiPolicy>
  profiles: Snapshot<Profiles>
  onRefresh: () => void
}) {
  if (!workers.failed && !policy.failed && !profiles.failed) return null
  return <div className="storage-row"><p role="alert">Could not load library task availability.</p><Button type="button" onClick={onRefresh}>Retry</Button></div>
}

function ProcessingBackfill({ workers, policy, profiles, runner, changing, hash, active, onJobsReload }: {
  workers: WorkersSnapshot
  policy: Snapshot<AiPolicy>
  profiles: Snapshot<Profiles>
  runner: BackfillRunner
  changing: string | null
  hash: string
  active: boolean
  onJobsReload: () => void
}) {
  if ([workers, policy, profiles].some(snapshot => snapshot.loading && snapshot.data === null)) return <LibraryBackfillLoading />
  if (workers.data === null) return null
  const unavailable = workers.failed || policy.failed || profiles.failed || changing !== null
  return <LibraryBackfill policy={policy.data} profiles={profiles.data?.profiles ?? []} workers={workers.data.workers} unavailable={unavailable} runner={runner} onFinished={onJobsReload} hash={hash} active={active} />
}

function processingLoading({ workers, externalWorkers, policy }: {
  workers: WorkersSnapshot
  externalWorkers: WorkersSnapshot
  policy: Snapshot<AiPolicy>
}) {
  return workers.loading || externalWorkers.loading || policy.loading
}

export function ProcessingAiPanel({ workers, externalWorkers, policy, profiles, runner, changing, hash, onRefresh, onJobsReload }: {
  workers: WorkersSnapshot
  externalWorkers: WorkersSnapshot
  policy: Snapshot<AiPolicy>
  profiles: Snapshot<Profiles>
  runner: BackfillRunner
  changing: string | null
  hash: string
  onRefresh: () => void
  onJobsReload: () => void
}) {
  const loading = profiles.loading || processingLoading({ workers, externalWorkers, policy })
  const tab = processingAiTabForHash(hash)
  return <div className="storage-stack">
    <SettingsRefresh scope="processing-ai" disabled={loading} busy={loading} onClick={onRefresh} />
    <ProcessingAiTabs tab={tab} />
    <div hidden={tab !== 'settings'}>
      <AutomaticPolicyPanel snapshot={policy} profiles={profiles.failed ? [] : profiles.data?.profiles ?? []} workers={workers.data?.workers ?? null} onSaved={onJobsReload} />
    </div>
    <div hidden={tab !== 'tasks'}>
      <ProcessingStatus workers={workers} policy={policy} profiles={profiles} onRefresh={onRefresh} />
      <ProcessingBackfill workers={workers} policy={policy} profiles={profiles} runner={runner} changing={changing} hash={hash} active={tab === 'tasks'} onJobsReload={onJobsReload} />
    </div>
    <div hidden={tab !== 'profiles'}>
      <ProfilesPanel snapshot={profiles} policy={policy} onSaved={onJobsReload} />
    </div>
  </div>
}

type WorkerChanges = ReturnType<typeof useWorkerChanges>

function ExternalWorkersHeader({ externalWorkers, changes, onRegister }: {
  externalWorkers: WorkersSnapshot
  changes: WorkerChanges
  onRegister: () => void
}) {
  const data = externalWorkers.data
  const count = data === null ? '' : data.workers.length === 0 ? 'None registered' : `${data.workers.length} registered`
  const disabled = externalWorkers.loading || externalWorkers.failed || changes.changing !== null
  return <div className="storage-row">
    <div className="storage-min">
      <div className="flex flex-wrap items-center gap-2">
        <Server size={17} aria-hidden="true" className="shrink-0 text-dim" />
        <SettingsSectionTitle>External AI workers</SettingsSectionTitle>
        {data !== null && <span className="text-xs text-dim">{count}</span>}
      </div>
      {data !== null && data.workers.length > 0 && <p className="storage-meta">Only register workers you trust. Workers receive only tasks and data covered by their grants.</p>}
    </div>
    <div className="storage-actions">
      <Button type="button" size="sm" disabled={disabled} onClick={onRegister}>Register worker</Button>
    </div>
  </div>
}

function ExternalWorkersBody({ externalWorkers, changes }: {
  externalWorkers: WorkersSnapshot
  changes: WorkerChanges
}) {
  const data = externalWorkers.data
  const loading = externalWorkers.loading
  const failed = externalWorkers.failed
  return <>
    {loading && data === null && <LoadingRegion label="Loading external workers…"><Bone w={196} h={20} /></LoadingRegion>}
    {failed && <StorageNotice feedback={{ text: data !== null ? 'Could not refresh external workers. Showing the last known statuses.' : 'Could not load external workers.', error: true }} />}
    {data !== null && <WorkerList workers={data.workers} changing={changes.changing} disabled={loading || failed || changes.changing !== null} onAction={(worker, action) => {
      if (action === 'revoked') changes.requestRevoke(worker)
      else void changes.changeStatus(worker, action)
    }} />}
    {data?.workers.some(worker => worker.status === 'active') && <p className="storage-meta">Pausing or revoking a worker releases its jobs to other workers that can run them.</p>}
  </>
}

function ExternalWorkersSection({ externalWorkers, changes, onRegister }: {
  externalWorkers: WorkersSnapshot
  changes: WorkerChanges
  onRegister: () => void
}) {
  return <div className="pt-4">
    <ExternalWorkersHeader externalWorkers={externalWorkers} changes={changes} onRegister={onRegister} />
    <ExternalWorkersBody externalWorkers={externalWorkers} changes={changes} />
  </div>
}

export function WorkersAiPanel({ workers, externalWorkers, changes, active = true, onReload, onRegister }: {
  workers: WorkersSnapshot
  externalWorkers: WorkersSnapshot
  changes: WorkerChanges
  active?: boolean
  onReload: () => void
  onRegister: () => void
}) {
  const loading = workers.loading || externalWorkers.loading
  const visited = useVisited(active)
  const routingWorkers = externalWorkers.data?.workers ?? []
  return <>
    <StorageNotice feedback={changes.feedback} />
    <SettingsRefresh scope="workers-ai" disabled={loading || changes.changing !== null} busy={loading} onClick={onReload} />
    {visited && (
      <AiRoutingSection
        workers={routingWorkers}
        readBlocked={changes.changing !== null || externalWorkers.failed || externalWorkers.loading || externalWorkers.data === null}
      />
    )}
    <ExternalWorkersSection externalWorkers={externalWorkers} changes={changes} onRegister={onRegister} />
  </>
}
