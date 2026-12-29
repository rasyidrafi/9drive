import type { File } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { recoveryDirectory } from '../../config/recovery.js'
import { sourceVersion } from '../media/version.js'
import { recoveryEnabled, RECOVERY_POLICY_VERSION } from './job.js'

const active = new Set(['WAITING_SOURCE', 'QUEUED', 'LEASED', 'RETRY_WAIT'])
const stages = new Map([
  ['IDENTIFYING', 'identifying'], ['READING_SOURCE', 'reading'], ['RECOVERING', 'recovering'], ['PUBLISHING', 'verifying'],
])

type RecoveryStatus = { state: 'checking' | 'unavailable'; stage?: string; bytes?: string; totalBytes?: string }

export async function recoveryStatus(file: File): Promise<RecoveryStatus | undefined> {
  if (!recoveryEnabled() || recoveryDirectory() === undefined) return undefined
  const status = await prisma.mediaRecoveryJob.findFirst({ where: {
    userId: file.userId, fileId: file.id, sourceVersion: sourceVersion(file), policyVersion: RECOVERY_POLICY_VERSION,
    file: { status: 'active', deletedAt: null, user: { status: 'active' }, connectedAccount: { status: 'connected' } },
  }, select: { status: true, stage: true, progressBytes: true, progressTotalBytes: true } })
  if (status === null) return undefined
  if (status.status === 'UNAVAILABLE' || status.status === 'PROFILE_DEFERRED') return { state: 'unavailable' }
  if (!active.has(status.status)) return undefined
  return { state: 'checking', stage: status.stage === null ? undefined : stages.get(status.stage),
    bytes: status.progressBytes?.toString(), totalBytes: status.progressTotalBytes?.toString() }
}
