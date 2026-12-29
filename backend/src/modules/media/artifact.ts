import type { MediaJob } from '@prisma/client'
import { maxResultBytes } from './profile.js'
import { leaseDigest } from './types.js'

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
