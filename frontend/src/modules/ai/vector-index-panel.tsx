import { SettingsToggleRow, SettingsToggleRowSkeleton } from '@/modules/settings/settings-toggle-row'
import { SettingsSectionHeader } from '@/components/ui/settings-section-header'
import { ChevronDown, Images, ScanFace } from 'lucide-react'
import { useEffect, useSyncExternalStore } from 'react'
import { Button } from '@/components/ui/button'
import { Bone, LoadingRegion } from '@/components/ui/skeleton'
import { formatDate } from '@/lib/api'
import { StorageNotice } from '@/modules/storage/storage-ui'
import type { AiProfile } from './machine-learning'
import {
  type createVectorIndexSettings,
  type VectorPolicy,
  type VectorProfileStatus,
  vectorPolicyChanged,
} from './vector-index-settings'

type Settings = ReturnType<typeof createVectorIndexSettings>
type Snapshot = ReturnType<Settings['getSnapshot']>
type Phase = Snapshot['phase']

export function useVectorIndexPanel(settings: Settings) {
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

export function VectorIndexPanel({ settings, profiles, snapshot, disabled }: { settings: Settings; profiles: readonly AiProfile[]; snapshot: Snapshot; disabled: boolean }) {
  const { phase, status, draft } = snapshot
  const policy = draft ?? status?.policy
  if (phase === 'disabled') return null

  return (
    <section aria-labelledby="ml-vector-title">
      <SettingsSectionHeader id="ml-vector-title" tabIndex={-1} title="Similarity indexing" />
      {phase === 'loading' && !status && <VectorIndexLoading />}
      <VectorIndexConsent settings={settings} snapshot={snapshot} policy={policy} profiles={profiles} disabled={disabled} />
      <VectorIndexFeedback snapshot={snapshot} />
    </section>
  )
}

const indexChoices = [
  { kind: 'image', task: 'image.embedding', Icon: Images, title: 'Similar photos', purpose: 'Find photos that look alike.', consent: 'I allow indexing of image embeddings from existing and future results.' },
  { kind: 'face', task: 'face.analysis', Icon: ScanFace, title: 'Face matching', purpose: 'Uses biometric face data to group faces in People.', consent: 'I consent to indexing biometric face vectors from existing and future results.' },
] as const

const disclosureClass = 'flex w-fit cursor-pointer list-none items-center gap-1.5 py-1 hover:text-ink'

function DisclosureChevron() {
  return <ChevronDown size={14} aria-hidden="true" className="shrink-0 -rotate-90 group-open:rotate-0" />
}

function VectorIndexLoading() {
  return <LoadingRegion label="Checking index…" className="storage-stack">
    <div>
      {indexChoices.map(({ kind }) => <SettingsToggleRowSkeleton key={kind} />)}
      <div className="settings-policy-note"><Bone w={148} h={18} /></div>
    </div>
  </LoadingRegion>
}

const profileStates = new Map([
  ['not_configured', 'Not configured'], ['unknown_config', 'Configuration unknown'], ['retained', 'Historical index retained'],
  ['ready', 'Ready'], ['pending', 'Indexing pending'], ['failed', 'Indexing failed'], ['cleanup_pending', 'Cleanup pending'],
  ['offline', 'Index offline'], ['released', 'Index released'], ['recovering', 'Coverage incomplete'],
  ['missing', 'Collection missing'],
])

function isEmptyMissingIndex(scope: VectorProfileStatus) {
  return scope.state === 'missing' && scope.indexed === 0 && scope.pending === 0 && scope.failed === 0 && scope.cleanupPending === 0
}

function canRetryIndex(scope: VectorProfileStatus) {
  return !isEmptyMissingIndex(scope) && scope.retainIndex && (scope.state === 'failed' || scope.state === 'recovering' || scope.state === 'missing')
}

type ProfileEntry = { scope: VectorProfileStatus; profile: AiProfile | undefined }

function needsIndexAttention(entries: ProfileEntry[]) {
  return entries.some(({ scope }) => canRetryIndex(scope) || scope.failed > 0 || scope.state === 'offline')
}

function ProfileIndexList({ entries, disabled, retry }: {
  entries: ProfileEntry[]; disabled: boolean; retry: (id: string) => void
}) {
  return <ul className="divide-y divide-line rounded-lg bg-inset text-xs text-dim">
      {entries.map(({ scope, profile }) => <li key={scope.profileId} className="grid gap-2 p-3">
        <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1">
          <p className="min-w-0 font-medium text-ink [overflow-wrap:anywhere]">{profile ? `${profile.label} · ${profile.modelRevision}` : 'Unlisted profile'}</p>
          <p>{isEmptyMissingIndex(scope) ? 'Nothing to index yet' : (profileStates.get(scope.state) ?? 'Index status unknown')}</p>
        </div>
        <dl className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          {([['Indexed', scope.indexed], ['Pending', scope.pending], ['Failed', scope.failed], ['Awaiting cleanup', scope.cleanupPending]] as const).map(([label, count]) =>
            <div key={label}><dt>{label}</dt><dd className="font-medium tabular-nums text-ink">{count.toLocaleString()}</dd></div>)}
        </dl>
        {canRetryIndex(scope) && <div><Button type="button" size="sm" variant="outline" disabled={disabled} onClick={() => retry(scope.profileId)}>Retry index</Button></div>}
      </li>)}
  </ul>
}

function IndexChoiceRow({ choice, checked, onChange, entries, disabled, retry }: {
  choice: (typeof indexChoices)[number]; checked: boolean; onChange: (checked: boolean) => void
  entries: ProfileEntry[]; disabled: boolean; retry: (id: string) => void
}) {
  const { Icon, title, purpose, consent } = choice
  return <SettingsToggleRow icon={<Icon size={18} />} title={title} description={purpose} switchDescription={consent}
    checked={checked} onChange={onChange} warning={needsIndexAttention(entries) ? 'Index needs attention' : undefined}>
    {entries.length > 0 ? <ProfileIndexList entries={entries} disabled={disabled} retry={retry} />
      : <p className="text-xs text-dim">No profile index details available.</p>}
  </SettingsToggleRow>
}

function indexEntries(profiles: readonly AiProfile[], status: Snapshot['status']) {
  const byId = new Map(profiles.map(profile => [profile.id, profile]))
  return (status?.profiles ?? []).map(scope => ({ scope, profile: byId.get(scope.profileId) }))
}

function VectorIndexConsent({ settings, snapshot, policy, profiles, disabled }: {
  settings: Settings; snapshot: Snapshot; policy: VectorPolicy | undefined; profiles: readonly AiProfile[]; disabled: boolean
}) {
  const { phase, status } = snapshot
  const blocked = disabled || phase !== 'ready'
  const dirty = vectorPolicyChanged(snapshot)
  const entries = indexEntries(profiles, status)
  const retry = (id: string) => void settings.retryProfile(id)
  const otherEntries = entries.filter(({ profile }) => !indexChoices.some(({ task }) => profile?.task === task))
  return <>
    {policy && <div>
      <fieldset disabled={blocked}>
        <legend className="sr-only">Indexing consent</legend>
        {indexChoices.map(choice => <IndexChoiceRow key={choice.kind} choice={choice} checked={policy[choice.kind]}
          onChange={checked => settings.setConsent(choice.kind, checked)} entries={entries.filter(({ profile }) => profile?.task === choice.task)}
          disabled={blocked || dirty} retry={retry} />)}
      </fieldset>
      {otherEntries.length > 0 && <details className="group text-xs text-dim">
        <summary className={disclosureClass}><DisclosureChevron />Other profile details{needsIndexAttention(otherEntries) && <span className="text-danger">· Needs attention</span>}</summary>
        <ProfileIndexList entries={otherEntries} disabled={blocked || dirty} retry={retry} />
      </details>}
      {status && <VectorIndexStatus status={status} phase={phase} />}
    </div>}

    {phase === 'failed' && <div className="storage-actions storage-actions--end">
      <Button size="sm" type="button" variant="outline" disabled={disabled} onClick={() => void settings.withdrawBoth()}>Turn off both kinds of indexing</Button>
    </div>}
    {phase === 'saving' && !policy && <p role="status" className="storage-meta">Saving withdrawal…</p>}
  </>
}

function VectorIndexStatus({ status, phase }: { status: NonNullable<Snapshot['status']>; phase: Phase }) {
  return <details className="group storage-meta settings-policy-note">
    <summary className="flex w-fit cursor-pointer list-none items-center gap-1.5 hover:text-ink">
      <span>{phase !== 'ready' && 'Last known: '}<span className={status.healthy ? 'font-medium text-accent' : 'font-medium text-danger'}>{status.healthy ? 'Index online' : 'Index unavailable'}</span> · {status.indexed.toLocaleString()} indexed{status.failed > 0 && ` · ${status.failed.toLocaleString()} failed`}</span>
      <DisclosureChevron />
    </summary>
    <div className="grid gap-1 pt-1">
      <p>Qdrant · {status.pending.toLocaleString()} pending · {status.points.toLocaleString()} vectors</p>
      {status.lastSyncAt !== null && <p>Last sync: <time dateTime={status.lastSyncAt}>{formatDate(status.lastSyncAt)}</time></p>}
      <p>The index uses private copies of results.</p>
    </div>
  </details>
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
      {notice === 'retry-queued' && <StorageNotice feedback={{ text: 'Index rebuild queued for this profile. No new analysis will run.' }} />}
      {notice === 'retry-unconfirmed' && <StorageNotice feedback={{ text: 'Could not confirm the rebuild. Refresh index status before retrying.', error: true }} />}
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
