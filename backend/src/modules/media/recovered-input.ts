import type { File, Prisma } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { HTTP } from '../../utils/http-status.js'
import { HttpError } from '../../utils/http-error.js'
import { recoveryObjectKey } from '../recovery/direct-key.js'
import { lookupRecoveryPresentation } from '../recovery/lookup.js'
import { requiresRecoveryPresentation } from '../recovery/restrictions.js'
import { sourceVersion, type MediaSource } from './version.js'

type Reader = Pick<Prisma.TransactionClient, 'mediaRecoveryJob'>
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
