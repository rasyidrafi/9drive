import type { Prisma } from '@prisma/client'
import { z } from 'zod'
import type { BrowserArtifact } from '../s3/browser-artifacts.js'

const maxOwnerIdLength = 36
export const maxBatch = 40
export const maxBatchBytes = 4_194_304
export const maxGalleryBytes = 2_097_152
export const maxManualBytes = 8_388_608
export const maxFaceBytes = 262_144
export const revisionSchema = z.string().regex(/^[a-f0-9]{64}$/)
export const targetSchema = z.strictObject({
  userId: z.string().min(1).max(maxOwnerIdLength),
  kind: z.enum(['gallery', 'people']),
  id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  frame: z.int().nonnegative().optional(),
  ignored: z.boolean().optional(),
})
export type Target = z.infer<typeof targetSchema>
export type ReplicaClass = Target['kind']
export type Cover = {
  target: Target
  revision: string
  artifact: BrowserArtifact
  task: 'image.thumbnail' | 'video.thumbnail' | 'video.frame' | 'people.thumbnail'
}
export type Scope = { userId: string; sessionId?: string }
export type Resolution = { db: Prisma.TransactionClient; scope: Scope; targets: Target[] }
export type Resolver = (input: Resolution) => Promise<(Cover | undefined)[]>

export function byteLimit(task: Cover['task']) {
  if (task === 'people.thumbnail') return maxFaceBytes
  return task === 'video.frame' ? maxManualBytes : maxGalleryBytes
}
