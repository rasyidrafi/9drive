import { Bone, LoadingRegion } from '@/components/ui/skeleton'
import { useEffect, useSyncExternalStore } from 'react'
import { Button } from '@/components/ui/button'
import { apiFetch, formatDate } from '@/lib/api'
import { StorageNotice } from '@/modules/storage/storage-ui'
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

  const loaded = !!status
  useEffect(() => {
    if (loaded && (window.location.hash === '#ml-vector-title' || window.location.hash === '#processing-index')) {
      document.getElementById('ml-vector-title')?.focus()
    }
  }, [loaded])

  if (phase === 'disabled') return null

  return <section className="storage-stack" aria-labelledby="ml-vector-title">
    <div className="storage-row gap-y-2">
      <div className="storage-min">
        <h4 id="ml-vector-title" tabIndex={-1} className="font-semibold">Similarity indexing</h4>
      </div>
      <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void settings.refresh()}>{phase === 'loading' ? 'Refreshing…' : 'Refresh index status'}</Button>
    </div>
    {phase === 'loading' && !status && <LoadingRegion label="Checking index…" className="storage-stack">
      <Bone w={148} h={20} />
      {[0, 1].map(i => <div className="storage-check" key={i}><Bone w={16} h={16} /><Bone w="60%" h={12} /></div>)}
    </LoadingRegion>}
    {status && <details className="storage-meta">
      <summary>{phase !== 'ready' && 'Last known: '}{status.healthy ? 'Index online' : 'Index unavailable'} · {status.indexed.toLocaleString()} indexed{status.failed > 0 && ` · ${status.failed} failed`}</summary>
      <p>Qdrant · {status.pending.toLocaleString()} pending · {status.points.toLocaleString()} vectors</p>
      {status.lastSyncAt && <p>Last sync: <time dateTime={status.lastSyncAt}>{formatDate(status.lastSyncAt)}</time></p>}
      <p>The index uses private copies of results. No new analysis runs.</p>
    </details>}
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
          <span>I allow indexing of image embeddings from existing and future results.</span>
        </label>
        <label className="storage-check items-start">
          <input type="checkbox" checked={policy.face} onChange={(event) => settings.setConsent('face', event.target.checked)} />
          <span>I consent to indexing biometric face vectors from existing and future results.</span>
        </label>
      </fieldset>
      {dirty && <p className="storage-meta">Refreshing discards edits. Turning indexing off stops matching immediately. Only index copies are removed.</p>}
      {dirty && phase !== 'failed' && <div className="storage-actions storage-actions--end">
        <Button size="sm" type="submit" disabled={phase !== 'ready' || !dirty}>{phase === 'saving' ? 'Saving…' : 'Save indexing choices'}</Button>
      </div>}
    </form>}
    {phase === 'failed' && <div className="storage-actions storage-actions--end">
      <Button size="sm" type="button" variant="outline" onClick={() => void settings.withdrawBoth()}>Turn off both kinds of indexing</Button>
    </div>}
    {phase === 'saving' && !policy && <p role="status" className="storage-meta">Saving withdrawal…</p>}
  </section>
}
