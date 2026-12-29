import type { File, Prisma } from '@prisma/client'
import { HTTP } from '../../utils/http-status.js'
import { HttpError } from '../../utils/http-error.js'
import { sourceVersion } from '../media/version.js'

type RecoveryState = { previewRestricted?: boolean | number | bigint; status: string; outcome: string | null; sourceSha256: string | null; sourceBytes: bigint }

export function recoveryAllowsReplacement(file: Pick<File, 'contentSha256' | 'pendingSha256' | 'sizeBytes'>, state: RecoveryState | undefined): boolean {
  if (state === undefined) return true
  if (Boolean(state.previewRestricted)) return false
  return file.pendingSha256 === null && file.contentSha256 !== null && state.sourceSha256 === file.contentSha256 &&
    state.sourceBytes === file.sizeBytes && ((state.status === 'READY' && state.outcome === 'NORMAL') ||
      (state.status === 'NOT_MEDIA' && state.outcome === 'NOT_MEDIA'))
}

// WHY: The caller must hold the file row lock, also used by recovery registration.
export async function fenceRecoveryReplacement(tx: Prisma.TransactionClient, file: File): Promise<void> {
  const version = sourceVersion(file)
  const rows = await tx.$queryRaw<RecoveryState[]>`SELECT status, outcome, preview_restricted AS previewRestricted, source_sha256 AS sourceSha256, source_bytes AS sourceBytes
    FROM media_recovery_jobs WHERE user_id = ${file.userId} AND file_id = ${file.id} AND source_version = ${version}
    ORDER BY policy_version DESC LIMIT 1 FOR UPDATE`
  if (!recoveryAllowsReplacement(file, rows[0])) {
    throw new HttpError(HTTP.CONFLICT, 'COMPRESSION_RECOVERY_FENCE', 'Recovery must confirm this source is normal before replacement.')
  }
}
