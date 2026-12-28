import type { Prisma } from '@prisma/client'
import type { VideoReplacement } from '../compression/dependencies.js'
import { resultSourceVersion } from './result-source.js'
import { canonicalIdentity } from './canonical-preview.js'
import { parseFrameSamples } from './frame-samples.js'

/* WHY: A compressed frame is not byte-identical. Keep the original coordinate basis only
 * for the exact consented manifest, under the new proof and without extending its TTL. */
async function carryPreviews(tx: Prisma.TransactionClient, { replacement, digests }: {
  replacement: VideoReplacement; digests: string[]
}) {
  const { before, after, original, output } = replacement
  const scope = { userId: before.userId, fileId: before.id }
  if (before.provider !== 's3' || !digests.length) {
    await tx.aiCanonicalPreview.deleteMany({ where: scope })
    return
  }
  const proof = (info: typeof original) => JSON.stringify(['s3', info.observedEtag ?? info.etag, info.versionId ?? null, Number(info.size)])
  const key = { ...scope, digest: digests[0] }
  const previous = canonicalIdentity({ ...key, sourceVersion: resultSourceVersion(before), proof: proof(original) })
  const next = canonicalIdentity({ ...key, sourceVersion: resultSourceVersion(after), proof: proof(output) })
  const retained = { sourceVersion: previous.sourceVersion, digest: { in: digests }, expiresAt: { gt: new Date() } }
  await tx.aiCanonicalPreview.deleteMany({ where: { ...scope, NOT: retained } })
  await tx.aiCanonicalPreview.updateMany({ where: { ...scope, ...retained }, data: { sourceVersion: next.sourceVersion } })
}

/* DESIGN: Only the locked publication of this exact video can carry its analysis forward.
 * Keep lease identity, attempt, model, consent, result ID and People links unchanged. */
export async function preserveVideoFaces(tx: Prisma.TransactionClient, replacement: VideoReplacement) {
  const { before, after } = replacement
  const scope = { userId: before.userId, fileId: before.id, task: 'face.analysis', videoFaceConsent: true }
  const previous = resultSourceVersion(before)
  const sourceVersion = resultSourceVersion(after)
  const where = { ...scope, sourceVersion: previous, automaticRevoked: false, status: { in: ['queued', 'leased', 'completed'] } }
  const jobs = await tx.aiJob.findMany({ where, select: { id: true, frameDigests: true } })
  const published = { ...scope, sourceVersion: previous, jobId: { in: jobs.map(job => job.id) } }
  const results = await tx.aiResult.findMany({ where: published, select: { frameDigests: true } })
  await tx.aiJob.updateMany({ where, data: { sourceVersion } })
  await tx.aiResult.updateMany({ where: published, data: { sourceVersion } })
  const digests = [...jobs, ...results].flatMap(row => parseFrameSamples(row.frameDigests).map(frame => frame.digest))
  await carryPreviews(tx, { replacement, digests })
  /* WHY: Unclaimed jobs bind to the active object at claim. For a missing job only,
   * let the upload reconciler check original upload time, current grants and video consent. */
  if (!await tx.aiJob.count({ where: { fileId: before.id, userId: before.userId, task: scope.task } })) {
    await tx.file.updateMany({ where: { id: after.id, userId: after.userId, status: 'active', providerFileId: after.providerFileId },
      data: { aiAutomationProcessedAt: null } })
  }
}
