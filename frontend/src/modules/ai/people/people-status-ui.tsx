import { LoaderCircle, RefreshCw, Settings, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { buttonVariants } from '@/components/ui/button-variants'
import { EmptyState } from '@/components/ui/empty-state'
import { PageHeader } from '@/components/drive/PageHeader'
import { cn } from '@/lib/utils'
import type { Status } from './api'
import { PeopleLoading } from './loading'
import type { PeopleCollections, PeopleStatusState } from './people-collections'
import { plural } from './people-format'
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

function CalibrationBanner({ status }: { status: Status | null }) {
  if (status === null || !status.enabled || !status.indexing || status.calibrated) return null
  return (
    <p role="status" className="mb-5 rounded-xl border border-line bg-surface px-4 py-3 text-sm">
      Some models lack calibration. Their faces can be organized manually under Unassigned.
    </p>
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

function PendingBanner({ status, allowed }: { status: Status | null; allowed: boolean }) {
  if (!allowed || status === null || status.pending <= 0) return null
  const lastSyncAt = status.lastSyncAt
  return (
    <p role="status" className="mb-5 rounded-xl border border-line bg-surface px-4 py-3 text-sm">
      Grouping faces… {plural(status.pending, 'face')} pending{lastSyncAt !== null ? <> · Last sync <time dateTime={lastSyncAt}>{new Date(lastSyncAt).toLocaleString()}</time></> : ''}.
    </p>
  )
}

export function PeopleStatusBanners({ state, allowed, busy }: { state: PeopleStatusState; allowed: boolean; busy: boolean }) {
  return (
    <>
      <StatusErrorBanner state={state} busy={busy} onRetry={state.retry} />
      <CalibrationBanner status={state.status} />
      <UnhealthyBanner status={state.status} allowed={allowed} />
      <PendingBanner status={state.status} allowed={allowed} />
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
          : 'Turn on People grouping in Settings to organize your photos by person. Your originals stay unchanged.'}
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
