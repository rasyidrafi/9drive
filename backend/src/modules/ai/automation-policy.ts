import { z } from 'zod'
import { modelAgnosticTasks, tasks, type Task } from './tasks.js'

const FACE_TASK = 'face.analysis'
const openTask = z.enum(modelAgnosticTasks)
const pinnedTask = z.enum([FACE_TASK, 'image.embedding'])
const taskSettings = z.union([
  z.strictObject({ task: openTask, enabled: z.boolean() }),
  z.strictObject({ task: pinnedTask, enabled: z.boolean(), profileId: z.string().regex(/^[a-f0-9]{64}$/u).nullable() })
    .refine(row => !row.enabled || row.profileId !== null),
])

export const taskSettingsSchema = z.array(taskSettings).length(tasks.length)
  .refine(rows => new Set(rows.map(row => row.task)).size === tasks.length)

const MAX_POLICY_VERSION = 2_147_483_647

/* DESIGN: GET returns the current policyVersion; PUT sends that version with the full
   policy, never a model tuple. A successful change returns the next version. */
export const policySchema = z.strictObject({
  policyVersion: z.int().min(0).max(MAX_POLICY_VERSION),
  consent: z.boolean().optional(), faceConsent: z.boolean().optional(), videoFaceConsent: z.boolean().optional(), tasks: taskSettingsSchema,
}).transform(({ consent, ...policy }) => ({
  ...policy,
  // WHY: Preserve explicit choices from older clients; new clients authorize tasks by enabling them.
  consent: consent ?? policy.tasks.some(row => row.enabled),
})).refine(policy => !policy.videoFaceConsent || (policy.consent && policy.faceConsent &&
  policy.tasks.some(row => row.task === FACE_TASK && row.enabled)))
export type PolicyInput = z.infer<typeof policySchema>
export type Policy = PolicyInput & { faceConsent: boolean; videoFaceConsent: boolean }

function faceTarget(input: PolicyInput, before: Policy) {
  const face = input.tasks.find(row => row.task === FACE_TASK)
  const prior = before.tasks.find(row => row.task === FACE_TASK)
  const enabled = input.consent && face?.enabled === true
  const sameTarget = before.consent && prior?.enabled === true && 'profileId' in prior &&
    face !== undefined && 'profileId' in face && prior.profileId === face.profileId
  return { enabled, sameTarget }
}

export function resolveFaceConsent(input: PolicyInput, { before, videoSupported }: { before: Policy; videoSupported: boolean }): Policy {
  // WHY: Unrelated saves must not expand permissions for the same target.
  const { enabled, sameTarget } = faceTarget(input, before)
  const faceConsent = input.faceConsent ?? (enabled && (!sameTarget || before.faceConsent))
  const videoFaceConsent = input.videoFaceConsent ?? (enabled && faceConsent && videoSupported && (!sameTarget || before.videoFaceConsent))
  return { ...input, faceConsent, videoFaceConsent }
}

export function defaultPolicy(): Policy {
  return {
    policyVersion: 0, consent: false, faceConsent: false, videoFaceConsent: false,
    tasks: [
      ...modelAgnosticTasks.map(task => ({ task, enabled: false })),
      ...pinnedTask.options.map(task => ({ task, enabled: false, profileId: null })),
    ],
  }
}

type AutomationTarget = { task: Task; profileId: string | null }

function effectiveGrants(policy: Policy) {
  const grants = new Map<Task, AutomationTarget>()
  if (policy.consent) for (const row of policy.tasks) {
    if (row.enabled && (row.task !== FACE_TASK || policy.faceConsent)) {
      grants.set(row.task, { task: row.task, profileId: 'profileId' in row ? row.profileId : null })
    }
  }
  return grants
}

export function samePolicy(before: Policy, after: Policy) {
  return before.consent === after.consent && before.faceConsent === after.faceConsent &&
    before.videoFaceConsent === after.videoFaceConsent && before.tasks.every(row => after.tasks.some(target =>
      row.task === target.task && row.enabled === target.enabled &&
      ('profileId' in row ? row.profileId : null) === ('profileId' in target ? target.profileId : null)))
}

export function policyChanges(before: Policy, after: Policy) {
  const previous = effectiveGrants(before)
  const next = effectiveGrants(after)
  const stopped: Task[] = []
  const changed: Task[] = []
  const started: AutomationTarget[] = []
  for (const [task, grant] of previous) {
    const target = next.get(task)
    if (!target) stopped.push(task)
    else if (grant.profileId !== target.profileId) changed.push(task)
  }
  for (const [task, grant] of next) {
    const old = previous.get(task)
    if (!old || old.profileId !== grant.profileId) started.push(grant)
  }
  return { stopped, changed, started }
}

type Window = { effectiveAfter: Date; effectiveUntil: Date | null }

export function grantApplies(window: Window, uploadedAt: Date) {
  /* WHY: A same-millisecond upload never acquires new permission. When a model
     changes with consent still in place, that boundary belongs to the old one. */
  return uploadedAt > window.effectiveAfter && (!window.effectiveUntil || uploadedAt <= window.effectiveUntil)
}
