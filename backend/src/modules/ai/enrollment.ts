import { z } from 'zod'
import { grantSchema, isModelAgnostic, matchesGrant, taskSchema, type Grant } from './tasks.js'

// Only pending enrollments can leave the model to the worker. Never use this
// schema as the capability check for an authenticated worker or a live lease.
const openGrant = z.strictObject({
  task: taskSchema.refine(isModelAgnostic),
  modelId: z.literal('').default(''),
  modelRevision: z.literal('').default(''),
})

export const enrollmentGrantsSchema = z.array(z.union([grantSchema, openGrant])).min(1).max(32)
  .refine(rows => rows.every((row, i) => !rows.slice(0, i).some(other =>
    row.task === other.task && (!row.modelId || !other.modelId || matchesGrant(row, other)))))

export function matchesEnrollment(allowed: Grant[], supplied: Grant[]) {
  // Both arrays are unique; an open task cannot coexist with another grant
  // for that task, so each approval consumes exactly one concrete capability.
  return allowed.length === supplied.length && allowed.every(grant => supplied.some(input =>
    grant.modelId ? matchesGrant(grant, input) : grant.task === input.task && isModelAgnostic(grant.task)))
}
