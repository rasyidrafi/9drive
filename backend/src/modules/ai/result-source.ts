import { createHash } from 'node:crypto'
import { mediaSourceSelect, type MediaSource } from '../media/version.js'

export type ResultSource = MediaSource & { compressedVersion: string | null }
export const resultSourceSelect = { ...mediaSourceSelect, compressedVersion: true } as const

// WHY: Placement/name/time are not content. Encode nullable fields without sentinel collisions.
export function resultSourceVersion(file: ResultSource): string {
  const keys = [file.id, file.userId, file.connectedAccountId, file.provider, file.providerFileId,
    String(file.sizeBytes), file.mimeType.toLowerCase(), file.checksum, file.compressedVersion]
  const identity = keys.map(key => key === null ? '-' : Buffer.from(key).toString('hex')).join(':')
  return createHash('sha256').update(identity).digest('hex')
}
