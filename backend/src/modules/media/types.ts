import { createHash } from 'node:crypto'

// WHY: Worker execution must not load backend DB modules; keep the lease digest local.
export function leaseDigest(raw: string): string {
  return createHash('sha256').update(raw).digest('hex')
}

export const mediaTasks = ['image.thumbnail', 'video.thumbnail'] as const
export type MediaTask = typeof mediaTasks[number]
export const routingModes = ['prefer-external', 'prefer-built-in', 'external-only', 'built-in-only', 'any'] as const
export type WorkerIdentity = { id: string; userId: string | null }
export type MediaClaim = {
  id: string; task: MediaTask; lease: string; expiresAt: string
  mimeType: string; sizeBytes: string; profileVersion: number
}
export function isMediaTask(value: unknown): value is MediaTask {
  return mediaTasks.some(task => task === value)
}
export function mediaGrants(grants: unknown): MediaTask[] {
  if (!Array.isArray(grants)) return []
  const tasks: MediaTask[] = []
  for (const grant of grants as unknown[]) {
    if (typeof grant !== 'object' || grant === null || !('task' in grant) || !isMediaTask(grant.task)) return []
    tasks.push(grant.task)
  }
  return tasks
}
