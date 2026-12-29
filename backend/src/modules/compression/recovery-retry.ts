import { prisma } from '../../config/prisma.js'
import { maxImageBytes, maxVideoBytes } from './policy.js'
import { current, includeFile, inspectSource, type Job } from './provider.js'
import { reopenConfirmedJob } from './queue.js'
import { prepareImage } from './raster-source.js'
import { decodeView } from './validate-video-container.js'
import type { Asset } from './validate.js'
import type { Prisma } from '@prisma/client'

const legacyVideoLimit = 2_147_483_648n
const recoveryCriteria = {
  status: 'skipped', leaseHash: null, validationLeaseHash: null, objectId: null,
  OR: [
    { task: 'video.compress', errorCode: 'INPUT_SIZE', originalBytes: { gt: legacyVideoLimit, lte: maxVideoBytes } },
    { task: 'video.compress', mimeType: 'video/mp4', errorCode: 'NORMALIZATION_FAILED', originalBytes: { lte: maxVideoBytes } },
    { task: 'image.compress', mimeType: { in: ['image/webp', 'image/gif'] }, errorCode: 'NORMALIZATION_FAILED', originalBytes: { lte: maxImageBytes } },
  ],
} satisfies Prisma.CompressionJobWhereInput

const oldPixelLimit = 64_000_000
const inspectionTimeout = 60_000

async function affected(job: Job) {
  const store = current(job)
  if (job.errorCode === 'INPUT_SIZE') return true
  const info = await inspectSource(job)
  const source: Asset = { size: info.size, mimeType: job.mimeType,
    open: (start, end) => store.read(job.file, { id: info.id, etag: info.etag, start, end }) }
  const signal = AbortSignal.timeout(inspectionTimeout)
  if (job.task === 'image.compress') {
    const { meta, pages } = await prepareImage(source, signal)
    return pages > 1 && meta.width * meta.height > oldPixelLimit
  }
  let repaired = false
  await decodeView(source, { signal, onRemux: () => { repaired = true } })
  return repaired
}

export function candidates(cutoff: Date) {
  return { ...recoveryCriteria, updatedAt: { lt: cutoff }, file: { status: 'active', deletedAt: null, user: { status: 'active' } } }
}

export async function retryBeforeUpgrade(id: string, cutoff: Date) {
  const job = await prisma.compressionJob.findFirst({ where: { ...candidates(cutoff), id }, include: includeFile })
  if (!job || !(await affected(job))) return false
  const { updatedAt, userId, fileId, sourceVersion, errorCode, mode } = job
  return await reopenConfirmedJob({ id, updatedAt, userId, fileId, sourceVersion, errorCode, mode })
}
