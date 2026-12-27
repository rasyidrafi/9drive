import { z } from 'zod'
import { findProfile } from './profiles.js'
import { grantSchema, grantsSchema, isModelAgnostic, matchesGrant, MAX_WORKER_GRANTS, taskSchema, type Grant } from './tasks.js'

// DESIGN: Only pending enrollments can leave the model to the worker.
const openGrant = z.strictObject({
  task: taskSchema.refine(isModelAgnostic),
  modelId: z.literal('').default(''),
  modelRevision: z.literal('').default(''),
})

export const enrollmentGrantsSchema = z.array(z.union([grantSchema, openGrant])).min(1).max(MAX_WORKER_GRANTS)
  .refine(rows => rows.every((row, index) => !rows.slice(0, index).some(other =>
    row.task === other.task && (!row.modelId || !other.modelId || matchesGrant(row, other)))))

export function isApprovedGrant(grant: Grant): boolean {
  return isModelAgnostic(grant.task) || findProfile(grant) !== undefined
}

export const approvedGrantsSchema = grantsSchema.refine(rows => rows.every(isApprovedGrant))

export function matchesEnrollment(allowed: Grant[], supplied: Grant[]) {
  // WHY: Schema uniqueness makes each approval consume exactly one concrete grant.
  return allowed.length === supplied.length && supplied.every(isApprovedGrant) && allowed.every(grant => supplied.some(input =>
    grant.modelId ? matchesGrant(grant, input) : grant.task === input.task && isModelAgnostic(grant.task)))
}
