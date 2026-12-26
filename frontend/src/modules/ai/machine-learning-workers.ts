import { cloudProviderLabel, findCloudModel, type BuiltinWorker, type Builtins, type CloudConfig } from './machine-learning-cloud.ts'
import { taskName, taskNames, type Task } from './task-names.ts'

export { taskNames, type Task } from './task-names.ts'

export type WorkerStatus = 'pending' | 'active' | 'paused' | 'revoked'
export type WorkerAction = Exclude<WorkerStatus, 'pending'>
const modelAgnosticTasks = ['image.classification', 'image.object_detection', 'image.ocr', 'image.caption'] as const satisfies readonly Task[]
export type ModelAgnosticTask = typeof modelAgnosticTasks[number]
const modelAgnosticTaskSet: ReadonlySet<Task> = new Set(modelAgnosticTasks)
export function isModelAgnosticTask(task: Task): task is ModelAgnosticTask {
  return modelAgnosticTaskSet.has(task)
}

export type Grant = { task: Task; modelId: string; modelRevision: string }
export type TaskGrant = { task: ModelAgnosticTask }
export type ExactTarget = { workerId: string; grant: Grant; faceConsent?: true; videoFaceConsent?: true }
export type TaskTarget = { grant: TaskGrant }
export type Target = ExactTarget | TaskTarget
export function isExactTarget(target: Target): target is ExactTarget {
  return 'workerId' in target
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

export type AiPolicyTask = { task: Task; enabled: boolean; modelId: string; modelRevision: string }
export type PolicyInput = { consent: boolean; faceConsent: boolean; videoFaceConsent: boolean; tasks: AiPolicyTask[] }
export type AiPolicy = PolicyInput & { videoFaceEnabled: boolean }
export const taskOrder = Object.keys(taskNames) as Task[]
const modelPart = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,95}$/
export type DraftGrant = Omit<Grant, 'task'> & { task: Task | '' }
export type WorkerDraft = { name: string; grants: DraftGrant[]; maxConcurrency: string }
export type WorkerConfig = { name: string; grants: Grant[]; maxConcurrency: number; faceConsent?: true }

const maxWorkerNameLength = 80
const maxWorkerGrants = 32
const maxWorkerConcurrency = 8
function isValidConcurrency(value: number): boolean {
  return Number.isInteger(value) && value >= 1 && value <= maxWorkerConcurrency
}

function validateGrant({ task, modelId, modelRevision }: DraftGrant): Grant | string {
  if (!task || !Object.hasOwn(taskNames, task)) return 'Choose a task for each grant.'
  // WHY: Any-model enrollments let the worker host bind its actual model on registration.
  if (isModelAgnosticTask(task)) return { task, modelId: '', modelRevision: '' }
  if (!modelPart.test(modelId) || !modelPart.test(modelRevision)) {
    return 'Model ID and revision must start with a letter or number and use no more than 96 letters, numbers, periods, underscores, slashes, or hyphens.'
  }
  return { task, modelId, modelRevision }
}
export function validateWorkerDraft(draft: WorkerDraft): WorkerConfig | string {
  const name = draft.name.trim()
  const maxConcurrency = Number(draft.maxConcurrency)
  if (!name || name.length > maxWorkerNameLength) return 'Enter a worker name between 1 and 80 characters.'
  if (!draft.grants.length || draft.grants.length > maxWorkerGrants) return 'Add between one and 32 task grants.'
  const grants: Grant[] = []
  for (const row of draft.grants) {
    const grant = validateGrant(row)
    if (typeof grant === 'string') return grant
    grants.push(grant)
  }
  if (new Set(grants.map(grant => JSON.stringify(grant))).size !== grants.length) return 'Remove duplicate grants.'
  if (!isValidConcurrency(maxConcurrency)) {
    return 'Enter a concurrency limit from 1 to 8.'
  }
  return { name, grants, maxConcurrency }
}

export function workerActions(status: WorkerStatus): WorkerAction[] {
  if (status === 'active') return ['paused', 'revoked']
  if (status === 'paused') return ['active', 'revoked']
  if (status === 'pending') return ['revoked']
  return []
}

export function defaultPolicyDraft(): AiPolicy {
  return { consent: false, faceConsent: false, videoFaceEnabled: false, videoFaceConsent: false, tasks: taskOrder.map((task) => ({ task, enabled: false, modelId: '', modelRevision: '' })) }
}

function firstTaskRows<T extends { task: Task }>(rows: readonly (T | null | undefined)[]): Map<Task, T> {
  const byTask = new Map<Task, T>()
  for (const row of rows) {
    if (row != null && Object.hasOwn(taskNames, row.task) && !byTask.has(row.task)) byTask.set(row.task, row)
  }
  return byTask
}

type PolicyRow = Omit<AiPolicyTask, 'modelId' | 'modelRevision'> & { modelId?: string | null; modelRevision?: string | null }

function normalizePolicyRow(task: Task, row: PolicyRow | undefined): AiPolicyTask {
  const exact = isModelAgnosticTask(task) ? undefined : row
  return { task, enabled: row?.enabled === true, modelId: exact?.modelId ?? '', modelRevision: exact?.modelRevision ?? '' }
}

export function policyDraft(policy: AiPolicy | null | undefined): AiPolicy {
  const byTask = firstTaskRows(policy?.tasks ?? [])
  const draft = defaultPolicyDraft()
  draft.consent = policy?.consent === true
  draft.faceConsent = policy?.faceConsent === true
  draft.videoFaceEnabled = policy?.videoFaceEnabled === true
  draft.videoFaceConsent = draft.videoFaceEnabled && policy?.videoFaceConsent === true
  draft.tasks = taskOrder.map((task) => normalizePolicyRow(task, byTask.get(task)))
  return draft
}

function validatePolicyRow({ task, enabled, modelId, modelRevision }: AiPolicyTask): AiPolicyTask | string {
  modelId = modelId.trim()
  modelRevision = modelRevision.trim()
  if (!isModelAgnosticTask(task)) {
    const invalidId = !modelPart.test(modelId)
    const invalidRevision = !modelPart.test(modelRevision)
    if (enabled && (invalidId || invalidRevision)) {
      return `${taskName(task)} is enabled but needs a valid model ID and revision (1–96 letters, numbers, periods, underscores, slashes or hyphens, starting with a letter or number).`
    }
    if ((modelId !== '' && invalidId) || (modelRevision !== '' && invalidRevision)) {
      return `${taskName(task)} has an invalid model ID or revision. Correct it or clear both fields.`
    }
  }
  return { task, enabled, modelId, modelRevision }
}

export function validatePolicyDraft(draft: AiPolicy): PolicyInput | string {
  const byTask = new Map<Task, AiPolicyTask>()
  for (const row of draft.tasks) if (!byTask.has(row.task)) byTask.set(row.task, row)
  const tasks: AiPolicyTask[] = []
  for (const task of taskOrder) {
    const row = validatePolicyRow(normalizePolicyRow(task, byTask.get(task)))
    if (typeof row === 'string') return row
    tasks.push(row)
  }
  const faceEnabled = tasks.some((row) => row.task === 'face.analysis' && row.enabled)
  const faceConsent = draft.consent === true && draft.faceConsent === true && faceEnabled
  return {
    consent: draft.consent === true,
    faceConsent,
    videoFaceConsent: faceConsent && draft.videoFaceEnabled === true && draft.videoFaceConsent === true,
    tasks,
  }
}

export function isPolicyDirty(draft: AiPolicy, saved: AiPolicy): boolean {
  return JSON.stringify(policyDraft(draft)) !== JSON.stringify(policyDraft(saved))
}

type TaskAvailabilityOptions = {
  task: Task
  workers: readonly ImageWorker[] | null | undefined
  modelId?: string
  modelRevision?: string
}

export function taskIsAvailable({ task, workers, modelId = '', modelRevision = '' }: TaskAvailabilityOptions): boolean {
  if (!workers) return false
  const exact = isModelAgnosticTask(task) ? null : { modelId: modelId.trim(), modelRevision: modelRevision.trim() }
  return workers.some((worker) => worker.status === 'active' && worker.grants.some((grant) =>
    grant.task === task && (!exact || (grant.modelId === exact.modelId && grant.modelRevision === exact.modelRevision))))
}

export type ExactModelTask = 'image.embedding' | 'face.analysis'
export type ModelPreset = { builtin?: boolean; value: string; label: string; modelId: string; modelRevision: string; meta: string; note?: string; warn?: string }
export const CUSTOM_MODEL_PRESET = '__custom'

// WHY: Presets only fill editable text. Their pinned revisions keep the policy and worker grant
// WHY: in the same vector space; a moving revision could silently change it.
export const modelPresets: Record<ExactModelTask, readonly ModelPreset[]> = {
  'image.embedding': [
    { value: 'clip32', label: 'CLIP ViT-B/32 — Xenova quantized ONNX (512-d)', modelId: 'xenova/clip-vit-base-patch32', modelRevision: 'quantized-6b7c52', meta: 'Default in this repo · CPU ONNX int8 · proven end-to-end in real_models', note: 'Smallest proven preset. Start here unless your worker already runs something else.' },
    { value: 'siglip2', label: 'SigLIP 2 Base patch16-256 — Google (768-d)', modelId: 'google/siglip2-base-patch16-256', modelRevision: '3f9f96cb90da5dbc758b01813f2f6f1aee24c1ab', meta: 'Open weights · multilingual · text + image search', note: 'Best open-weights default for image–text similarity in 2025–26 roundups. Heavier than CLIP B/32.' },
    { value: 'siglip', label: 'SigLIP Base patch16-224 — Google (768-d)', modelId: 'google/siglip-base-patch16-224', modelRevision: '7fd15f0689c79d79e38b1c2e2e2370a7bf2761ed', meta: 'Open weights · multilingual · sigmoid loss' },
    { value: 'clipl14', label: 'CLIP ViT-L/14 — OpenAI (768-d)', modelId: 'openai/clip-vit-large-patch14', modelRevision: '32bd64288804d66eefd0ccbe215aa642df71cc41', meta: 'Higher zero-shot quality · much heavier on CPU' },
    { value: 'openclip', label: 'OpenCLIP ViT-L/14 — LAION-2B (768-d)', modelId: 'laion/CLIP-ViT-L-14-laion2B-s32B-b82K', modelRevision: '1627032197142fbe2a7cfec626f4ced3ae60d07a', meta: 'Trained on open LAION-2B data · common self-hosted choice' },
    { value: 'dinov2b', label: 'DINOv2 Base — Meta (768-d, vision-only)', modelId: 'facebook/dinov2-base', modelRevision: 'f9e44c814b77203eaa57a6bdbbd535f21ede1415', meta: 'Image-to-image only · near-duplicates · no text search', note: 'No text tower. Best for duplicate / visual-similarity matching, not text queries.' },
    { value: 'dinov2s', label: 'DINOv2 Small — Meta (384-d, vision-only)', modelId: 'facebook/dinov2-small', modelRevision: 'ed25f3a31f01632728cabb09d1542f84ab7b0056', meta: 'Image-to-image only · lightest DINOv2' },
  ],
  'face.analysis': [
    { value: 'yunet-sface', label: 'YuNet + SFace — OpenCV Zoo (128-d)', modelId: 'opencv-zoo/yunet-sface', modelRevision: '2023mar-2021dec', meta: 'Default in this repo · Apache-2.0 · commercial-safe · proven in real_models', note: 'YuNet detector + SFace embedding. The only commercial-safe preset here.' },
    { value: 'buffalo_l', label: 'InsightFace buffalo_l — SCRFD + ArcFace (512-d)', modelId: 'insightface/buffalo_l', modelRevision: 'buffalo_l', meta: 'ONNX · ~326 MB pack · SCRFD-10GF + ArcFace R50', warn: 'Upstream buffalo weights are non-commercial research only. Don’t use for a paid service without upstream permission.' },
    { value: 'buffalo_s', label: 'InsightFace buffalo_s — SCRFD + MobileFaceNet (512-d)', modelId: 'insightface/buffalo_s', modelRevision: 'buffalo_s', meta: 'ONNX · ~159 MB pack · lighter CPU option', warn: 'Upstream buffalo weights are non-commercial research only.' },
  ],
}

type ModelPresetOptions = { task: ExactModelTask; modelId: string; modelRevision: string }

function presetsForTask(task: ExactModelTask) {
  switch (task) {
    case 'image.embedding': return modelPresets['image.embedding']
    case 'face.analysis': return modelPresets['face.analysis']
  }
}

export function findModelPreset({ task, modelId, modelRevision }: ModelPresetOptions): ModelPreset | undefined {
  const id = modelId.trim()
  const revision = modelRevision.trim()
  return presetsForTask(task).find((preset) => preset.modelId === id && preset.modelRevision === revision)
}

export function presetSelectValue(options: ModelPresetOptions): string {
  const { modelId, modelRevision } = options
  return findModelPreset(options)?.value
    ?? (modelId.trim() || modelRevision.trim() ? CUSTOM_MODEL_PRESET : '')
}

export type RunChoice = { task: Task; badge: string; target?: Target; detail?: string }

type WorkerMatch = { worker: ImageWorker; grant: Grant; local?: BuiltinWorker }
type RunContext = { connected: readonly ImageWorker[]; local: readonly BuiltinWorker[]; saved?: AiPolicyTask }
const workerHeartbeatWindowMs = 120_000

function workerMatches(task: Task, { connected, local, saved }: RunContext): WorkerMatch[] {
  return connected.flatMap(worker => {
    const builtin = local.find(entry => entry.workerId === worker.id)
    if (builtin && (!builtin.enabled || !builtin.online)) return []
    const grant = worker.grants.find(grant => grant.task === task && (isModelAgnosticTask(task) || matchesSavedModel(grant, saved)))
    return grant ? [{ worker, grant, local: builtin }] : []
  })
}

// WHY: Exact manual jobs must use the saved vector space, never the first worker's arbitrary grant.
function matchesSavedModel(grant: Grant, saved: AiPolicyTask | undefined): boolean {
  return saved != null && Boolean(saved.modelId) && Boolean(saved.modelRevision)
    && grant.modelId === saved.modelId && grant.modelRevision === saved.modelRevision
}

function localRunChoice(task: Task, context: RunContext): RunChoice {
  const matches = workerMatches(task, context)
  const first = matches.at(0)
  const badge = `${matches.length} Worker${matches.length === 1 ? '' : 's'}`
  if (isModelAgnosticTask(task)) {
    const name = [first?.local?.modelName, first?.grant.modelId].find(Boolean) ?? first?.worker.name
    return { task, badge: `${badge} Available${matches.length === 1 ? ` (${name})` : ''}`,
      ...(first ? { target: { grant: { task } }, detail: undefined } : {}) }
  }
  return exactRunChoice({ task, badge, first }, context)
}

function exactRunChoice({ task, badge, first }: { task: ExactModelTask; badge: string; first?: WorkerMatch }, context: RunContext): RunChoice {
  const { modelId, modelRevision } = context.saved ?? {}
  const preset = policyPresets(task, context.local).find(preset => preset.modelId === modelId && preset.modelRevision === modelRevision)
  const name = [preset?.label, modelId].find(Boolean)
  return { task, badge: `${badge} Match${Boolean(name) ? ` (${name})` : ''}`,
    ...(first ? { target: { workerId: first.worker.id, grant: first.grant }, detail: `${modelId} · ${modelRevision}` } : {}) }
}

function cloudRunChoice(cloud: CloudConfig, builtins: Builtins): RunChoice {
  const model = findCloudModel(builtins.cloudModels, cloud)
  const name = [cloud.modelName, model?.modelName].find(Boolean) ?? cloud.modelId
  const endpoint = [cloud.baseUrl].find(Boolean) ?? cloudProviderLabel(cloud.provider)
  return { task: 'image.classification', target: { grant: { task: 'image.classification' } }, badge: `1 Worker Available (${name})`,
    detail: `Scheduled cloud processing: previews will be sent to ${endpoint} at the next scheduled run.` }
}

type RunChoicesOptions = { workers: readonly ImageWorker[]; policy: AiPolicy | null; builtins: Builtins; now?: number }

export function runChoices({ workers, policy, builtins, now = Date.now() }: RunChoicesOptions): RunChoice[] {
  const connected = workers.filter(worker => worker.status === 'active' && worker.lastSeenAt != null
    && Date.parse(worker.lastSeenAt) > now - workerHeartbeatWindowMs)
  return taskOrder.map(task => task === 'image.classification' && builtins.cloud
    ? cloudRunChoice(builtins.cloud, builtins)
    : localRunChoice(task, { connected, local: builtins.local, saved: policy?.tasks.find(row => row.task === task) }))
}

export function policyPresets(task: ExactModelTask, local: readonly BuiltinWorker[] = []): readonly ModelPreset[] {
  const active = local.find(worker => worker.enabled && worker.task === task)
  const presets = presetsForTask(task)
  if (!active) return presets
  const { modelId, modelRevision, modelName } = active
  return [{ value: `local:${active.workerId}`, label: modelName, modelId, modelRevision, builtin: true,
    meta: 'Model ID and revision are set by the built-in worker.' },
    ...presets.filter(preset => preset.modelId !== modelId || preset.modelRevision !== modelRevision)]
}

export function registeredForTask(task: Task, workers: readonly ImageWorker[]) {
  return workers.filter(worker => (worker.status === 'active' || worker.status === 'paused') && worker.grants.some(grant => grant.task === task))
}
