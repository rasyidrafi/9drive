import { useEffect, useSyncExternalStore } from 'react'
import { Button } from '@/components/ui/button'
import { apiFetch, formatDate } from '@/lib/api'
import { StorageNotice } from '@/pages/storage-settings-ui'
import { createVectorIndexApi, createVectorIndexSettings, vectorPolicyChanged } from './vector-index-settings'

const api = createVectorIndexApi(apiFetch)
export const createVectorIndexPanelSettings = () => createVectorIndexSettings(api)

export function VectorIndexPanel({ settings }: { settings: ReturnType<typeof createVectorIndexPanelSettings> }) {
  const snapshot = useSyncExternalStore(settings.subscribe, settings.getSnapshot, settings.getSnapshot)
  const { phase, status, draft, notice } = snapshot
  const policy = draft ?? status?.policy
  const busy = phase === 'loading' || phase === 'saving'
  const dirty = vectorPolicyChanged(snapshot)

  useEffect(() => {
    void settings.refresh()
    return settings.cancel
  }, [settings])

  if (phase === 'disabled' || (phase === 'loading' && !status && !notice)) return null

  return <section className="storage-stack border-t border-line pt-4" aria-labelledby="ml-vector-title">
    <div className="storage-row gap-y-2">
      <div className="storage-min">
        <h4 id="ml-vector-title" className="font-semibold">Similarity indexing</h4>
        <p className="storage-meta">Qdrant stores a private, derived copy of the vectors you opt to index. This does not run new image processing. Similarity scores do not identify people.</p>
      </div>
      <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void settings.refresh()}>{phase === 'loading' ? 'Refreshing…' : 'Refresh index status'}</Button>
    </div>
    {status && <div className="storage-meta" role="status">
      <p>{phase !== 'ready' && 'Last known status: '}Qdrant {status.healthy ? 'healthy' : 'unavailable'}</p>
      <p>Indexed jobs: {status.indexed.toLocaleString()} · Pending jobs: {status.pending.toLocaleString()} · Failed jobs: {status.failed.toLocaleString()} · Vector points: {status.points.toLocaleString()}</p>
      <p>Last sync: {status.lastSyncAt ? <time dateTime={status.lastSyncAt}>{formatDate(status.lastSyncAt)}</time> : 'Not yet recorded'}</p>
    </div>}
    <p className="storage-meta">Once you save a withdrawal, searches stop using those vectors immediately. Their copies are erased from the index in the background. Original files and saved AI results are not deleted.</p>
    {notice === 'saved' && <StorageNotice feedback={{ text: 'Indexing choices saved.' }} />}
    {notice === 'withdrawn' && <StorageNotice feedback={{ text: 'Withdrawal saved. Index cleanup happens in the background.' }} />}
    {phase === 'failed' && <StorageNotice feedback={{ error: true, text: notice === 'unconfirmed'
      ? 'Could not confirm the change. Refresh to check what was saved before enabling indexing.'
      : `${status ? 'Could not refresh. Showing the last known settings.' : 'Could not load index status.'} Refresh successfully before enabling indexing.` }} />}
    {policy && <form className="storage-stack" onSubmit={(event) => { event.preventDefault(); void settings.save() }}>
      <fieldset className="storage-stack" disabled={phase !== 'ready'}>
        <legend className="sr-only">Indexing consent</legend>
        <label className="storage-check items-start">
          <input type="checkbox" checked={policy.image} onChange={(event) => settings.setConsent('image', event.target.checked)} />
          <span>I allow indexing of image embeddings from existing and new AI results for my images.</span>
        </label>
        <label className="storage-check items-start">
          <input type="checkbox" checked={policy.face} onChange={(event) => settings.setConsent('face', event.target.checked)} />
          <span>I consent to indexing biometric face vectors from existing and new AI results for my images.</span>
        </label>
      </fieldset>
      {dirty && <p className="storage-meta">Refreshing discards unsaved choices.</p>}
      {phase !== 'failed' && <div className="storage-actions storage-actions--end">
        <Button size="sm" type="submit" disabled={phase !== 'ready' || !dirty}>{phase === 'saving' ? 'Saving…' : 'Save indexing choices'}</Button>
      </div>}
    </form>}
    {phase === 'failed' && <div className="storage-actions storage-actions--end">
      <Button size="sm" type="button" variant="outline" onClick={() => void settings.withdrawBoth()}>Turn off both kinds of indexing</Button>
    </div>}
    {phase === 'saving' && !policy && <p role="status" className="storage-meta">Saving withdrawal…</p>}
  </section>
}
