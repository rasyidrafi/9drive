import { useCallback, useId, useState } from 'react'
import { Button } from '@/components/ui/button'
import type { AiProfile, ProfileDiagnostics } from './machine-learning-workers'
import { api } from './settings-ml-api'
import { useSnapshot } from './settings-ml-snapshot'

function DiagnosticCounts({ title, counts }: { title: string; counts: [string, number][] }) {
  return <div>
    <h6 className="text-xs font-semibold">{title}</h6>
    <dl className="grid grid-cols-2 gap-x-3 gap-y-1 text-xs sm:grid-cols-3">
      {counts.map(([label, count]) => <div key={label}>
        <dt className="text-dim">{label}</dt><dd className="tabular-nums">{count.toLocaleString()}</dd>
      </div>)}
    </dl>
  </div>
}

const blockedReasons = new Map([
  ['profile_erasing', 'Results are being erased.'], ['profile_archived', 'This profile is archived.'],
  ['profile_retired', 'This profile is no longer approved for new work.'],
  ['no_registered_worker', 'No worker is registered for this profile.'],
  ['no_available_worker', 'No matching worker is currently available.'],
  ['routing_blocked', 'Current routing rules do not allow an available matching worker.'],
])

function BlockedReason({ reason }: { reason: string | null }) {
  if (reason === null) return null
  return <p className="storage-meta">Blocked: {blockedReasons.get(reason) ?? 'This profile is unavailable for new jobs.'}</p>
}

function DiagnosticDetails({ diagnostics }: { diagnostics: ProfileDiagnostics }) {
  return <>
    <BlockedReason reason={diagnostics.blockedReason} />
    <DiagnosticCounts title="Workers" counts={[
      ['Registered', diagnostics.registered], ['Online', diagnostics.online], ['Routable', diagnostics.routable],
    ]} />
    <DiagnosticCounts title="Jobs and results" counts={[
      ['Queued', diagnostics.queued], ['Running', diagnostics.leased], ['Failed', diagnostics.failed],
      ['Active files', diagnostics.activeFiles], ['Published results', diagnostics.activeResults],
    ]} />
    <DiagnosticCounts title="Indexing" counts={[
      ['Pending', diagnostics.pendingIndex], ['Failed', diagnostics.failedIndex], ['Awaiting cleanup', diagnostics.cleanup],
    ]} />
    <DiagnosticCounts title={diagnostics.peopleEnabled ? 'People grouping enabled' : 'People grouping not enabled'} counts={[
      ['Faces', diagnostics.faces], ['Identities', diagnostics.identities],
    ]} />
  </>
}

function ProfileDiagnosticsPanel({ profileId }: { profileId: string }) {
  const read = useCallback(async (signal: AbortSignal) => {
    const status = await api.profileStatus(profileId, signal)
    if (status.id !== profileId) throw new Error('Unconfirmed profile diagnostics')
    return status.diagnostics
  }, [profileId])
  const { loading, failed, data, reload } = useSnapshot(read)
  return <div className="storage-stack rounded-lg bg-inset p-2">
    {loading && <p className="storage-meta" role="status">Checking profile diagnostics…</p>}
    {failed ? <p className="storage-meta" role="alert">Could not load current diagnostics.</p> : data && <DiagnosticDetails diagnostics={data} />}
    <Button type="button" size="sm" variant="outline" disabled={loading} onClick={reload}>{failed ? 'Retry diagnostics' : 'Refresh diagnostics'}</Button>
  </div>
}

export function ProfileDiagnosticsDisclosure({ profile }: { profile: AiProfile }) {
  const id = useId()
  const [open, setOpen] = useState(false)
  return <div className="storage-stack">
    <Button type="button" size="sm" variant="outline" aria-expanded={open} aria-controls={id}
      aria-label={`${open ? 'Hide' : 'Show'} diagnostics for ${profile.label} · ${profile.modelRevision}`} onClick={() => setOpen(value => !value)}>
      {open ? 'Hide diagnostics' : 'Show diagnostics'}
    </Button>
    <div id={id} hidden={!open}>{open && <ProfileDiagnosticsPanel key={profile.scopeEpoch} profileId={profile.id} />}</div>
  </div>
}
