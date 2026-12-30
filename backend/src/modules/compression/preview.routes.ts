import { randomBytes } from 'node:crypto'
import { Router } from 'express'
import { requireAuth, authenticatedUser, type AuthRequest } from '../../middleware/auth.middleware.js'
import { prisma } from '../../config/prisma.js'
import { tokenHash } from '../workers/runtime.js'
import { conflict, current, includeFile, inspectSource, inspectOutputForRead } from './provider.js'
import { GetObjectCommand } from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
import { withS3 } from './s3-object.js'
import { validationFingerprint } from './worker-proof.js'
import { assertOriginalPreviewAllowed } from '../verification/restrictions.js'
import { review } from './publication.js'
import { verifiedClip } from './review-clips.js'

const redirectStatus = 307
const previewSeconds = 45
const PREVIEW_TOKEN_BYTES = 32
const PREVIEW_TOKEN_HEX_LENGTH = 64
const PREVIEW_TTL_MS = 900_000

export const previewRouter = Router()
previewRouter.post('/jobs/:id/preview', requireAuth, async (req: AuthRequest, res) => {
  const user = authenticatedUser(req)
  const job = await review(user.id, String(req.params.id))
  const token = randomBytes(PREVIEW_TOKEN_BYTES).toString('hex')
  const saved = await prisma.compressionJob.updateMany({ where: { id: job.id, status: 'review', userId: user.id },
    data: { previewHash: tokenHash(token), previewSession: user.sessionId, previewUntil: new Date(Date.now() + PREVIEW_TTL_MS) } })
  if (!saved.count) conflict()
  res.set('Cache-Control', 'private, no-store').json({ token })
})
for (const kind of ['original','output'] as const) previewRouter.get(`/jobs/:id/${kind}`, async (req, res) => {
  const token = req.query.token
  if (typeof token !== 'string' || token.length !== PREVIEW_TOKEN_HEX_LENGTH) conflict()
  const check = async () => await checkPreview(req.params.id, token)
  const job = await check()
  if (kind === 'original') await assertOriginalPreviewAllowed(job.file)
  const url = await signedPreview(job, kind)
  const fresh = await check()
  if (fresh.workerProof !== job.workerProof || fresh.sourceVersion !== job.sourceVersion) conflict()
  if (kind === 'original') await assertOriginalPreviewAllowed(fresh.file)
  res.set('Cache-Control', 'private, no-store').set('Referrer-Policy', 'no-referrer').status(redirectStatus).set('Location', url).end()
})

async function checkPreview(id: string, token: string) {
    const grant = await prisma.compressionJob.findFirst({ where: { id, previewHash: tokenHash(token),
      previewUntil: { gt: new Date() }, status: 'review' } })
    if (!grant || grant.previewSession === null || grant.previewSession === '' || !await prisma.userSession.findFirst({ where: { userId: grant.userId,
      id: grant.previewSession, revokedAt: null, expiresAt: { gt: new Date() } } })) conflict()
    return await review(grant.userId, grant.id)
}

type PreviewJob = Awaited<ReturnType<typeof review>>

async function previewObject(job: PreviewJob, kind: 'original' | 'output') {
  // WHY: A verified clip is the review contract; a missing or stale clip falls back to the full object rather than failing the preview.
  const clip = job.task === 'video.compress' ? await verifiedClip(job, kind) : null
  return clip ?? (kind === 'original' ? await inspectSource(job) : await inspectOutputForRead(job))
}

async function signedPreview(job: PreviewJob, kind: 'original' | 'output') {
  if (job.file.provider !== 's3' || job.outputEtag === null || job.outputEtag === '' || job.workerProof !== validationFingerprint(job, job.outputEtag)) conflict()
  const object = await previewObject(job, kind)
  const url = await withS3(job.file, async ({ client, bucket }) => await getSignedUrl(client,
    new GetObjectCommand({ Bucket: bucket, Key: object.id, VersionId: object.versionId,
      ResponseContentType: object.mimeType, ResponseContentDisposition: job.mode === 'derivative' ? 'attachment' : 'inline', ResponseCacheControl: 'private, no-store' }),
    { expiresIn: previewSeconds }))
  const parsed = new URL(url)
  if (parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '') conflict()
  return url
}

async function retainedCopy(id: string, userId: string) {
  const job = await prisma.compressionJob.findFirst({ where: { id, userId, status: 'completed', mode: 'derivative',
    file: { userId, user: { status: 'active' }, pendingSha256: null, contentSha256: { not: null } } }, include: includeFile })
  if (!job) conflict()
  current(job)
  return job
}

previewRouter.post('/jobs/:id/derivative', requireAuth, async (req: AuthRequest, res) => {
  const { id: userId } = authenticatedUser(req)
  const job = await retainedCopy(String(req.params.id), userId)
  const url = await signedPreview(job, 'output')
  const fresh = await retainedCopy(job.id, userId)
  if (fresh.workerProof !== job.workerProof || fresh.objectId !== job.objectId) conflict()
  res.set('Cache-Control', 'private, no-store').json({ url })
})
