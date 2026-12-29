import { Prisma } from '@prisma/client'

// DESIGN: Same encoding as resultSourceVersion, for authoritative eligibility before paging.
export function resultSourceVersionSql() {
  return Prisma.sql`SHA2(CONCAT_WS(':', LOWER(HEX(f.id)), LOWER(HEX(f.user_id)),
    LOWER(HEX(f.connected_account_id)), LOWER(HEX(f.provider)), LOWER(HEX(f.provider_file_id)),
    LOWER(HEX(CAST(f.size_bytes AS CHAR))), LOWER(HEX(LOWER(f.mime_type))),
    COALESCE(LOWER(HEX(f.checksum)), '-'), COALESCE(LOWER(HEX(f.compressedVersion)), '-')), 256)`
}
