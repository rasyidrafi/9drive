import { Archive, ArchiveRestore, ChevronDown, Database, Layers, ScanFace, Trash2 } from 'lucide-react'
import { useCallback, useId, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { SettingsSectionHeader } from '@/components/ui/settings-section-header'
import { Bone, LoadingRegion, Skeleton } from '@/components/ui/skeleton'
import { StorageNotice } from '@/modules/storage/storage-ui'
import type { AiPolicy, AiProfile, Profiles } from './machine-learning'
import type { ErasePreview, ProfileUpdate } from './machine-learning-workers'
import { api } from './settings-ml-api'
import { ProfileDiagnosticsDisclosure } from './settings-ml-profile-diagnostics'
import { useSnapshot, type Snapshot } from './settings-ml-snapshot'
import { taskName, type Task } from './task-names'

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
  const [dispositionAction, ArchiveIcon] = profile.disposition === 'archived'
    ? ['restore', ArchiveRestore] as const : ['archive', Archive] as const
  const indexAction = profile.retainIndex ? 'release-index' : 'retain-index'
  return <>
    {current && <p>Switch or turn off this upload default before archiving or erasing the profile.</p>}
    {profile.queued > 0 && <p>Finish or cancel queued work in AI jobs before archiving.</p>}
    <div className="flex flex-wrap items-center gap-x-1 border-t border-line pt-2">
      <Button type="button" size="sm" variant="ghost" disabled={blocked || (dispositionAction === 'archive' && (current || profile.queued > 0))} onClick={() => onAction(dispositionAction)}><ArchiveIcon size={16} aria-hidden="true" />{actionDescription(dispositionAction)[0]}</Button>
      <Button type="button" size="sm" variant="ghost" disabled={blocked} onClick={() => onAction(indexAction)}><Database size={16} aria-hidden="true" />{actionDescription(indexAction)[0]}</Button>
      <Button type="button" size="sm" variant="danger" className="ai-profile-erase" disabled={blocked || current} onClick={() => onAction('erase')}><Trash2 size={16} aria-hidden="true" />{actionDescription('erase')[0]}</Button>
    </div>
  </>
}

function profileUpdate({ profile, action }: Pending): ProfileUpdate {
  const disposition = action === 'archive' || (action !== 'restore' && profile.disposition === 'archived') ? 'archived' : 'available'
  const retainIndex = action === 'retain-index' || (action !== 'release-index' && profile.retainIndex)
  return { scopeEpoch: profile.scopeEpoch, disposition, retainIndex }
}

function ErasureImpact({ snapshot }: { snapshot: Snapshot<ErasePreview | null> }) {
  if (snapshot.loading) return <Skeleton variant="inline" label="Checking erasure impact…" />
  if (snapshot.failed) return <StorageNotice feedback={{ text: 'Could not check erasure impact. Close and try again.', error: true }} />
  const impact = snapshot.data
  return impact ? <p>Impact: {impact.results} results, {impact.clusters} clusters, {impact.queued} queued jobs and {impact.leased} running jobs.</p> : null
}

function ProfileDetails({ profile, current, blocked, onAction }: {
  profile: AiProfile; current: boolean; blocked: boolean; onAction: (action: ProfileAction) => void
}) {
  return <div className="grid gap-3 border-t border-line bg-inset px-3 py-3 text-xs">
    <div className="grid gap-1 text-dim">
      {profile.task === 'face.analysis' && <p>{profile.video ? 'Photos and videos' : 'Photos only'} · {profile.peoplePolicy === null ? 'Analysis only · does not support People' : 'Supports People'}</p>}
      <p>{profile.modelId} · {profile.modelRevision}</p>
    </div>
    <dl className="grid grid-cols-3 gap-2 rounded-lg bg-surface p-2.5 tabular-nums">
      <div><dt className="text-dim">Queued or running</dt><dd>{profile.queued.toLocaleString()}</dd></div>
      <div><dt className="text-dim">Indexed</dt><dd>{profile.indexed.toLocaleString()}</dd></div>
      <div><dt className="text-dim">Index</dt><dd>{profile.retainIndex ? 'Retained' : 'Released'}</dd></div>
    </dl>
    <ProfileDiagnosticsDisclosure profile={profile} />
    <ProfileActions profile={profile} blocked={blocked} current={current} onAction={onAction} />
  </div>
}

const profileRowLayout = 'flex w-full items-center gap-2 rounded-lg px-3 py-2.5'
const profileListLayout = 'divide-y divide-line rounded-xl border border-line'

function ProfilesLoading() {
  return <LoadingRegion label="Loading profiles…" className="storage-stack">
    {['face', 'embedding'].map(group => <div key={group} className="grid gap-2">
      <div className="flex h-5 items-center gap-2"><Bone w={16} h={16} /><Bone w={110} h={14} /></div>
      <ul className={profileListLayout}>
        {['first', 'second'].map(row => <li key={row} className={profileRowLayout}>
          <div className="flex min-w-0 flex-1 flex-col justify-center min-h-9 gap-1.5">
            <Bone w="min(80%, 10rem)" h={14} /><Bone w="min(85%, 12rem)" h={12} />
          </div>
          <Bone w={70} h={18} className="shrink-0" /><Bone w={16} h={12} className="shrink-0" />
        </li>)}
      </ul>
    </div>)}
  </LoadingRegion>
}

function ProfileRow({ profile, current, blocked, open, onToggle, onAction }: {
  profile: AiProfile; current: boolean; blocked: boolean; open: boolean; onToggle: () => void; onAction: (action: ProfileAction) => void
}) {
  const id = useId()
  const suffix = ` · ${profile.dimension} dimensions`
  const name = profile.label.endsWith(suffix) ? profile.label.slice(0, -suffix.length) : profile.label
  return <li className="min-w-0 [overflow-wrap:anywhere]">
    <h5>
      <button type="button" className={`${profileRowLayout} cursor-pointer text-left font-normal hover:bg-inset focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent`}
        aria-expanded={open} aria-controls={id} aria-describedby={`${id}-meta ${id}-status`}
        aria-label={`${name} · ${profile.modelRevision}`} onClick={onToggle}>
        <span className="min-w-0 flex-1">
          <span className="block text-sm font-medium">{name}</span>
          <span id={`${id}-meta`} className="block text-xs text-dim">
            {profile.dimension} dimensions · {profile.results.toLocaleString()} results
            {!profile.approved && ' · Not approved for new work'}
          </span>
        </span>
        <span id={`${id}-status`} className={`shrink-0 rounded-md px-1.5 py-0.5 text-xs ${current ? 'bg-selected text-accent' : 'capitalize text-dim'}`}>
          {current && profile.disposition === 'available' ? 'Upload default' : profile.disposition}
        </span>
        <ChevronDown size={16} aria-hidden="true" className={`shrink-0 ${open ? 'rotate-180 text-accent' : 'text-dim'}`} />
      </button>
    </h5>
    <div id={id} hidden={!open}>
      {open && <ProfileDetails profile={profile} current={current} blocked={blocked} onAction={onAction} />}
    </div>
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
  if (snapshot.loading && !snapshot.data) return <ProfilesLoading />
  if (snapshot.data?.profiles.length === 0) return <p className="storage-meta">No model profiles are registered.</p>
  return null
}

export function ProfilesPanel({ snapshot, policy, onSaved }: { snapshot: Snapshot<Profiles>; policy: Snapshot<AiPolicy>; onSaved: () => void }) {
  const [pending, setPending] = useState<Pending | null>(null)
  const [expanded, setExpanded] = useState<string | null>(null)
  const defaults = currentDefaults(policy.data)
  const profiles = snapshot.data?.profiles ?? []
  const groups = new Map<Task, AiProfile[]>()
  for (const profile of profiles) {
    const group = groups.get(profile.task)
    if (group) group.push(profile)
    else groups.set(profile.task, [profile])
  }
  const blocked = snapshot.loading || snapshot.failed || policy.loading || policy.failed
  return <section className="storage-stack" aria-labelledby="ml-profiles-title">
    <header>
      <SettingsSectionHeader id="ml-profiles-title" title={snapshot.data ? `Historical profiles (${profiles.length})` : 'Historical profiles'} />
      <p className="storage-meta">View saved results and manage each profile’s index. Saved results stay readable even when no worker is connected.</p>
    </header>
    <ProfileNotices snapshot={snapshot} />
    {[...groups].map(([task, rows]) => {
      const Icon = task === 'face.analysis' ? ScanFace : Layers
      return <div key={task} className="grid gap-2">
        <h4 className="flex items-center gap-2 text-sm font-semibold"><Icon size={16} aria-hidden="true" className="text-accent" />{taskName(task)}</h4>
        <ul className={profileListLayout}>
          {rows.map(profile => <ProfileRow key={profile.id} profile={profile} blocked={blocked} current={defaults.has(profile.id)}
            open={expanded === profile.id} onToggle={() => setExpanded(value => value === profile.id ? null : profile.id)}
            onAction={action => setPending({ profile, action })} />)}
        </ul>
      </div>
    })}
    {pending && <ProfileDialog pending={pending} onClose={() => setPending(null)} onSaved={onSaved} />}
  </section>
}
