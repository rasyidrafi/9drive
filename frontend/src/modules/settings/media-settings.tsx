import { SettingsSectionHeader } from '@/components/ui/settings-section-header'
import { PanelContent } from './settings-panel'
import { useState } from 'react'
import { ArrowRight, Film, Image as ImageIcon, ScanFace } from 'lucide-react'
import { Link, useLocation } from 'react-router'
import { Button } from '@/components/ui/button'
import { StorageNotice } from '@/modules/storage/storage-ui'
import { apiFetch } from '@/lib/api'
import { SettingsFormActions, SettingsRefresh, SettingsSubtabs } from './detail'
import { filteredHash, thumbnailsHash, thumbnailsTabForHash, thumbnailsTabs } from './navigation'
import { MediaHistory } from './media-settings-history'
import { WorkerTokenDialog } from './worker-token-dialog'
import { hasIssuedWorkerToken } from './worker-registration'
import {
  notifyMediaChanged,
  validateMediaWorkerDraft,
  type MediaOverview,
  type MediaWorker,
  type MediaWorkerConfig,
  type MediaWorkerRegistration,
  type MediaWorkerStatus,
  type PolicyPatch,
} from './media'
import { useMediaOverview } from './media-settings-overview'
import { OverviewError, ProcessingLoading, WorkersLoading } from './media-settings-parts'
import { useRoutingEditor } from './media-settings-routing'
import { useIssuedWorkerToken, useWorkerLifecycle } from './media-settings-workers-state'
import { MediaExternalWorkersSection, MediaRoutingSection } from './media-settings-workers-parts'
import { RegisterWorkerDialog, RevokeWorkerDialog } from './media-settings-worker-dialogs'
import { useRetryFailedJobs } from './media-settings-jobs'
import { MediaJobsList, MediaJobsRetry } from './media-settings-jobs-parts'
import { useAutomationEditor, useBackfillAction } from './media-settings-processing'
import { MediaBackfillSection, MediaStorageCacheSection } from './media-settings-processing-parts'
import './media-settings.css'
import './media-settings-thumbnails.css'

async function loadMediaOverview(signal: AbortSignal) {
  return await apiFetch<MediaOverview>('/system/media/overview', { signal, cache: 'no-store' })
}

async function saveMediaPolicy(patch: PolicyPatch) {
  return await apiFetch<void>('/system/media/policy', { method: 'PATCH', body: JSON.stringify(patch) })
}

async function startMediaBackfill() {
  return await apiFetch<void>('/system/media/backfill', { method: 'POST', body: JSON.stringify({}) })
}

async function retryFailedMediaJobs(jobId?: string) {
  return await apiFetch<void>('/system/media/retry', { method: 'POST', body: JSON.stringify({ jobId }) })
}

async function registerMediaWorker(config: MediaWorkerConfig) {
  const registration = await apiFetch<MediaWorkerRegistration>('/system/media/workers', { method: 'POST', cache: 'no-store', body: JSON.stringify({ ...config, trusted: true }) })
  if (!hasIssuedWorkerToken(registration)) throw new Error('Registration returned no one-time token')
  return registration
}

async function updateMediaWorker(worker: MediaWorker, status: MediaWorkerStatus) {
  return await apiFetch<void>(`/system/media/workers/${encodeURIComponent(worker.id)}`, { method: 'PATCH', body: JSON.stringify({ status }) })
}

async function loadPersonalMediaOverview(signal: AbortSignal) {
  return await apiFetch<MediaOverview>('/me/media/overview', { signal, cache: 'no-store' })
}

async function savePersonalMediaPolicy(patch: PolicyPatch) {
  return await apiFetch<void>('/me/media/policy', { method: 'PATCH', body: JSON.stringify(patch) })
}

async function registerPersonalMediaWorker(config: MediaWorkerConfig) {
  const registration = await apiFetch<MediaWorkerRegistration>('/me/media/workers', { method: 'POST', cache: 'no-store', body: JSON.stringify({ ...config, trusted: true }) })
  if (!hasIssuedWorkerToken(registration)) throw new Error('Registration returned no one-time token')
  return registration
}

async function updatePersonalMediaWorker(worker: MediaWorker, status: MediaWorkerStatus) {
  return await apiFetch<void>(`/me/media/workers/${encodeURIComponent(worker.id)}`, { method: 'PATCH', body: JSON.stringify({ status }) })
}

function mediaWorkerApi(personal: boolean) {
  return personal
    ? { load: loadPersonalMediaOverview, savePolicy: savePersonalMediaPolicy, update: updatePersonalMediaWorker, register: registerPersonalMediaWorker }
    : { load: loadMediaOverview, savePolicy: saveMediaPolicy, update: updateMediaWorker, register: registerMediaWorker }
}

export function MediaWorkers({ personal = false }: { personal?: boolean }) {
  const api = mediaWorkerApi(personal)
  const overview = useMediaOverview(api.load)
  const route = useRoutingEditor({ data: overview.data, setData: overview.setData, loading: overview.loading, hasError: overview.error !== '', refresh: overview.refresh, savePolicy: api.savePolicy })
  const lifecycle = useWorkerLifecycle({ setData: overview.setData, loading: overview.loading, hasError: overview.error !== '', refresh: overview.refresh, updateWorker: api.update })
  const token = useIssuedWorkerToken()
  const [registerOpen, setRegisterOpen] = useState(false)
  const readBlocked = overview.loading || overview.error !== ''
  const actionsDisabled = readBlocked || lifecycle.changingWorker !== null

  function handleRegistered(registration: MediaWorkerRegistration) {
    setRegisterOpen(false)
    token.show(registration)
    lifecycle.setFeedback({ text: 'Worker registered and active.' })
    notifyMediaChanged()
  }

  return <PanelContent><div id="media-workers" className="storage-stack settings-media">
    <SettingsRefresh scope="workers-thumbnails" busy={overview.loading} disabled={overview.loading} onClick={() => void overview.refresh()} />
    {overview.loading && overview.data === null && <WorkersLoading />}
    <OverviewError error={overview.error} data={overview.data} loading={overview.loading} onRetry={() => void overview.refresh()} />
    {overview.data && <div className="storage-stack" aria-busy={overview.loading}>
      <MediaRoutingSection workers={overview.data.workers} editor={route} policy={overview.data.policy} title="Thumbnail routing" />
      <MediaExternalWorkersSection workers={overview.data.workers} disabled={actionsDisabled} changingWorker={lifecycle.changingWorker} feedback={lifecycle.feedback}
        onRegister={() => setRegisterOpen(true)} onStatus={(worker, status) => void lifecycle.changeStatus(worker, status)} onRevoke={lifecycle.requestRevoke} />
    </div>}
    {!personal && <p><Link className="settings-link" to={filteredHash('jobs', 'thumbnails')}>View jobs <ArrowRight size={15} /></Link></p>}
    {registerOpen && <RegisterWorkerDialog validateDraft={validateMediaWorkerDraft} onSubmit={api.register}
      onRegistered={handleRegistered} onFailed={notifyMediaChanged} onClose={() => setRegisterOpen(false)} submitLabel="Approve and register" />}
    {lifecycle.toast}
    <RevokeWorkerDialog target={lifecycle.revokeTarget} changingWorker={lifecycle.changingWorker} readBlocked={readBlocked}
      error={lifecycle.revokeError} onChange={(worker, status) => void lifecycle.changeStatus(worker, status)} onCancel={lifecycle.closeRevoke} />
    <WorkerTokenDialog tokenInputId="media-worker-token" copyState={token.copyState} onCopy={() => void token.copyToken()} onClose={token.close}
      worker={token.issued && { name: token.issued.worker.name, token: token.issued.token, detail: <>Active · Worker ID <code className="settings-media-code">{token.issued.worker.id}</code></> }} />
  </div></PanelContent>
}

export function MediaJobs() {
  const overview = useMediaOverview(loadMediaOverview)
  const retry = useRetryFailedJobs({ data: overview.data, loading: overview.loading, hasError: overview.error !== '', refresh: overview.refresh, retry: retryFailedMediaJobs })
  return <PanelContent><section className="storage-stack settings-media" aria-label="Media jobs">
    <SettingsRefresh scope="jobs-thumbnails" busy={overview.loading} disabled={overview.loading} onClick={() => void overview.refresh()} />
    <SettingsSectionHeader title="Recent jobs" wrap />
    {overview.loading && overview.data === null && <WorkersLoading />}
    <OverviewError error={overview.error} data={overview.data} loading={overview.loading} onRetry={() => void overview.refresh()} />
    {overview.data && <div className="storage-stack" aria-busy={overview.loading}>
      <div className="settings-media-section"><MediaJobsList data={overview.data} retry={retry} /></div>
      <MediaJobsRetry title="Retry failed jobs" failedCount={retry.failedCount} busy={retry.pending === 'all'} disabled={retry.readBlocked || retry.busy} onRetry={() => void retry.retryFailed()} />
      <StorageNotice feedback={retry.feedback} />
    </div>}
    <p><Link className="settings-link" to={filteredHash('workers', 'thumbnails')}>Manage workers <ArrowRight size={15} /></Link></p>
  </section></PanelContent>
}

export function MediaProcessing() {
  const overview = useMediaOverview(loadMediaOverview)
  const automation = useAutomationEditor({ data: overview.data, setData: overview.setData, loading: overview.loading, hasError: overview.error !== '', savePolicy: saveMediaPolicy })
  const backfill = useBackfillAction({ data: overview.data, loading: overview.loading, hasError: overview.error !== '', savingAutomation: automation.saving, refresh: overview.refresh, start: startMediaBackfill })
  const tab = thumbnailsTabForHash(useLocation().hash)
  return <PanelContent><section id="media-processing" className="storage-stack settings-media" aria-label="Thumbnails">
    <SettingsRefresh scope="processing-thumbnails" busy={overview.loading} disabled={overview.loading} onClick={() => void overview.refresh()} />
    <SettingsSubtabs label="Thumbnails" value={tab} items={thumbnailsTabs.map(id => ({ id, label: id === 'history' ? 'History' : 'Settings' }))} href={thumbnailsHash} />
    <div hidden={tab !== 'settings'}>
    {overview.loading && overview.data === null && <ProcessingLoading />}
    {tab === 'settings' && <OverviewError error={overview.error} data={overview.data} loading={overview.loading} onRetry={() => void overview.refresh()} />}
    {overview.data && <div className="thumbnail-settings" aria-busy={overview.loading}>
      <SettingsSectionHeader id="media-automation-title" title="Automatic thumbnail generation" />
      <div className="thumbnail-generation" aria-labelledby="media-automation-title">
        {automation.automation && <fieldset className="thumbnail-rows" disabled={automation.disabled}>
          <label className="policy-row policy-row-flat">
            <ImageIcon size={18} aria-hidden="true" />
            <span>Image thumbnails<span className="storage-meta block">Create small previews of photos.</span></span>
            <input type="checkbox" role="switch" className="policy-switch" aria-checked={automation.automation.imageEnabled} checked={automation.automation.imageEnabled}
              onChange={(event) => automation.change('imageEnabled', event.target.checked)} />
          </label>
          <label className="policy-row policy-row-flat">
            <Film size={18} aria-hidden="true" />
            <span>Video thumbnails<span className="storage-meta block">Use a frame from each video.</span></span>
            <input type="checkbox" role="switch" className="policy-switch" aria-checked={automation.automation.videoEnabled} checked={automation.automation.videoEnabled}
              onChange={(event) => automation.change('videoEnabled', event.target.checked)} />
          </label>
        </fieldset>}
        <div className="policy-row policy-row-flat">
          <ScanFace size={18} aria-hidden="true" />
          <span>Face thumbnails<span className="storage-meta block">On when face indexing and People grouping are enabled. Requires face analysis.</span></span>
          <span className="thumbnail-status">{overview.data.faceThumbnailsEnabled ? 'Enabled' : 'Off'}</span>
        </div>
        <SettingsFormActions>
          <Button variant="outline" disabled={automation.disabled || !automation.dirty} onClick={automation.reset}>Reset changes</Button>
          <Button disabled={automation.disabled || !automation.dirty} loading={automation.saving} onClick={() => void automation.save()}>Save thumbnail settings</Button>
        </SettingsFormActions>
        <StorageNotice feedback={automation.feedback} />
      </div>
      <MediaBackfillSection policy={overview.data.policy} faceEnabled={overview.data.faceThumbnailsEnabled === true} busy={backfill.busy} disabled={backfill.actionsDisabled} onStart={() => void backfill.startBackfill()} />
      <StorageNotice feedback={backfill.feedback} />
      <MediaStorageCacheSection data={overview.data} />
    </div>}
    </div>
    <div hidden={tab !== 'history'}>
      <MediaHistory active={tab === 'history'} />
    </div>
  </section></PanelContent>
}
