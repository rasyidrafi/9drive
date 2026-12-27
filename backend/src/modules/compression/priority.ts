const PRIORITY_STEP_MS = 60_000

export function compressionPriorityTime(job: { createdAt: Date; priority: number }): Date {
  return new Date(job.createdAt.getTime() - job.priority * PRIORITY_STEP_MS)
}
