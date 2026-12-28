import { cloudProviderLabel, findCloudModel, type BuiltinWorker, type Builtins, type CloudConfig } from './machine-learning-cloud.ts'
import { taskName, taskNames, type Task } from './task-names.ts'

export { taskNames, type Task } from './task-names.ts'

export type WorkerStatus = 'pending' | 'active' | 'paused' | 'revoked'
export type WorkerAction = Exclude<WorkerStatus, 'pending'>
const classificationTask = 'image.classification'
const modelAgnosticTasks = [classificationTask, 'image.object_detection', 'image.ocr', 'image.caption'] as const satisfies readonly Task[]
export type ModelAgnosticTask = typeof modelAgnosticTasks[number]
export type ExactModelTask = Exclude<Task, ModelAgnosticTask>
const modelAgnosticTaskSet: ReadonlySet<Task> = new Set(modelAgnosticTasks)
export function isModelAgnosticTask(task: Task): task is ModelAgnosticTask {
  return modelAgnosticTaskSet.has(task)
}

export type Grant = { task: Task; modelId: string; modelRevision: string }
export type AiProfile = Grant & {
  id: string
  task: ExactModelTask
  label: string
  dimension: number
  peoplePolicy: string | null
  video: boolean
  approved: boolean
  disposition: 'available' | 'archived' | 'erasing'
  scopeEpoch: number
  retainIndex: boolean
  results: number
  queued: number
  indexed: number
  clusters: number
}
export type ProfileDiagnostics = {
  registered: number
  online: number
  routable: number
  queued: number
  leased: number
  failed: number
  activeFiles: number
  activeResults: number
  pendingIndex: number
  failedIndex: number
  cleanup: number
  faces: number
  identities: number
  peopleEnabled: boolean
  blockedReason: string | null
}
export type ProfileStatus = AiProfile & { diagnostics: ProfileDiagnostics }
export type Profiles = { profiles: AiProfile[] }
export type ProfileUpdate = { scopeEpoch: number; disposition: Exclude<AiProfile['disposition'], 'erasing'>; retainIndex: boolean }
export type ErasePreview = { token: string; results: number; clusters: number; queued: number; leased: number }

export function profileCanRun(profile: AiProfile): boolean {
  return profile.approved && profile.disposition === 'available'
}

export function grantsMatch(left: Grant, right: Grant): boolean {
  return left.task === right.task && left.modelId === right.modelId && left.modelRevision === right.modelRevision
}

export type TaskGrant = { task: ModelAgnosticTask }
export type ExactTarget = { workerId: string; profileId: string; grant: Grant; faceConsent?: true; videoFaceConsent?: true }
export type TaskTarget = { grant: TaskGrant }
export type Target = ExactTarget | TaskTarget
export function isExactTarget(target: Target): target is ExactTarget {
  return 'workerId' in target
}
export function sameRunTarget(left: Target, right: Target): boolean {
  if (!isExactTarget(left)) return !isExactTarget(right) && left.grant.task === right.grant.task
  return isExactTarget(right) && left.profileId === right.profileId && left.workerId === right.workerId && grantsMatch(left.grant, right.grant)
}

export type ImageWorker = {
  grants: Grant[]
  id: string
  name: string
  status: WorkerStatus
  maxConcurrency: number
  online: boolean
  lastSeenAt: string | null
  createdAt: string
  enrollmentExpiresAt: string | null
}

export type AiPolicyTask = { enabled: boolean } & ({ task: ModelAgnosticTask } | { task: ExactModelTask; profileId: string | null })
export type PolicyInput = { policyVersion: number; tasks: AiPolicyTask[] }
export type AiPolicy = PolicyInput & { faceConsent: boolean; videoFaceConsent: boolean; videoFaceEnabled: boolean; consent?: boolean }
export const taskOrder = Object.keys(taskNames) as Task[]
export type DraftGrant = { task: Task | ''; profileId: string }
export type WorkerDraft = { name: string; grants: DraftGrant[]; maxConcurrency: string }
export type WorkerConfig = { name: string; grants: Grant[]; maxConcurrency: number; faceConsent?: true }
const maxWorkerNameLength = 80
const maxWorkerGrants = 32
const maxWorkerConcurrency = 8

function validateGrant({ task, profileId }: DraftGrant, profiles: readonly AiProfile[]): Grant | string {
  if (!task || !Object.hasOwn(taskNames, task)) return 'Choose a task for each grant.'
  if (isModelAgnosticTask(task)) return { task, modelId: '', modelRevision: '' }
  const profile = profiles.find(entry => entry.id === profileId && entry.task === task && profileCanRun(entry))
  if (!profile) return `Choose an approved, available profile for ${taskName(task)}.`
  return { task, modelId: profile.modelId, modelRevision: profile.modelRevision }
}

function validateGrants(rows: readonly DraftGrant[], profiles: readonly AiProfile[]): Grant[] | string {
  if (!rows.length || rows.length > maxWorkerGrants) return 'Add between one and 32 task grants.'
  const grants: Grant[] = []
  for (const row of rows) {
    const grant = validateGrant(row, profiles)
    if (typeof grant === 'string') return grant
    grants.push(grant)
  }
  if (new Set(grants.map(grant => JSON.stringify(grant))).size !== grants.length) return 'Remove duplicate grants.'
  return grants
}

export function validateWorkerDraft(draft: WorkerDraft, profiles: readonly AiProfile[]): WorkerConfig | string {
  const name = draft.name.trim()
  const maxConcurrency = Number(draft.maxConcurrency)
  if (!name || name.length > maxWorkerNameLength) return 'Enter a worker name between 1 and 80 characters.'
  const grants = validateGrants(draft.grants, profiles)
  if (typeof grants === 'string') return grants
  if (!Number.isInteger(maxConcurrency) || maxConcurrency < 1 || maxConcurrency > maxWorkerConcurrency) return 'Enter a concurrency limit from 1 to 8.'
  return { name, grants, maxConcurrency }
}

export function workerActions(status: WorkerStatus): WorkerAction[] {
  if (status === 'active') return ['paused', 'revoked']
  if (status === 'paused') return ['active', 'revoked']
  if (status === 'pending') return ['revoked']
  return []
}

export function policyDraft(policy: AiPolicy | null | undefined): AiPolicy {
  const consent = policy?.consent !== false
  return {
    policyVersion: policy?.policyVersion ?? 0,
    faceConsent: consent && policy?.faceConsent === true,
    videoFaceEnabled: policy?.videoFaceEnabled === true,
    videoFaceConsent: consent && policy?.videoFaceEnabled === true && policy.videoFaceConsent === true,
    tasks: taskOrder.map(task => {
      const row = policy?.tasks.find(item => item.task === task)
      const enabled = consent && row?.enabled === true
      if (isModelAgnosticTask(task)) return { task, enabled }
      return { task, enabled, profileId: row && 'profileId' in row ? row.profileId : null }
    }),
  }
}

export function validatePolicyDraft(draft: AiPolicy): PolicyInput | string {
  const { policyVersion, tasks } = policyDraft(draft)
  const missing = tasks.find(row => row.enabled && 'profileId' in row && row.profileId === null)
  if (missing) return `Choose a profile for ${taskName(missing.task)}.`
  return { policyVersion, tasks }
}

export function isPolicyDirty(draft: AiPolicy, saved: AiPolicy): boolean {
  return JSON.stringify(policyDraft(draft)) !== JSON.stringify(policyDraft(saved))
}

type RunWorkerCounts = { online: number; offline: number }
export type RunChoice = { id: string; task: Task; label: string; badge: string; counts: RunWorkerCounts; target?: Target; detail?: string; video?: boolean }
type RunContext = { workers: readonly ImageWorker[]; local: readonly BuiltinWorker[] }

function matchingWorkers(context: RunContext, predicate: (grant: Grant) => boolean) {
  const online: ImageWorker[] = []
  let offline = 0
  for (const worker of context.workers) {
    if (worker.status !== 'active' || !worker.grants.some(predicate)) continue
    const builtin = context.local.find(entry => entry.workerId === worker.id)
    if (worker.online && (!builtin || (builtin.enabled && builtin.online))) online.push(worker)
    else offline++
  }
  return { online, counts: { online: online.length, offline } }
}

function openRunChoice(task: ModelAgnosticTask, context: RunContext): RunChoice {
  const { online: matches, counts } = matchingWorkers(context, grant => grant.task === task)
  return { id: task, task, label: taskName(task), counts, badge: `${matches.length} online`, target: matches.length ? { grant: { task } } : undefined }
}

function exactRunChoices(profile: AiProfile, context: RunContext): RunChoice[] {
  const { id, task, label, modelRevision, video } = profile
  const { online: matches, counts } = matchingWorkers(context, grant => grantsMatch(grant, profile))
  const base = { task, label: `${taskName(task)} · ${label}`, detail: modelRevision, video, counts }
  if (!profileCanRun(profile) || !matches.length) return [{
    ...base, id: `profile:${id}`, badge: profile.disposition !== 'available' ? profile.disposition : profile.approved ? 'No matching worker online' : 'Not approved',
  }]
  return matches.map(worker => ({
    ...base, id: JSON.stringify([id, worker.id]), badge: worker.name,
    target: { workerId: worker.id, profileId: id, grant: { task, modelId: profile.modelId, modelRevision } },
  }))
}

function cloudRunChoice(cloud: CloudConfig, { builtins, context }: { builtins: Builtins; context: RunContext }): RunChoice {
  const model = findCloudModel(builtins.cloudModels, cloud)
  const name = [cloud.modelName, model?.modelName].find(Boolean) ?? cloud.modelId
  const endpoint = [cloud.baseUrl].find(Boolean) ?? cloudProviderLabel(cloud.provider)
  return { ...openRunChoice(classificationTask, context), target: { grant: { task: classificationTask } }, badge: `Cloud · ${name}`,
    detail: `Scheduled cloud processing: previews will be sent to ${endpoint} at the next scheduled run.` }
}

export function runChoices({ workers, profiles, builtins }: { workers: readonly ImageWorker[]; profiles: readonly AiProfile[]; builtins: Builtins }): RunChoice[] {
  const context = { workers, local: builtins.local }
  return taskOrder.flatMap(task => {
    if (task === classificationTask && builtins.cloud) return [cloudRunChoice(builtins.cloud, { builtins, context })]
    if (isModelAgnosticTask(task)) return [openRunChoice(task, context)]
    const candidates = profiles.filter(profile => profile.task === task)
    if (!candidates.length) return [{ id: task, task, label: taskName(task), badge: 'No registered profiles', counts: { online: 0, offline: 0 } }]
    return candidates.flatMap(profile => exactRunChoices(profile, context))
  })
}

export function registeredForTask(task: Task, workers: readonly ImageWorker[]) {
  return workers.filter(worker => (worker.status === 'active' || worker.status === 'paused') && worker.grants.some(grant => grant.task === task))
}
