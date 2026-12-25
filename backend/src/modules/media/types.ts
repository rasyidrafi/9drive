export { tokenHash as leaseDigest } from '../workers/runtime.js'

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
  if (!Array.isArray(grants) || !grants.every(grant => isMediaTask(grant?.task))) return []
  return grants.map(grant => grant.task)
}
