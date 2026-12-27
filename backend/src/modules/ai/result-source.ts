import { createHash } from 'node:crypto'
import { Prisma } from '@prisma/client'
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

// DESIGN: Same encoding as resultSourceVersion, for authoritative eligibility before paging.
export function resultSourceVersionSql() {
  return Prisma.sql`SHA2(CONCAT_WS(':', LOWER(HEX(f.id)), LOWER(HEX(f.user_id)),
    LOWER(HEX(f.connected_account_id)), LOWER(HEX(f.provider)), LOWER(HEX(f.provider_file_id)),
    LOWER(HEX(CAST(f.size_bytes AS CHAR))), LOWER(HEX(LOWER(f.mime_type))),
    COALESCE(LOWER(HEX(f.checksum)), '-'), COALESCE(LOWER(HEX(f.compressedVersion)), '-')), 256)`
}
