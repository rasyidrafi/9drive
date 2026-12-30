import type { File, Prisma } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { recoveryDeliveryEnabled } from '../../config/recovery.js'
import { HTTP } from '../../utils/http-status.js'
import { HttpError } from '../../utils/http-error.js'
import { recoveryObjectKey } from '../recovery/direct-key.js'
import { lookupRecoveryPresentation } from '../recovery/lookup.js'
import { recoveryPublication } from '../recovery/publication.js'
import { requiresRecoveryPresentation } from '../recovery/restrictions.js'
import { sourceVersion, type MediaSource } from './version.js'

type Reader = Pick<Prisma.TransactionClient, 'mediaRecoveryJob'>

export type RecoveryPresentationInput = {
  pin: string
  artifact: { key: string; bytes: number; mime: string; digest: string }
}

export function recoveredPin(pin: string | null | undefined) {
  return pin?.startsWith('recovery:') === true
}

function blocked() {
  return new HttpError(HTTP.NOT_FOUND, 'PREVIEW_UNAVAILABLE', 'This preview is not available.')
}

// WHY: Every lease and thumbnail receipt must name the exact repaired presentation.
// WHY: A regeneration changes its key even when the original file version is unchanged.
async function publication(file: File, db: Reader) {
  const ready = await lookupRecoveryPresentation(file, db)
  if (!ready || ready.outcome === 'NORMAL' || ready.outputMime !== file.mimeType) return undefined
  const { artifactKey, outputBytes, outputMime, outputDigest } = ready
  return { pin: `recovery:${artifactKey}:${outputDigest}`,
    artifact: { key: recoveryObjectKey(file, artifactKey), bytes: Number(outputBytes), mime: outputMime, digest: outputDigest } }
}

function presentationForRow(file: File, row: Parameters<typeof recoveryPublication>[0]): RecoveryPresentationInput | undefined {
  if (row.outcome !== 'REPAIRED' && row.outcome !== 'PARTIAL') return undefined
  const pub = recoveryPublication(row)
  if (!pub || pub.outputMime !== file.mimeType) return undefined
  return { pin: `recovery:${pub.artifactKey}:${pub.outputDigest}`,
    artifact: { key: recoveryObjectKey(file, pub.artifactKey), bytes: Number(pub.outputBytes), mime: pub.outputMime, digest: pub.outputDigest } }
}

export async function recoveryPresentationInput(file: File, db: Reader = prisma): Promise<RecoveryPresentationInput | undefined> {
  if (!recoveryDeliveryEnabled() || file.contentSha256 === null || file.contentSha256 === '' || file.pendingSha256 !== null) return undefined
  const rows = await db.mediaRecoveryJob.findMany({
    where: {
      userId: file.userId, fileId: file.id, sourceVersion: sourceVersion(file), sourceSha256: file.contentSha256,
      status: 'READY', artifactKey: { not: null }, outcome: { in: ['REPAIRED', 'PARTIAL'] },
      file: {
        id: file.id, userId: file.userId, provider: file.provider, connectedAccountId: file.connectedAccountId,
        providerFileId: file.providerFileId, checksum: file.checksum, sizeBytes: file.sizeBytes, mimeType: file.mimeType,
        status: 'active', deletedAt: null, pendingSha256: null, contentSha256: file.contentSha256,
        connectedAccount: { userId: file.userId, provider: file.provider, status: 'connected' }, user: { status: 'active' },
      },
    },
    orderBy: [{ policyVersion: 'desc' }, { completedAt: 'desc' }],
  })
  for (const row of rows) {
    const presentation = presentationForRow(file, row)
    if (presentation) return presentation
  }
  return undefined
}

export async function pinnedRecoveryPresentation(file: File, pin: string) {
  const current = await recoveryPresentationInput(file, prisma)
  if (!current || current.pin !== pin) throw blocked()
  return current.artifact
}

export async function cropRecoveryPin(file: File, db: Reader = prisma): Promise<string | null> {
  if (!await requiresRecoveryPresentation(file, db)) return null
  const current = await recoveryPresentationInput(file, db)
  if (!current) throw blocked()
  return current.pin
}

export async function cropRecoveryInput(
  file: File, db: Reader = prisma,
): Promise<{ pin: string | null; bytes: number; mime: string; artifact?: RecoveryPresentationInput['artifact'] }> {
  if (!await requiresRecoveryPresentation(file, db)) return { pin: null, bytes: Number(file.sizeBytes), mime: file.mimeType }
  const current = await recoveryPresentationInput(file, db)
  if (!current) throw blocked()
  return { pin: current.pin, bytes: current.artifact.bytes, mime: current.artifact.mime, artifact: current.artifact }
}

export async function thumbnailInput(file: File, db: Reader) {
  if (!await requiresRecoveryPresentation(file, db)) return { pin: null, bytes: file.sizeBytes }
  const result = await publication(file, db)
  return result && { pin: result.pin, bytes: BigInt(result.artifact.bytes) }
}

export async function pinnedRecoveryInput(file: File, pin: string | null) {
  const current = await publication(file, prisma)
  if (!current || current.pin !== pin) throw blocked()
  return current.artifact
}

export async function thumbnailPresentationPin(source: MediaSource) {
  if (!await requiresRecoveryPresentation(source)) return null
  const file = await prisma.file.findFirst({ where: {
    id: source.id, userId: source.userId, status: 'active', deletedAt: null, pendingSha256: null,
  } })
  if (!file || sourceVersion(source) !== sourceVersion(file)) throw blocked()
  const result = await publication(file, prisma)
  if (!result) throw blocked()
  return result.pin
}
