import { SettingsFormActions } from './detail'
import { SettingsSectionTitle } from '@/components/ui/settings-section-header'
import { Plus } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { CompactEmptyState } from '@/components/ui/empty-state'
import type { Feedback } from '@/modules/storage/storage-feedback'
import { StorageNotice } from '@/modules/storage/storage-ui'
import {
  formatMediaFormats,
  mediaTasks,
  mediaWorkerActionLabel,
  mediaWorkerActions,
  routingChoices,
  routingDescription,
  type MediaBuiltin,
  type MediaPolicy,
  type MediaWorker,
  type MediaWorkerStatus,
  type RoutingMode,
} from './media'
import { TimeText } from './media-settings-parts'
import { mediaTaskLabel, mediaWorkerStatusLabel } from './media-settings-labels'
import type { useRoutingEditor } from './media-settings-routing'

type RoutingEditor = ReturnType<typeof useRoutingEditor>

function RoutingField({ workers, id, label, mode, helpId, disabled, warning, onChange }: {
  workers: MediaWorker[]; id: string; label: string; mode: RoutingMode; helpId: string; disabled: boolean; warning?: string
  onChange: (mode: RoutingMode) => void
}) {
  return <label className="storage-field" htmlFor={id}>{label}
    <select id={id} value={mode} disabled={disabled} aria-describedby={helpId} onChange={(event) => onChange(event.target.value as RoutingMode)}>
      {routingChoices.map((choice) => <option key={choice.value} value={choice.value}>{choice.label}</option>)}
      {mode.startsWith('worker:') && !workers.some(worker => mode === `worker:${worker.id}`) && <option disabled value={mode}>Unavailable worker</option>}
      {workers.map(worker => <option key={worker.id} value={`worker:${worker.id}`}>Only {worker.name}</option>)}
    </select>
    <span className="storage-meta" id={helpId}>{routingDescription(mode)}</span>
    {warning !== undefined && <span className="storage-meta">{warning}</span>}
  </label>
}

export function MediaRoutingSection({ editor, policy, title, workers }: { workers: MediaWorker[]; editor: RoutingEditor; policy: MediaPolicy; title: string }) {
  const routing = editor.routing
  const eligible = (task: string) => workers.filter(worker => worker.status !== 'revoked' && worker.grants.some(grant => grant.task === task))
  return <details className="settings-media-section">
    <summary id="media-routing-title" className="font-semibold cursor-pointer">{title}{editor.routingDirty ? ' · Unsaved changes' : ''}</summary>
    <form className="storage-stack mt-3" onSubmit={(event) => void editor.save(event)} aria-labelledby="media-routing-title">
      {routing !== null && <div className="storage-columns">
        <RoutingField workers={eligible('image.thumbnail')} id="media-image-routing" label="Image thumbnail routing" mode={routing.imageRouting} helpId="media-image-routing-help" disabled={editor.disabled} warning={policy.imageEnabled ? undefined : 'Automatic image thumbnails are off in Processing.'} onChange={(value) => editor.change('imageRouting', value)} />
        <RoutingField workers={eligible('video.thumbnail')} id="media-video-routing" label="Video thumbnail routing" mode={routing.videoRouting} helpId="media-video-routing-help" disabled={editor.disabled} warning={policy.videoEnabled ? undefined : 'Automatic video thumbnails are off in Processing.'} onChange={(value) => editor.change('videoRouting', value)} />
      </div>}
      <StorageNotice feedback={editor.feedback} />
      {editor.routingDirty && <SettingsFormActions>
        <Button type="button" variant="outline" disabled={editor.disabled} onClick={editor.reset}>Reset changes</Button>
        <Button type="submit" disabled={editor.disabled} loading={editor.saving}>Save routing</Button>
      </SettingsFormActions>}
    </form>
  </details>
}

export function MediaBuiltinSection({ builtin }: { builtin: MediaBuiltin }) {
  return <div className="settings-media-section" aria-labelledby="media-builtin-title">
    <div className="storage-row">
      <div className="settings-media-heading">
        <SettingsSectionTitle id="media-builtin-title">Built-in worker</SettingsSectionTitle>
        <p className="storage-meta">Runs image and video thumbnail jobs on this server.</p>
      </div>
      <span className="settings-media-status" data-online={builtin.online}>
        <span className="settings-media-dot" data-online={builtin.online} aria-hidden="true" />
        {builtin.online ? 'Online' : 'Offline'}
      </span>
    </div>
    <details className="mt-3"><summary className="cursor-pointer text-[13px] font-medium text-accent">Health &amp; capabilities</summary>
      <dl className="settings-media-facts mt-3" aria-label="Built-in worker health">
        <div><dt>Last seen</dt><dd><TimeText value={builtin.lastSeenAt} fallback="Never" /></dd></div>
        <div><dt>Capacity</dt><dd>{builtin.capacity} {builtin.capacity === 1 ? 'job' : 'jobs'}</dd></div>
        <div><dt>Formats</dt><dd>{formatMediaFormats(builtin.formats)}</dd></div>
        <div><dt>Tasks</dt><dd>{mediaTasks.map((task) => mediaTaskLabel(task)).join(', ')}</dd></div>
      </dl>
    </details>
  </div>
}

function ExternalWorkerRow({ worker, disabled, changingWorker, onStatus, onRevoke }: {
  worker: MediaWorker; disabled: boolean; changingWorker: string | null
  onStatus: (worker: MediaWorker, status: MediaWorkerStatus) => void
  onRevoke: (worker: MediaWorker) => void
}) {
  const grants = worker.grants.length > 0 ? worker.grants.map((grant) => mediaTaskLabel(grant.task)).join(' · ') : 'No task grants'
  return <li>
    <div className="storage-row">
      <div className="settings-media-worker-main">
        <div className="settings-media-worker-name">
          <p className="font-semibold">{worker.name}</p>
          <span className="settings-media-badge" data-status={worker.status}>{mediaWorkerStatusLabel(worker.status)}</span>
          <span className="settings-media-status" data-online={worker.online}>
            <span className="settings-media-dot" data-online={worker.online} aria-hidden="true" />{worker.online ? 'Online' : 'Offline'}
          </span>
        </div>
        <p className="storage-meta">{grants}{' · '}Capacity {worker.capacity} {worker.capacity === 1 ? 'job' : 'jobs'}</p>
        <p className="storage-meta">
          Last seen <TimeText value={worker.lastSeenAt} fallback="Never" /> · Formats {formatMediaFormats(worker.formats)}
        </p>
      </div>
      <div className="storage-actions">
        {mediaWorkerActions(worker.status).map((action) => <Button key={action} type="button" size="sm"
          variant={action === 'revoked' ? 'danger' : 'outline'}
          aria-label={`${mediaWorkerActionLabel(action)} ${worker.name}`}
          disabled={disabled} loading={changingWorker === worker.id && action !== 'revoked'}
          onClick={() => {
            if (action === 'revoked') onRevoke(worker)
            else onStatus(worker, action)
          }}>{mediaWorkerActionLabel(action)}</Button>)}
      </div>
    </div>
  </li>
}

export function MediaExternalWorkersSection({ workers, disabled, changingWorker, feedback, onRegister, onStatus, onRevoke }: {
  workers: readonly MediaWorker[]; disabled: boolean; changingWorker: string | null; feedback: Feedback | null
  onRegister: () => void; onStatus: (worker: MediaWorker, status: MediaWorkerStatus) => void; onRevoke: (worker: MediaWorker) => void
}) {
  return <div className="settings-media-section" aria-labelledby="media-external-title">
    <div className="storage-row">
      <div className="settings-media-heading">
        <SettingsSectionTitle id="media-external-title">External workers</SettingsSectionTitle>
        <p className="storage-meta">Only approved thumbnail tasks are shared.</p>
      </div>
      <Button type="button" size="sm" disabled={disabled} onClick={onRegister}><Plus size={16} aria-hidden="true" />Register worker</Button>
    </div>
    <StorageNotice feedback={feedback} />
    {workers.length === 0
      ? <CompactEmptyState illustration="workers" title="No external workers" description="Register a trusted worker to generate previews elsewhere." />
      : <ul className="settings-media-list" aria-label="External media workers">
        {workers.map((worker) => <ExternalWorkerRow key={worker.id} worker={worker} disabled={disabled} changingWorker={changingWorker} onStatus={onStatus} onRevoke={onRevoke} />)}
      </ul>}
    {workers.length > 0 && <p className="storage-meta">Pausing or revoking a worker releases its unfinished jobs to other eligible workers.</p>}
  </div>
}
