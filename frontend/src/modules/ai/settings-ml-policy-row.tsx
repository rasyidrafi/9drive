import type { ReactNode } from 'react'
import { ChevronDown, Image as ImageIcon, Layers, Scan, ScanFace, ScanText, Server, Tags } from 'lucide-react'
import {
  faceDisclosure, grantsMatch, isModelAgnosticTask, profileCanRun, registeredForTask, taskNames,
  type AiPolicyTask, type AiProfile, type Builtins, type ImageWorker,
} from './machine-learning'
import { groupFeatureWorkers } from './settings-ml-feature-model-groups'
import { FeatureModelList, FeatureModelSummary } from './settings-ml-feature-model-workers'
import { BuiltinBadge, ProfileSelect } from './settings-ml-embedding-profile-select'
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
  workers: ImageWorker[] | null
  builtins: Builtins | null
  profiles: readonly AiProfile[]
}

type RowProps = TaskProps & { expanded: boolean; onToggle: () => void }

type SwitchProps = Pick<TaskProps, 'editor' | 'row'>

function TaskSwitch({ editor, row, id }: SwitchProps & { id?: string }) {
  return <input type="checkbox" role="switch" id={id} className="policy-switch" aria-label={taskNames[row.task]} aria-checked={row.enabled} checked={row.enabled} onChange={(event) => {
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
  switchInside?: boolean
}

function FeatureStatus({ row, entries, configured = true, summary, switchInside }: DisclosureProps) {
  return switchInside ? <span className="ai-feature-status ai-feature-status--stacked">
        <span className="block">{row.enabled ? 'On' : 'Off'}</span>
        {configured ? <Availability entries={entries} /> : 'Not configured'}
      </span> : configured ? summary ?? <Availability entries={entries} /> : <span className="ai-feature-status">Not configured</span>
}

function FeatureHeader(props: DisclosureProps) {
  const { row, editor, expanded, onToggle, entries, configured = true, switchInside } = props
  const [Icon, description] = taskDetails[row.task]
  return <div className="ai-feature-row">
    <button type="button" className={switchInside ? 'ai-feature-toggle col-span-full' : 'ai-feature-toggle'} aria-expanded={expanded} aria-controls={`ml-workers-${row.task}`} onClick={onToggle}>
      <Icon size={17} aria-hidden="true" className={row.enabled ? 'text-accent' : 'text-dim'} />
      <span className="min-w-0">
        <span className="block font-medium">{taskNames[row.task]}</span>
        <span className="storage-meta mt-0.5 block">
          {row.enabled && configured && entries?.length === 0
            ? <span className="text-danger">No worker registered. Automatic processing won’t run.</span>
            : description}
        </span>
      </span>
      <FeatureStatus {...props} />
      <ChevronDown size={15} aria-hidden="true" className={expanded ? 'text-accent' : '-rotate-90 text-dim'} />
    </button>
    {!switchInside && <TaskSwitch editor={editor} row={row} />}
  </div>
}

function FeatureRow(props: RowProps) {
  const { row, builtins, expanded } = props
  const entries = featureWorkers(props)
  const models = entries !== null && isModelAgnosticTask(row.task) ? groupFeatureWorkers({ entries, builtins, task: row.task }) : null
  const summary = models && entries && <FeatureModelSummary entries={entries} modelCount={models.modelCount} />
  return <li className="min-w-0">
    <FeatureHeader {...props} entries={entries} summary={summary} />
    <div id={`ml-workers-${row.task}`} hidden={!expanded} className="ai-feature-details">
      {models && models.groups.length > 0
        ? <FeatureModelList groups={models.groups} label={taskNames[row.task]} />
        : <FeatureWorkersList entries={entries} task={row.task} />}
      {!row.enabled && <p>Automatic processing is off for this feature.</p>}
    </div>
  </li>
}

function ProfilePicker({ editor, row, workers, builtins, profiles, profile, selectedId }: TaskProps & {
  profile: AiProfile | undefined; selectedId: string | null
}) {
  const available = profiles.filter(profileCanRun)
  const only = available.at(0)
  if (only === undefined) return <p>{selectedId !== null ? 'This default is blocked. No other profile is available.' : 'No approved profile is available.'}</p>
  if (showSingleProfile({ available, row, selectedId, only })) return <p>Profile: <strong>{only.label}</strong></p>
  return <ProfileSelect
    options={available.map(entry => {
      const matches = featureWorkers({ row, workers, builtins }, entry)
      return { profile: entry, count: matches?.length ?? null, builtin: matches?.some(worker => worker.builtin) ?? false }
    })}
    selectedId={selectedId}
    blockedLabel={blockedProfileLabel({ selectedId, profile })}
    disabled={editor.disabled}
    onSelect={id => editor.commands.setProfile(row.task, id)}
  />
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

function SelectedProfileModel({ profile, entries }: { profile: AiProfile; entries: FeatureWorkers }) {
  return <FeatureModelList label={taskNames[profile.task]} groups={[{
    key: profile.id,
    label: profile.label,
    revision: profile.modelRevision,
    details: `${profile.modelId} · ${profile.modelRevision} · ${profile.dimension} dimensions`,
    workers: new Map(entries?.map(entry => [entry.worker.id, entry])),
  }]} emptyMessage={entries === null ? undefined : 'No worker is registered for this model and revision.'} />
}

function FaceDisclosure({ row, editor, profile }: RowProps & { profile: AiProfile | undefined }) {
  if (row.task !== 'face.analysis' || !row.enabled) return null
  return <div>
    <p>{faceDisclosure}</p>
    {editor.data?.videoFaceEnabled && profile?.video && <p>{videoNotice}</p>}
  </div>
}

function ProfileRow(props: RowProps) {
  const { editor, row, profiles, expanded } = props
  const selectedId = 'profileId' in row ? row.profileId : null
  const candidates = profiles.filter(entry => entry.task === row.task)
  const profile = candidates.find(entry => entry.id === selectedId)
  const entries = profile ? featureWorkers(props, profile) : null
  const older = candidates.filter(entry => entry.id !== selectedId && entry.queued > 0)
  const configured = profile ? profileCanRun(profile) : false
  return <li className="min-w-0">
    <FeatureHeader {...props} entries={entries} configured={configured} switchInside />
    <div id={`ml-workers-${row.task}`} hidden={!expanded} className="ai-feature-details ai-profile-details">
      <label htmlFor={`ml-enabled-${row.task}`} className="flex items-center justify-between gap-4 border-b border-line pb-3">
        <span><span className="block font-medium text-ink">Automatic processing</span><span className="block">Run {taskNames[row.task].toLowerCase()} on new uploads.</span></span>
        <TaskSwitch editor={editor} row={row} id={`ml-enabled-${row.task}`} />
      </label>
      <FaceDisclosure {...props} profile={profile} />
      <ProfilePicker {...props} profiles={candidates} profile={profile} selectedId={selectedId} />
      <p>Applies to new uploads. Existing albums and results stay available. Earlier uploads keep their original profile.</p>
      {selectedId !== null && !configured && <p role="status">Automatic processing is blocked for this profile. No other profile will be used.</p>}
      {profile && <>
        <SelectedProfileModel profile={profile} entries={entries} />
        {row.task === 'face.analysis' && profile.peoplePolicy === null && <p>This is an analysis-only profile. Its results do not appear in People.</p>}
      </>}
      {older.map(entry => <p key={entry.id}>{entry.label} · {entry.modelRevision}: {entry.queued} jobs still queued or running.</p>)}
    </div>
  </li>
}

export function PolicyTaskRow(props: RowProps) {
  return 'profileId' in props.row ? <ProfileRow {...props} /> : <FeatureRow {...props} />
}
