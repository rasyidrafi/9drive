import { z } from 'zod'
import { processingObjectKey } from '../workers/processing-object.js'
import type { MediaJob } from '@prisma/client'
import { maxResultBytes } from './profile.js'
import { leaseDigest } from './types.js'

const MAX_FRAME_KEY_LENGTH = 512
const MAX_FRAME_BYTES = 8_388_608
const frameReceipt = z.strictObject({ key: z.string().max(MAX_FRAME_KEY_LENGTH), mime: z.literal('image/webp'),
  bytes: z.number().int().positive().max(MAX_FRAME_BYTES), digest: z.string().regex(/^[a-f0-9]{64}$/) })

export function overrideArtifact(kind: 'thumbnail' | 'poster', value: unknown) {
  const receipt = frameReceipt.safeParse(value)
  if (!receipt.success) return null
  const { key, digest } = receipt.data
  const id = key.split('/')[2]
  if (!id || !z.guid().safeParse(id).success || key !== processingObjectKey({ jobId: id, name: `${kind}.webp`, digest })) return null
  return receipt.data
}

// WHY: A retry under the same lease can reconcile a conditional PUT. Regeneration under a new lease gets a fresh key.
export function thumbnailKey({ id, lease, digest }: { id: string; lease: string; digest: string }) {
  const generation = leaseDigest(`thumbnail-object:${lease}`)
  return `.9drive-private/thumb/${id}/${generation}/${digest}.webp`
}

export function thumbnailArtifact(row: Pick<MediaJob, 'id' | 'outputKey' | 'outputBytes'> | null) {
  if (row?.outputKey == null || row.outputBytes === null || !Number.isSafeInteger(row.outputBytes) ||
      row.outputBytes <= 0 || row.outputBytes > maxResultBytes) return null
  const prefix = `.9drive-private/thumb/${row.id}/`
  if (!row.outputKey.startsWith(prefix)) return null
  const digest = /^[a-f0-9]{64}\/([a-f0-9]{64})\.webp$/.exec(row.outputKey.slice(prefix.length))?.[1]
  return digest === undefined ? null : { key: row.outputKey, bytes: row.outputBytes, digest, mime: 'image/webp' }
}
