import { randomBytes } from 'node:crypto'
import { Router } from 'express'
import { requireAuth, authenticatedUser, type AuthRequest } from '../../middleware/auth.middleware.js'
import { prisma } from '../../config/prisma.js'
import { tokenHash } from '../workers/runtime.js'
import { conflict, inspectOutput, inspectSource } from './provider.js'
import { review } from './publication.js'
import { readClip } from './review-clips.js'
import { stream } from './streams.js'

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
  const check = async () => {
    const grant = await prisma.compressionJob.findFirst({ where: { id: req.params.id, previewHash: tokenHash(token),
      previewUntil: { gt: new Date() }, status: 'review' } })
    if (!grant || grant.previewSession === null || grant.previewSession === '' || !await prisma.userSession.findFirst({ where: { userId: grant.userId,
      id: grant.previewSession, revokedAt: null, expiresAt: { gt: new Date() } } })) conflict()
    return await review(grant.userId, grant.id)
  }
  const job = await check()
  if (job.task === 'video.compress') {
    const info = await readClip(job, kind)
    return await stream(res, { range: req.header('Range'), job, info, check })
  }
  const info = await (kind === 'original' ? inspectSource(job) : inspectOutput(job))
  await stream(res, { range: req.header('Range'), job, info, check })
})
