import { useEffect, useState, useSyncExternalStore } from 'react'
import { Skeleton } from '@/components/ui/skeleton'
import { Link } from 'react-router-dom'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { apiFetch, formatDate } from '@/lib/api'
import { StorageNotice } from '@/pages/storage-settings-ui'
import type { createVectorIndexSettings } from '../vector-index-settings'
import { canChangePeopleSettings, createPeopleSettings, createPeopleSettingsApi, type PeopleSettingsAction } from './settings-state'

const api = createPeopleSettingsApi(apiFetch)
const actions = {
  enable: {
    label: 'Enable People grouping',
    description: 'I allow People to use biometric face data from existing and future face analysis results in my library to group similar faces. My private corrections are saved and used for later grouping. This does not run new face analysis, and I can turn grouping off or delete its data at any time.',
    notice: 'People grouping enabled.',
  },
  disable: {
    label: 'Turn off People grouping',
    description: 'Grouping will stop. Existing People groups and corrections are kept; use Delete People data to erase them. Face analysis and biometric indexing choices do not change.',
    notice: 'People grouping turned off. Existing People data was kept.',
  },
  reset: {
    label: 'Delete People data',
    description: 'This permanently deletes your People groups, names, memberships, corrections, undo history, profiles, covers and review queue, and turns off grouping. Your original photos, saved face analysis results and biometric index are not deleted. To remove the biometric index, turn off face indexing in Similarity indexing separately.',
    notice: 'People data deleted and grouping turned off.',
  },
  retry: {
    label: 'Retry failed People work',
    description: 'Retry failed grouping work using saved face analysis results. This does not run new face analysis or delete existing groups and corrections.',
    notice: 'Retry requested for failed People work.',
  },
} satisfies Record<PeopleSettingsAction, { label: string; description: string; notice: string }>

export function PeopleSettings({ vectorSettings }: { vectorSettings: ReturnType<typeof createVectorIndexSettings> }) {
  const [settings] = useState(() => createPeopleSettings(api))
  const snapshot = useSyncExternalStore(settings.subscribe, settings.getSnapshot, settings.getSnapshot)
  const { status, phase, confirmation, indexUpdating, notice } = snapshot

  useEffect(() => {
    const unsubscribe = settings.watchIndexConsent(vectorSettings)
    return () => { unsubscribe(); settings.cancel() }
  }, [settings, vectorSettings])

  if (phase === 'disabled') return null

  const busy = indexUpdating || phase === 'loading' || phase === 'saving'
  const policyAction = status?.enabled ? 'disable' : 'enable'
  const confirmationDetails = confirmation ? actions[confirmation] : null
  const noticeText = notice === 'conflict' ? 'People settings changed before your action could be saved. Review the current status and confirm again if you still want to make the change.'
    : notice === 'unconfirmed' ? 'Could not confirm your action. Check the refreshed People status before trying again.'
    : notice ? actions[notice].notice : null

  return <section className="storage-stack border-t border-line pt-4" aria-labelledby="ml-people-title">
    <div className="storage-row gap-y-2">
      <div className="storage-min">
        <h4 id="ml-people-title" className="font-semibold">People grouping</h4>
        <p className="storage-meta">Optional and off by default. People groups similar faces in your private library using existing and new face analysis results. It does not identify people by name. Names and corrections you add stay in your account; corrections can help group future photos.</p>
      </div>
      <div className="storage-actions">
        {status && <Link to="/people" className="font-semibold text-accent underline underline-offset-4">Open People</Link>}
        <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void settings.refresh()}>{phase === 'loading' ? 'Refreshing…' : 'Refresh People status'}</Button>
      </div>
    </div>
    <p className="storage-meta">People needs separate grouping consent and biometric face indexing. Turning off face indexing blocks grouping. Turning off grouping alone keeps People data until you delete it here.</p>
    {busy && (phase === 'saving' ? <p className="storage-meta" role="status">Updating People…</p> : <Skeleton count={1} label="Checking People status…" />)}
    {noticeText && <StorageNotice feedback={{ text: noticeText, error: notice === 'conflict' || notice === 'unconfirmed' }} />}
    {phase === 'failed' && <StorageNotice feedback={{ text: status ? 'Could not refresh People. Showing the last known status. Refresh successfully before making changes.' : 'Could not load People status. Try refreshing.', error: true }} />}
    {status && <>
      <div className="storage-meta" role="status">
        <p>{(phase !== 'ready' || indexUpdating) && 'Last known status: '}{status.enabled
          ? status.indexing ? 'People grouping is on.' : 'People grouping is blocked because biometric face indexing is off.'
          : 'People grouping is off.'}</p>
        {!status.indexing && <p>To enable grouping, first allow biometric face indexing in Similarity indexing above.</p>}
        {!status.healthy && <p>The grouping service is temporarily unavailable.</p>}
        {status.enabled && status.indexing && !status.calibrated && <p>Automatic grouping is waiting for a calibrated face model.</p>}
        <p>Last sync: {status.lastSyncAt ? <time dateTime={status.lastSyncAt}>{formatDate(status.lastSyncAt)}</time> : 'Not yet recorded'}</p>
      </div>
      <dl className="storage-inset grid grid-cols-2 gap-3 sm:grid-cols-4" aria-label="People progress">
        {([['Pending', status.pending], ['Failed', status.failed], ['Processed', status.processed], ['To review', status.review]] as const).map(([label, count]) => <div key={label}>
          <dt className="storage-meta">{label}</dt><dd className="font-semibold tabular-nums">{count.toLocaleString()}</dd>
        </div>)}
      </dl>
      <div className="storage-actions">
        <Button type="button" size="sm" variant={status.enabled ? 'outline' : 'default'} disabled={!canChangePeopleSettings(snapshot, policyAction)} onClick={() => settings.open(policyAction)}>{actions[policyAction].label}</Button>
        {status.failed > 0 && <Button type="button" size="sm" variant="outline" disabled={!canChangePeopleSettings(snapshot, 'retry')} onClick={() => settings.open('retry')}>{actions.retry.label}</Button>}
        <Button type="button" size="sm" variant="danger" disabled={!canChangePeopleSettings(snapshot, 'reset')} onClick={() => settings.open('reset')}>{actions.reset.label}</Button>
      </div>
    </>}
    {confirmation && confirmationDetails && <Dialog open title={`${confirmationDetails.label}?`} description={confirmationDetails.description} className="storage-dialog" onClose={settings.close}>
      <div className="storage-actions storage-actions--end">
        <Button type="button" variant="outline" onClick={settings.close}>Cancel</Button>
        <Button type="button" variant={confirmation === 'reset' ? 'danger' : 'default'} onClick={() => void settings.confirm()}>{confirmationDetails.label}</Button>
      </div>
    </Dialog>}
  </section>
}
