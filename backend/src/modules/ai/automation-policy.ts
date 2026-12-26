import { z } from 'zod'
import { isFacePipeline } from './face-pipeline.js'
import { grantSchema, isModelAgnostic, matchesGrant, queueProfile, tasks, type Grant, type Task } from './tasks.js'

const modelField = z.union([grantSchema.shape.modelId, z.literal('')]).optional()
const taskSettings = z.strictObject({
  task: grantSchema.shape.task,
  enabled: z.boolean(),
  modelId: modelField,
  modelRevision: modelField,
}).refine(row => isModelAgnostic(row.task) || (row.modelId !== undefined && row.modelRevision !== undefined &&
  (!row.enabled || (row.modelId !== '' && row.modelRevision !== ''))))
  .refine(row => row.task !== 'face.analysis' || isFacePipeline(row) || (!row.enabled && row.modelId === '' && row.modelRevision === ''),
    'Unsupported face pipeline')
  .transform(({ enabled, task, modelId = '', modelRevision = '' }) =>
    ({ enabled, ...queueProfile({ task, modelId, modelRevision }) }))

export const taskSettingsSchema = z.array(taskSettings).length(tasks.length)
  .refine(rows => new Set(rows.map(row => row.task)).size === tasks.length)

export const policySchema = z.strictObject({
  consent: z.boolean(), faceConsent: z.boolean(), videoFaceConsent: z.boolean(), tasks: taskSettingsSchema,
}).refine(policy => !policy.videoFaceConsent || (policy.consent && policy.faceConsent &&
  policy.tasks.some(row => row.task === 'face.analysis' && row.enabled)))
export type Policy = z.infer<typeof policySchema>

export function defaultPolicy(): Policy {
  return { consent: false, faceConsent: false, videoFaceConsent: false, tasks: tasks.map(task => ({ task, enabled: false, modelId: '', modelRevision: '' })) }
}

function effectiveGrants(policy: Policy) {
  const grants = new Map<Task, Grant>()
  if (policy.consent) for (const { enabled, ...row } of policy.tasks) {
    const grant = queueProfile(row)
    if (enabled && (grant.task !== 'face.analysis' || policy.faceConsent)) grants.set(grant.task, grant)
  }
  return grants
}

export function policyChanges(before: Policy, after: Policy) {
  const previous = effectiveGrants(before)
  const next = effectiveGrants(after)
  const stopped: Task[] = []
  const changed: Task[] = []
  const started: Grant[] = []
  for (const [task, grant] of previous) {
    const target = next.get(task)
    if (!target) stopped.push(task)
    else if (!matchesGrant(grant, target)) changed.push(task)
  }
  for (const [task, grant] of next) {
    const old = previous.get(task)
    if (!old || !matchesGrant(old, grant)) started.push(grant)
  }
  return { stopped, changed, started }
}

type Window = { effectiveAfter: Date; effectiveUntil: Date | null }

export function grantApplies(window: Window, uploadedAt: Date) {
  /* WHY: A same-millisecond upload never acquires new permission. When a model
     changes with consent still in place, that boundary belongs to the old one. */
  return uploadedAt > window.effectiveAfter && (!window.effectiveUntil || uploadedAt <= window.effectiveUntil)
}
