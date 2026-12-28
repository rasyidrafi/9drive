import { LoaderCircle, RefreshCw, Settings, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { buttonVariants } from '@/components/ui/button-variants'
import { EmptyState } from '@/components/ui/empty-state'
import { PageHeader } from '@/components/drive/PageHeader'
import { cn } from '@/lib/utils'
import type { Status } from './api'
import { PeopleLoading } from './loading'
import type { PeopleCollections, PeopleStatusState } from './people-collections'
import { historyLabel, plural } from './people-format'
import type { Notice } from './people-types'

function StatusErrorBanner({ state, busy, onRetry }: { state: PeopleStatusState; busy: boolean; onRetry: () => void }) {
  if (!state.error || state.unavailable) return null
  return (
    <div role="alert" className="mb-5 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line bg-surface px-4 py-3 text-sm">
      <span>{state.status !== null ? 'Couldn’t refresh People status. Showing the last known status.' : 'Couldn’t load People status.'}</span>
      <Button type="button" variant="outline" size="sm" disabled={busy} onClick={onRetry}>Try again</Button>
    </div>
  )
}

function ProcessingBanners({ status, showFailures }: { status: Status | null; showFailures: boolean }) {
  if (status === null || !status.enabled || !status.indexing) return null
  return (
    <>
      {!status.workerAvailable && <p role="status" className="mb-5 rounded-xl border border-line bg-surface px-4 py-3 text-sm">
        No compatible face analysis worker is available. Check face analysis and the YuNet + EdgeFace-S GAMMA worker in <a className="underline" href="/settings#ml-people-title">Settings</a>.
      </p>}
      {status.pendingIndex > 0 && <p role="status" className="mb-5 rounded-xl border border-line bg-surface px-4 py-3 text-sm">
        Waiting for biometric indexing: {plural(status.pendingIndex, 'face')}.
      </p>}
      {showFailures && status.failed > 0 && <p role="alert" className="mb-5 rounded-xl border border-line bg-surface px-4 py-3 text-sm">
        People processing failed for {plural(status.failed, 'item')}. Check indexing or retry grouping in <a className="underline" href="/settings#ml-people-title">People settings</a>.
      </p>}
    </>
  )
}

function UnhealthyBanner({ status, allowed }: { status: Status | null; allowed: boolean }) {
  if (!allowed || status === null || status.healthy) return null
  return (
    <p role="alert" className="mb-5 rounded-xl border border-line bg-surface px-4 py-3 text-sm">
      The grouping service is temporarily unavailable. Your photos and saved corrections are safe; lists below may be out of date.
    </p>
  )
}

export function PeoplePendingStatus({ status, allowed }: { status: Status | null; allowed: boolean }) {
  if (!allowed || status === null || status.pending <= 0) return null
  const lastSyncAt = status.lastSyncAt
  return (
    <p role="status" className="text-sm sm:ml-auto sm:text-right">
      Grouping faces… {plural(status.pending, 'face')} pending{lastSyncAt !== null ? <> · Last sync <time dateTime={lastSyncAt}>{new Date(lastSyncAt).toLocaleString()}</time></> : ''}.
    </p>
  )
}

export function PeopleStatusBanners({ state, allowed, busy, showFailures = true }: { state: PeopleStatusState; allowed: boolean; busy: boolean; showFailures?: boolean }) {
  return (
    <>
      <StatusErrorBanner state={state} busy={busy} onRetry={state.retry} />
      <ProcessingBanners status={state.status} showFailures={showFailures} />
      <UnhealthyBanner status={state.status} allowed={allowed} />
    </>
  )
}

function keyedHistory(history: Status['history']) {
  const occurrences = new Map<string, number>()
  return history.map((entry) => {
    const key = JSON.stringify([entry.kind, entry.createdAt])
    const occurrence = (occurrences.get(key) ?? 0) + 1
    occurrences.set(key, occurrence)
    return { ...entry, key: `${key}:${occurrence}` }
  })
}

export function PeopleHistory({ status }: { status: Status }) {
  return (
    <>
      {!status.canUndo && status.undoConflict !== null && <p role="status" className="mb-4 text-sm text-dim">
        Can’t undo the latest change: {status.undoConflict}
      </p>}
      {status.history.length > 0 && <details className="mb-5 rounded-xl border border-line bg-surface px-4 py-3 text-sm">
        <summary className="cursor-pointer font-semibold">People history</summary>
        <ol className="mt-2 grid gap-1 text-dim">
          {keyedHistory(status.history).map(({ kind, createdAt, key }) => <li key={key}>
            {historyLabel(kind)} · <time dateTime={createdAt}>{new Date(createdAt).toLocaleString()}</time>
          </li>)}
        </ol>
      </details>}
    </>
  )
}

export function PeopleNotice({ notice, onDismiss }: { notice: Notice; onDismiss: () => void }) {
  if (notice === null) return null
  return (
    <div role={notice.error ? 'alert' : 'status'}
      className={cn('mb-5 flex items-start justify-between gap-3 rounded-xl border px-4 py-3 text-sm',
        notice.error ? 'border-danger/40 bg-danger/10 text-danger' : 'border-line bg-inset text-ink')}>
      <span>{notice.text}</span>
      <button type="button" aria-label="Dismiss notice" className="shrink-0 rounded-md p-0.5 hover:bg-line" onClick={onDismiss}>
        <X size={16} aria-hidden="true" />
      </button>
    </div>
  )
}

export function PeopleSaving({ busy }: { busy: boolean }) {
  if (!busy) return null
  return (
    <p role="status" className="mt-4 inline-flex items-center gap-2 text-sm text-dim">
      <LoaderCircle size={16} aria-hidden="true" className="animate-spin" /> Saving…
    </p>
  )
}

function UnavailableError({ unavailable, onRetry }: { unavailable: boolean; onRetry: () => void }) {
  return (
    <EmptyState illustration="people" title={unavailable ? 'People is unavailable' : 'Couldn’t load People'}
      description={unavailable ? 'People isn’t available for this account yet. Your photos are unchanged.' : 'Check your connection and try again.'}
      action={<Button type="button" onClick={onRetry}><RefreshCw aria-hidden="true" />Try again</Button>} />
  )
}

function DisabledContent({ data, busy, statusValue }: { data: PeopleCollections; busy: boolean; statusValue: Status }) {
  const { status, allowed } = data
  const needsIndex = !statusValue.indexing
  return (
    <>
      <PeopleStatusBanners state={status} allowed={allowed} busy={busy} />
      <EmptyState illustration={needsIndex ? 'indexing' : 'people'}
        title={statusValue.enabled ? 'Face indexing is off' : 'People grouping is off'}
        description={needsIndex
          ? 'To group photos by person, first allow biometric face indexing under Similarity indexing. Your photos are unchanged.'
          : 'Turn on People grouping in Settings to resume organizing your photos. Turning grouping off keeps your saved albums and corrections.'}
        action={<a className={buttonVariants()} href="/settings#processing-index"><Settings aria-hidden="true" />Open Settings</a>} />
    </>
  )
}

function UnavailableBody({ data, busy }: { data: PeopleCollections; busy: boolean }) {
  const { status } = data
  const statusValue = status.status
  if (status.unavailable || (status.error && statusValue === null)) {
    return <UnavailableError unavailable={status.unavailable} onRetry={status.retry} />
  }
  if (statusValue === null) return null
  return <DisabledContent data={data} busy={busy} statusValue={statusValue} />
}

export function PeopleUnavailableScreen({ data, busy }: { data: PeopleCollections; busy: boolean }) {
  const { status } = data
  if (status.status === null && !status.unavailable && !status.error) return <PeopleLoading />
  return (
    <div className="people-page">
      <PageHeader title="People" />
      <div><UnavailableBody data={data} busy={busy} /></div>
    </div>
  )
}
