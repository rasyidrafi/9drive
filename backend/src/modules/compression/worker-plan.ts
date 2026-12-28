import { z } from 'zod'
import { defaultProfileId, profileIdSchema, type CompressionProfile } from './profiles.js'
import { builtinRoutingId, MAX_ROUTING_WORKER_ID_LENGTH } from './routing.js'

const maxWorkers = 256
export const workerChoice = z.strictObject({
  workerId: z.string().min(1).max(MAX_ROUTING_WORKER_ID_LENGTH).refine(id => id !== builtinRoutingId),
  profileId: profileIdSchema,
})
export const preferencesSchema = z.array(workerChoice).max(maxWorkers).refine(rows =>
  rows.length === new Set(rows.map(row => row.workerId)).size)
export type WorkerChoice = z.infer<typeof workerChoice>
const planSchema = z.strictObject({ preferences: preferencesSchema, pinned: z.boolean().optional() })
export function readPlan(value?: string | null) {
  if (value == null) return { preferences: [], pinned: false }
  return planSchema.parse(JSON.parse(value))
}

type PlannedJob = { workerPlan?: string | null; task: string }
export function workerProfile(job: PlannedJob, workerId: string) {
  const plan = readPlan(job.workerPlan)
  const choice = plan.preferences.find(item => item.workerId === workerId)
  if (plan.pinned && !choice) return null
  return job.task === 'video.compress' ? choice?.profileId ?? defaultProfileId : defaultProfileId
}

export function higherPriority(job: PlannedJob, workerId: string) {
  const { preferences } = readPlan(job.workerPlan)
  const position = preferences.findIndex(item => item.workerId === workerId)
  return (position < 0 ? preferences : preferences.slice(0, position)).map(item => item.workerId)
}

export function offersProfile(worker: { profiles?: CompressionProfile[] }, id: string) {
  return id === defaultProfileId || worker.profiles?.some(profile => profile.id === id) === true
}
