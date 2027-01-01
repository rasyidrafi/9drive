import { Prisma } from '@prisma/client'
import { aiConfig } from './config.js'
import { preparedInputCutoff, preparedVariant } from './prepared-input-policy.js'
import { MAX_STILL_BYTES } from './preview-policy.js'
import { resultSourceSelect, resultSourceVersion } from './result-source.js'

const identity = ({ fileId, sourceVersion, variant }: {
  fileId: string; sourceVersion: string; variant: string
}) => `${fileId}:${sourceVersion}:${variant}`

/* DESIGN: New automatic WebP work only. Keep the legacy claim path for already queued jobs,
 * manually requested work, and tasks whose inputs have different retention rules. */
export async function attachUploadPreparations(tx: Prisma.TransactionClient, { userId, jobs }: {
  userId: string; jobs: Prisma.AiJobCreateManyInput[]
}) {
  const after = preparedInputCutoff(aiConfig.preparedPreviewsAfter)
  if (!after || !jobs.length) return
  const files = await tx.file.findMany({ where: { userId, id: { in: [...new Set(jobs.map(job => job.fileId))] },
    mimeType: 'image/webp', sizeBytes: { gt: 0n, lte: MAX_STILL_BYTES }, uploadedAt: { gt: after } }, select: resultSourceSelect })
  const versions = new Map(files.map(file => [file.id, resultSourceVersion(file)]))
  const groups = new Map<string, Prisma.AiInputPreparationCreateManyInput>()
  const attached = jobs.flatMap(job => {
    const sourceVersion = versions.get(job.fileId)
    const variant = job.profileId === null && job.automatic === true ? preparedVariant(job.task) : undefined
    if (sourceVersion === undefined || variant === undefined) return []
    const preparation = { fileId: job.fileId, sourceVersion, variant }
    const key = identity(preparation)
    groups.set(key, { ...preparation, userId })
    return [{ key, job, sourceVersion }]
  })
  if (!groups.size) return
  const rows = [...groups.values()]
  await tx.aiInputPreparation.createMany({ data: rows, skipDuplicates: true })
  const stored = await tx.aiInputPreparation.findMany({ where: { userId,
    OR: rows.map(({ fileId, sourceVersion, variant }) => ({ fileId, sourceVersion, variant })) },
    select: { id: true, fileId: true, sourceVersion: true, variant: true } })
  const ids = new Map(stored.map(row => [identity(row), row.id]))
  for (const { key, job, sourceVersion } of attached) {
    const id = ids.get(key)
    if (id === undefined) throw new Error('Missing preparation after AI input admission')
    job.inputPreparationId = id
    job.sourceVersion = sourceVersion
  }
}

// WHY: Both the page filter and the lease's locked recheck use this predicate.
export const preparedInputReady = Prisma.sql`(j.input_preparation_id IS NULL OR EXISTS (
  SELECT 1 FROM ai_input_preparations ap WHERE ap.id = j.input_preparation_id
    AND ap.user_id = j.user_id AND ap.file_id = j.file_id AND ap.source_version = j.source_version
    AND ap.status = 'ready'))`
