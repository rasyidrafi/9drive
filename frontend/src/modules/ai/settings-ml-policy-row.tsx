import type { ReactNode } from 'react'
import { ChevronDown, Image as ImageIcon, Layers, Scan, ScanFace, ScanText, Server, Tags } from 'lucide-react'
import {
  faceDisclosure, grantsMatch, isModelAgnosticTask, profileCanRun, registeredForTask, taskNames,
  type AiPolicy, type AiPolicyTask, type AiProfile, type Builtins, type ImageWorker,
} from './machine-learning'
import { groupFeatureWorkers } from './settings-ml-feature-model-groups'
import { FeatureModelList, FeatureModelSummary } from './settings-ml-feature-model-workers'
import { BuiltinBadge, EmbeddingProfileSelect } from './settings-ml-embedding-profile-select'
import { videoNotice } from './settings-ml-notices'
import type { PolicyEditor } from './settings-ml-policy-state'
import './settings-ml-features.css'

const taskDetails = {
  'image.classification': [Tags, 'Label images by category'],
  'image.object_detection': [Scan, 'Locate objects in an image'],
  'image.ocr': [ScanText, 'Read text in images'],
  'image.caption': [ImageIcon, 'Write a short description'],
  'image.embedding': [Layers, 'Create vectors for similarity search'],
  'face.analysis': [ScanFace, 'Locate faces and create biometric vectors'],
} as const

type TaskProps = {
  editor: PolicyEditor
  row: AiPolicyTask
  draft: AiPolicy
  workers: ImageWorker[] | null
  builtins: Builtins | null
  profiles: readonly AiProfile[]
}

type RowProps = TaskProps & { expanded: boolean; onToggle: () => void }

type SwitchProps = Pick<TaskProps, 'editor' | 'row' | 'draft'>

function TaskSwitch({ editor, row, draft }: SwitchProps) {
  return <input type="checkbox" role="switch" className="policy-switch" aria-label={taskNames[row.task]} aria-checked={row.enabled} checked={row.enabled} disabled={!draft.consent} onChange={(event) => {
    editor.commands.setTaskEnabled(row.task, event.target.checked)
  }} />
}

function featureWorkers({ row, workers, builtins }: Pick<TaskProps, 'row' | 'workers' | 'builtins'>, profile?: AiProfile) {
  if (workers === null) return null
  const registered = registeredForTask(row.task, workers)
  const matching = profile ? registered.filter(worker => worker.grants.some(grant => grantsMatch(grant, profile))) : registered
  return matching.map(worker => {
    const local = builtins?.local.find(entry => entry.workerId === worker.id)
    const online = local ? local.enabled && local.online : worker.online
    const status = worker.status === 'paused' ? 'Paused' : online ? 'Online' : 'Offline'
    return { worker, status, builtin: Boolean(local) }
  })
}

type FeatureWorkers = ReturnType<typeof featureWorkers>

function Availability({ entries }: { entries: FeatureWorkers }) {
  if (!entries) return <span className="ai-feature-status">Unknown</span>
  const online = entries.filter(entry => entry.status === 'Online').length
  const offline = entries.filter(entry => entry.status === 'Offline').length
  let label = 'No workers'
  if (online > 0) label = `${online} online`
  else if (offline > 0) label = `${offline} offline`
  else if (entries.length > 0) label = `${entries.length} paused`
  return <span className="ai-feature-status" data-online={online > 0}>{label}</span>
}

function FeatureWorkersList({ entries, task }: { entries: FeatureWorkers; task: AiPolicyTask['task'] }) {
  if (!entries) return <p>Worker availability unknown.</p>
  if (!entries.length) return <p>Enable a built-in worker or register an external worker in Workers.</p>
  return <>
    {entries.length > 1 && <p>{entries.length} workers registered</p>}
    <ul className="grid gap-2">
      {entries.map(({ worker, status, builtin }) => <li key={worker.id}>
        <div className="flex flex-wrap items-center gap-2">
          <Server size={14} aria-hidden="true" className="text-accent" />
          <span className="font-medium text-ink">{worker.name}</span>
          {builtin && entries.length > 1 && <BuiltinBadge />}
          {entries.length === 1 && <span>· 1 worker registered</span>}
          <span className="ai-feature-status" data-online={status === 'Online'}>{status}</span>
        </div>
        {worker.grants.filter(grant => grant.task === task && grant.modelId !== '').map(grant => (
          <div key={`${grant.modelId}:${grant.modelRevision}`} className="mt-0.5">{grant.modelId} · {grant.modelRevision}</div>
        ))}
      </li>)}
    </ul>
  </>
}

type DisclosureProps = SwitchProps & {
  expanded: boolean
  onToggle: () => void
  entries: FeatureWorkers
  configured?: boolean
  summary?: ReactNode
}

function FeatureHeader({ row, editor, draft, expanded, onToggle, entries, configured = true, summary }: DisclosureProps) {
  const [Icon, description] = taskDetails[row.task]
  return <div className="ai-feature-row">
    <button type="button" className="ai-feature-toggle" aria-expanded={expanded} aria-controls={`ml-workers-${row.task}`} onClick={onToggle}>
      <Icon size={17} aria-hidden="true" className={row.enabled ? 'text-accent' : 'text-dim'} />
      <span className="min-w-0">
        <span className="block font-medium">{taskNames[row.task]}</span>
        <span className="storage-meta mt-0.5 block">{description}</span>
      </span>
      {configured ? summary ?? <Availability entries={entries} /> : <span className="ai-feature-status">Not configured</span>}
      <ChevronDown size={15} aria-hidden="true" className={expanded ? 'text-accent' : '-rotate-90 text-dim'} />
    </button>
    <TaskSwitch editor={editor} row={row} draft={draft} />
  </div>
}

function FeatureRow(props: RowProps) {
  const { row, draft, builtins, expanded } = props
  const entries = featureWorkers(props)
  const models = entries !== null && isModelAgnosticTask(row.task) ? groupFeatureWorkers({ entries, builtins, task: row.task }) : null
  const summary = models && entries && <FeatureModelSummary entries={entries} modelCount={models.modelCount} />
  return <li className="min-w-0">
    <FeatureHeader {...props} entries={entries} summary={summary} />
    <div id={`ml-workers-${row.task}`} hidden={!expanded} className="ai-feature-details">
      {models && models.groups.length > 0
        ? <FeatureModelList groups={models.groups} label={taskNames[row.task]} />
        : <FeatureWorkersList entries={entries} task={row.task} />}
      {(!row.enabled || !draft.consent) && <p>Automatic processing is off for this feature.</p>}
    </div>
  </li>
}

function TaskConsents({ editor, row, draft, profile }: SwitchProps & { profile?: AiProfile }) {
  if (row.task !== 'face.analysis' || !draft.consent || !row.enabled) return null
  return <>
    <label className="storage-check">
      <input type="checkbox" checked={draft.faceConsent} onChange={(event) => editor.commands.setFaceConsent(event.target.checked)} />
      <span>I consent to automatic face analysis for new uploads. <span className="storage-meta block">{faceDisclosure}</span></span>
    </label>
    <VideoFaceConsent editor={editor} draft={draft} profile={profile} />
  </>
}

function VideoFaceConsent({ editor, draft, profile }: Pick<SwitchProps, 'editor' | 'draft'> & { profile?: AiProfile }) {
  const supportsVideo = profile?.video === true
  if (editor.data?.videoFaceEnabled !== true || (!supportsVideo && !draft.videoFaceConsent)) return null
  return <label className="storage-check">
    <input type="checkbox" disabled={!draft.faceConsent} checked={draft.videoFaceConsent} onChange={event => editor.commands.setVideoFaceConsent(event.target.checked)} />
    <span>I also allow face analysis on new video uploads. <span className="storage-meta block">{supportsVideo ? videoNotice : 'This profile only analyzes photos.'}</span></span>
  </label>
}

function ProfilePicker({ editor, row, draft, workers, builtins, profiles, profile, selectedId }: TaskProps & {
  profile: AiProfile | undefined; selectedId: string | null
}) {
  const available = profiles.filter(profileCanRun)
  const only = available.at(0)
  if (only === undefined) return <p>{selectedId !== null ? 'This default is blocked. No other profile is available.' : 'No approved profile is available.'}</p>
  if (showSingleProfile({ available, row, selectedId, only })) return <p>Profile: <strong>{only.label}</strong></p>
  if (row.task === 'image.embedding') return <EmbeddingProfileSelect
    options={available.map(entry => {
      const matches = featureWorkers({ row, workers, builtins }, entry)
      return { profile: entry, count: matches?.length ?? null, builtin: matches?.some(worker => worker.builtin) ?? false }
    })}
    selectedId={selectedId}
    blockedLabel={blockedProfileLabel({ selectedId, profile })}
    disabled={!draft.consent}
    onSelect={id => editor.commands.setProfile(row.task, id)}
  />
  return <label className="ai-model-picker">
    <span>Default profile</span>
    <select value={selectedId ?? ''} disabled={!draft.consent} onChange={event => editor.commands.setProfile(row.task, event.target.value === '' ? null : event.target.value)}>
      <option value="">Choose a profile…</option>
      <BlockedOption selectedId={selectedId} profile={profile} />
      {available.map(entry => <option key={entry.id} value={entry.id}>{entry.label} · {entry.modelRevision}</option>)}
    </select>
  </label>
}

function showSingleProfile({ available, row, selectedId, only }: {
  available: readonly AiProfile[]; row: AiPolicyTask; selectedId: string | null; only: AiProfile
}) {
  return available.length === 1 && (selectedId === only.id || (selectedId === null && !row.enabled))
}

type ProfileSelection = { selectedId: string | null; profile?: AiProfile }

function blockedProfileLabel({ selectedId, profile }: ProfileSelection) {
  if (selectedId === null || (profile && profileCanRun(profile))) return null
  return profile?.label ?? 'Unknown profile'
}

function BlockedOption(selection: ProfileSelection) {
  const label = blockedProfileLabel(selection)
  return label === null ? null : <option value={selection.selectedId ?? ''} disabled>{label} (blocked)</option>
}

function isCurrentFaceDefault(policy: AiPolicy | null, profileId: string) {
  return policy?.consent === true && policy.tasks.some(row =>
    row.task === 'face.analysis' && row.enabled && 'profileId' in row && row.profileId === profileId,
  )
}

function AnalysisOnlyNotice({ editor, row, profile }: Pick<SwitchProps, 'editor' | 'row'> & { profile: AiProfile }) {
  if (row.task !== 'face.analysis' || profile.peoplePolicy !== null) return null
  return row.enabled && !isCurrentFaceDefault(editor.data, profile.id) ? <label className="storage-check">
    <input type="checkbox" checked={editor.analysisOnly === profile.id} onChange={event => editor.commands.confirmAnalysisOnly(event.target.checked ? profile.id : null)} />
    <span>I understand: this profile analyzes faces but does not add results to People.</span>
  </label> : <p>This is an analysis-only profile. Its results do not appear in People.</p>
}

function SelectedProfileModel({ profile, entries }: { profile: AiProfile; entries: FeatureWorkers }) {
  return <FeatureModelList label={taskNames[profile.task]} groups={[{
    key: profile.id,
    label: profile.label,
    revision: profile.modelRevision,
    details: `${profile.modelId} · ${profile.modelRevision} · ${profile.dimension} dimensions`,
    workers: new Map(entries?.map(entry => [entry.worker.id, entry])),
  }]} emptyMessage={entries === null ? undefined : 'No worker is registered for this model and revision.'} />
}

function ProfileRow(props: RowProps) {
  const { editor, row, draft, profiles, expanded } = props
  const selectedId = 'profileId' in row ? row.profileId : null
  const candidates = profiles.filter(entry => entry.task === row.task)
  const profile = candidates.find(entry => entry.id === selectedId)
  const entries = profile ? featureWorkers(props, profile) : null
  const older = candidates.filter(entry => entry.id !== selectedId && entry.queued > 0)
  const configured = profile ? profileCanRun(profile) : false
  return <li className={row.task === 'image.embedding' ? 'min-w-0' : 'min-w-0 border-b border-line'}>
    <FeatureHeader {...props} entries={entries} configured={configured} />
    <div id={`ml-workers-${row.task}`} hidden={!expanded} className="ai-feature-details ai-profile-details">
      <ProfilePicker {...props} profiles={candidates} profile={profile} selectedId={selectedId} />
      <p>Applies to new uploads. Existing albums and results stay available. Earlier uploads keep their original profile.</p>
      {selectedId !== null && !configured && <p role="status">Automatic processing is blocked for this profile. No other profile will be used.</p>}
      {profile && <>
        <SelectedProfileModel profile={profile} entries={entries} />
        <AnalysisOnlyNotice editor={editor} row={row} profile={profile} />
      </>}
      {older.map(entry => <p key={entry.id}>{entry.label} · {entry.modelRevision}: {entry.queued} jobs still queued or running.</p>)}
      <TaskConsents editor={editor} row={row} draft={draft} profile={profile} />
    </div>
  </li>
}

export function PolicyTaskRow(props: RowProps) {
  return 'profileId' in props.row ? <ProfileRow {...props} /> : <FeatureRow {...props} />
}
