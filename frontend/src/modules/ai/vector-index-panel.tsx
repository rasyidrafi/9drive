import { useEffect, useSyncExternalStore } from 'react'
import { Button } from '@/components/ui/button'
import { Bone, LoadingRegion } from '@/components/ui/skeleton'
import { formatDate } from '@/lib/api'
import { StorageNotice } from '@/modules/storage/storage-ui'
import {
  type createVectorIndexSettings,
  type VectorPolicy,
  vectorPolicyChanged,
} from './vector-index-settings'

type Settings = ReturnType<typeof createVectorIndexSettings>
type Snapshot = ReturnType<Settings['getSnapshot']>
type Phase = Snapshot['phase']

function useVectorIndexPanel(settings: Settings) {
  const snapshot = useSyncExternalStore(
    settings.subscribe,
    settings.getSnapshot,
    settings.getSnapshot,
  )
  useEffect(() => {
    void settings.refresh()
    return () => settings.cancel()
  }, [settings])

  const loaded = snapshot.status !== null
  useEffect(() => {
    if (
      loaded &&
      (window.location.hash === '#ml-vector-title' || window.location.hash === '#processing-index')
    ) {
      document.getElementById('ml-vector-title')?.focus()
    }
  }, [loaded])
  return snapshot
}

export function VectorIndexPanel({ settings }: { settings: Settings }) {
  const snapshot = useVectorIndexPanel(settings)
  const { phase, status, draft } = snapshot
  const policy = draft ?? status?.policy
  const busy = phase === 'loading' || phase === 'saving'

  if (phase === 'disabled') return null

  return (
    <section className="storage-stack" aria-labelledby="ml-vector-title">
      <div className="storage-row gap-y-2">
        <div className="storage-min">
          <h4 id="ml-vector-title" tabIndex={-1} className="font-semibold">
            Similarity indexing
          </h4>
        </div>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() => void settings.refresh()}
        >
          {phase === 'loading' ? 'Refreshing…' : 'Refresh index status'}
        </Button>
      </div>
      <VectorIndexStatus snapshot={snapshot} />
      <VectorIndexFeedback snapshot={snapshot} />
      <VectorIndexConsent
        settings={settings}
        policy={policy}
        phase={phase}
        dirty={vectorPolicyChanged(snapshot)}
      />
    </section>
  )
}

function VectorIndexConsent({
  settings,
  policy,
  phase,
  dirty,
}: {
  settings: Settings
  policy: VectorPolicy | undefined
  phase: Phase
  dirty: boolean
}) {
  return (
    <>
      {policy && (
        <form
          className="storage-stack"
          onSubmit={(event) => {
            event.preventDefault()
            void settings.save()
          }}
        >
          <fieldset className="storage-stack" disabled={phase !== 'ready'}>
            <legend className="sr-only">Indexing consent</legend>
            <label className="storage-check items-start">
              <input
                type="checkbox"
                checked={policy.image}
                onChange={(event) => settings.setConsent('image', event.target.checked)}
              />
              <span>I allow indexing of image embeddings from existing and future results.</span>
            </label>
            <label className="storage-check items-start">
              <input
                type="checkbox"
                checked={policy.face}
                onChange={(event) => settings.setConsent('face', event.target.checked)}
              />
              <span>
                I consent to indexing biometric face vectors from existing and future results.
              </span>
            </label>
          </fieldset>
          {dirty && (
            <p className="storage-meta">
              Refreshing discards edits. Turning indexing off stops matching immediately. Only index
              copies are removed.
            </p>
          )}
          {dirty && phase !== 'failed' && (
            <div className="storage-actions storage-actions--end">
              <Button size="sm" type="submit" disabled={phase !== 'ready'}>
                {phase === 'saving' ? 'Saving…' : 'Save indexing choices'}
              </Button>
            </div>
          )}
        </form>
      )}
      {phase === 'failed' && (
        <div className="storage-actions storage-actions--end">
          <Button
            size="sm"
            type="button"
            variant="outline"
            onClick={() => void settings.withdrawBoth()}
          >
            Turn off both kinds of indexing
          </Button>
        </div>
      )}
      {phase === 'saving' && !policy && (
        <p role="status" className="storage-meta">
          Saving withdrawal…
        </p>
      )}
    </>
  )
}

function VectorIndexStatus({ snapshot: { status, phase } }: { snapshot: Snapshot }) {
  if (!status) {
    return phase === 'loading' ? (
      <LoadingRegion label="Checking index…" className="storage-stack">
        <Bone w={148} h={20} />
        {['image', 'face'].map((kind) => (
          <div className="storage-check" key={kind}>
            <Bone w={16} h={16} />
            <Bone w="60%" h={12} />
          </div>
        ))}
      </LoadingRegion>
    ) : null
  }

  return (
    <details className="storage-meta">
      <summary>
        {phase !== 'ready' && 'Last known: '}
        {status.healthy ? 'Index online' : 'Index unavailable'} · {status.indexed.toLocaleString()}{' '}
        indexed{status.failed > 0 && ` · ${status.failed} failed`}
      </summary>
      <p>
        Qdrant · {status.pending.toLocaleString()} pending · {status.points.toLocaleString()}{' '}
        vectors
      </p>
      {status.lastSyncAt !== null && (
        <p>
          Last sync: <time dateTime={status.lastSyncAt}>{formatDate(status.lastSyncAt)}</time>
        </p>
      )}
      <p>The index uses private copies of results. No new analysis runs.</p>
    </details>
  )
}

function failureMessage({ notice, status }: Snapshot) {
  if (notice === 'unconfirmed')
    return 'Could not confirm the change. Refresh to check what was saved before enabling indexing.'
  const reason = status
    ? 'Could not refresh. Showing the last known settings.'
    : 'Could not load index status.'
  return `${reason} Refresh successfully before enabling indexing.`
}

function VectorIndexFeedback({ snapshot }: { snapshot: Snapshot }) {
  const { notice, phase } = snapshot
  return (
    <>
      {notice === 'saved' && <StorageNotice feedback={{ text: 'Indexing choices saved.' }} />}
      {notice === 'withdrawn' && (
        <StorageNotice
          feedback={{ text: 'Withdrawal saved. Index cleanup happens in the background.' }}
        />
      )}
      {phase === 'failed' && (
        <StorageNotice feedback={{ error: true, text: failureMessage(snapshot) }} />
      )}
    </>
  )
}
