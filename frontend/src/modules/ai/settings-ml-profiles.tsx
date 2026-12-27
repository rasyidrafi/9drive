import { useCallback, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { SettingsSectionHeader } from '@/components/ui/settings-section-header'
import { StorageNotice } from '@/modules/storage/storage-ui'
import { taskNames, type AiPolicy, type AiProfile, type Profiles } from './machine-learning'
import type { ErasePreview, ProfileUpdate } from './machine-learning-workers'
import { api } from './settings-ml-api'
import { ProfileDiagnosticsDisclosure } from './settings-ml-profile-diagnostics'
import { useSnapshot, type Snapshot } from './settings-ml-snapshot'

type ProfileAction = 'archive' | 'restore' | 'release-index' | 'retain-index' | 'erase'
type Pending = { profile: AiProfile; action: ProfileAction }
function actionDescription(action: ProfileAction): [string, string] {
  switch (action) {
    case 'archive': return ['Archive profile', 'Stops new work and automatic grouping. Earlier uploads that have not been queued are discarded from this profile’s automatic backlog, even if you restore it later. Existing results and manual People decisions stay.']
    case 'restore': return ['Make available', 'Allows this profile to be selected again. This does not change your upload default or queue work.']
    case 'release-index': return ['Release index', 'Removes this profile’s derived index. Search and automatic grouping for this profile will be unavailable; saved results and decisions stay.']
    case 'retain-index': return ['Retain index', 'Allows the index to be rebuilt from saved results where indexing is enabled and permitted. This does not run inference again.']
    case 'erase': return ['Erase results', 'Cancels remaining jobs and permanently removes this profile’s results, derived index data, and affected People decisions. Your files are not deleted.']
  }
}

function ProfileActions({ profile, blocked, current, onAction }: {
  profile: AiProfile; blocked: boolean; current: boolean; onAction: (action: ProfileAction) => void
}) {
  if (profile.disposition === 'erasing') return <p role="status">Erasure in progress. Refresh to check cleanup.</p>
  const dispositionAction = profile.disposition === 'archived' ? 'restore' : 'archive'
  const indexAction = profile.retainIndex ? 'release-index' : 'retain-index'
  return <>
    {current && <p>Switch or turn off this upload default before archiving or erasing the profile.</p>}
    {profile.queued > 0 && <p>Finish or cancel queued work in AI jobs before archiving.</p>}
    <div className="storage-actions">
      <Button type="button" size="sm" variant="outline" disabled={blocked || (dispositionAction === 'archive' && (current || profile.queued > 0))} onClick={() => onAction(dispositionAction)}>{actionDescription(dispositionAction)[0]}</Button>
      <Button type="button" size="sm" variant="outline" disabled={blocked} onClick={() => onAction(indexAction)}>{actionDescription(indexAction)[0]}</Button>
      <Button type="button" size="sm" variant="outline" disabled={blocked || current} onClick={() => onAction('erase')}>{actionDescription('erase')[0]}</Button>
    </div>
  </>
}

function profileUpdate({ profile, action }: Pending): ProfileUpdate {
  const disposition = action === 'archive' || (action !== 'restore' && profile.disposition === 'archived') ? 'archived' : 'available'
  const retainIndex = action === 'retain-index' || (action !== 'release-index' && profile.retainIndex)
  return { scopeEpoch: profile.scopeEpoch, disposition, retainIndex }
}

function ErasureImpact({ snapshot }: { snapshot: Snapshot<ErasePreview | null> }) {
  if (snapshot.loading) return <p role="status">Checking erasure impact…</p>
  if (snapshot.failed) return <StorageNotice feedback={{ text: 'Could not check erasure impact. Close and try again.', error: true }} />
  const impact = snapshot.data
  return impact ? <p>Impact: {impact.results} results, {impact.clusters} clusters, {impact.queued} queued jobs and {impact.leased} running jobs.</p> : null
}

function ProfileStatus({ profile, current, blocked, onAction }: {
  profile: AiProfile; current: boolean; blocked: boolean; onAction: (action: ProfileAction) => void
}) {
  return <li className="storage-stack rounded-lg border border-line p-3 [overflow-wrap:anywhere]">
    <div>
      <h5 className="font-semibold">{profile.label}</h5>
      <p className="storage-meta">{taskNames[profile.task]} · {profile.modelId} · {profile.modelRevision} · {profile.dimension} dimensions</p>
      <p className="storage-meta">{current ? 'Upload default · ' : ''}{profile.disposition}{profile.approved ? '' : ' · not approved for new work'} · {profile.retainIndex ? 'Index retained' : 'Index released'}</p>
      <p className="storage-meta">{profile.results} results · {profile.queued} queued or running · {profile.indexed} indexed · {profile.clusters} clusters</p>
      {profile.task === 'face.analysis' && <p className="storage-meta">{profile.peoplePolicy === null ? 'Analysis only · does not support People' : 'Supports People'} · {profile.video ? 'Photos and videos' : 'Photos only'}</p>}
    </div>
    <ProfileDiagnosticsDisclosure profile={profile} />
    <ProfileActions profile={profile} blocked={blocked} current={current} onAction={onAction} />
  </li>
}

function ProfileDialog({ pending, onClose, onSaved }: { pending: Pending; onClose: () => void; onSaved: () => void }) {
  const { profile, action } = pending
  const [saving, setSaving] = useState(false)
  const [failed, setFailed] = useState(false)
  const erase = action === 'erase'
  const preview = useSnapshot(useCallback(signal => erase ? api.previewProfileErase(profile.id, signal) : Promise.resolve(null), [erase, profile.id]))
  const [title, description] = actionDescription(action)
  const blocked = failed || (erase && (preview.loading || preview.failed || preview.data === null))

  async function confirm() {
    if (saving || blocked) return
    setSaving(true)
    try {
      if (erase && preview.data) await api.eraseProfile(profile.id, preview.data.token)
      else await api.updateProfile(profile.id, profileUpdate(pending))
      onSaved()
      onClose()
    } catch {
      setFailed(true)
      onSaved()
    } finally {
      setSaving(false)
    }
  }

  return <Dialog open title={`${title}?`} description={description} onClose={onClose} busy={saving} className="storage-dialog">
    <div className="storage-stack">
      <p className="storage-inset">{profile.label} · {profile.modelRevision}</p>
      {erase && <ErasureImpact snapshot={preview} />}
      {failed && <StorageNotice feedback={{ text: 'Could not confirm the change. Close and check the refreshed profile before trying again.', error: true }} />}
      <div className="storage-actions storage-actions--end">
        <Button type="button" variant="outline" disabled={saving} onClick={onClose}>Cancel</Button>
        <Button type="button" variant={erase ? 'danger' : 'default'} loading={saving} disabled={blocked} onClick={() => void confirm()}>{title}</Button>
      </div>
    </div>
  </Dialog>
}

function currentDefaults(policy: AiPolicy | null) {
  if (!policy?.consent) return new Set<string | null>()
  return new Set(policy.tasks.flatMap(row => row.enabled && 'profileId' in row ? [row.profileId] : []))
}

function ProfileNotices({ snapshot }: { snapshot: Snapshot<Profiles> }) {
  if (snapshot.failed) return <StorageNotice feedback={{ text: 'Could not load current profiles. Refresh before making changes.', error: true }} />
  if (snapshot.loading && !snapshot.data) return <p role="status">Loading profiles…</p>
  if (snapshot.data?.profiles.length === 0) return <p className="storage-meta">No model profiles are registered.</p>
  return null
}

export function ProfilesPanel({ snapshot, policy, onSaved }: { snapshot: Snapshot<Profiles>; policy: Snapshot<AiPolicy>; onSaved: () => void }) {
  const [pending, setPending] = useState<Pending | null>(null)
  const defaults = currentDefaults(policy.data)
  const profiles = snapshot.data?.profiles ?? []
  const blocked = snapshot.loading || snapshot.failed || policy.loading || policy.failed
  return <section className="storage-stack" aria-labelledby="ml-profiles-title">
    <SettingsSectionHeader id="ml-profiles-title" title="Model profiles" />
    <p className="storage-meta">Historical profiles remain readable without a worker. Archiving, releasing the index, and erasing results are separate actions.</p>
    <ProfileNotices snapshot={snapshot} />
    <ul className="grid gap-2 sm:grid-cols-2">
      {profiles.map(profile => <ProfileStatus key={profile.id} profile={profile} blocked={blocked} current={defaults.has(profile.id)} onAction={action => setPending({ profile, action })} />)}
    </ul>
    {pending && <ProfileDialog pending={pending} onClose={() => setPending(null)} onSaved={onSaved} />}
  </section>
}
