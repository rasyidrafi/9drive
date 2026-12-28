import { useCallback, useId, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Bone, LoadingRegion } from '@/components/ui/skeleton'
import type { AiProfile, ProfileDiagnostics } from './machine-learning-workers'
import { api } from './settings-ml-api'
import { useSnapshot } from './settings-ml-snapshot'

const countGrid = 'grid grid-cols-2 gap-x-3 gap-y-1 text-xs sm:grid-cols-3'

function DiagnosticCounts({ title, counts }: { title: string; counts: [string, number][] }) {
  return <div>
    <h6 className="text-xs font-semibold">{title}</h6>
    <dl className={countGrid}>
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

const diagnosticSlots = { workers: 3, jobs: 5, indexing: 3, people: 2 }

function DiagnosticsLoading() {
  return <LoadingRegion label="Checking profile diagnostics…" className="storage-stack">
    {Object.entries(diagnosticSlots).map(([group, count]) => <div key={group}>
      <Bone w={96} h={14} />
      <div className={countGrid}>
        {Array.from({ length: count }, (_value, slot) => <div key={slot} className="grid gap-1 py-0.5">
          <Bone w={64} h={12} /><Bone w={22} h={12} />
        </div>)}
      </div>
    </div>)}
  </LoadingRegion>
}

function ProfileDiagnosticsPanel({ profileId }: { profileId: string }) {
  const read = useCallback(async (signal: AbortSignal) => {
    const status = await api.profileStatus(profileId, signal)
    if (status.id !== profileId) throw new Error('Unconfirmed profile diagnostics')
    return status.diagnostics
  }, [profileId])
  const { loading, failed, data, reload } = useSnapshot(read)
  return <div className="storage-stack rounded-lg bg-inset p-2" aria-busy={loading && data !== null}>
    {loading && data === null && <DiagnosticsLoading />}
    {failed ? <p className="storage-meta" role="alert">Could not load current diagnostics.</p> : data && <DiagnosticDetails diagnostics={data} />}
    <Button type="button" size="sm" variant="outline" loading={loading} onClick={reload}>Refresh diagnostics</Button>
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
