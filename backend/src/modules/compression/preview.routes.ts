import { randomBytes } from 'node:crypto'
import { Router } from 'express'
import { requireAuth, type AuthRequest } from '../../middleware/auth.middleware.js'
import { prisma } from '../../config/prisma.js'
import { tokenHash } from '../workers/runtime.js'
import { conflict, inspectOutput, inspectSource } from './provider.js'
import { review } from './publication.js'
import { stream } from './streams.js'

export const previewRouter = Router()
previewRouter.post('/jobs/:id/preview', requireAuth, async (req: AuthRequest, res) => {
  const user = req.user!
  const job = await review(user.id, String(req.params.id))
  const token = randomBytes(32).toString('hex')
  const saved = await prisma.compressionJob.updateMany({ where: { id: job.id, status: 'review', userId: user.id },
    data: { previewHash: tokenHash(token), previewSession: user.sessionId, previewUntil: new Date(Date.now() + 15 * 60_000) } })
  if (!saved.count) conflict()
  res.set('Cache-Control', 'private, no-store').json({ token })
})
for (const kind of ['original','output']) previewRouter.get(`/jobs/:id/${kind}`, async (req, res) => {
  const token = req.query.token
  if (typeof token !== 'string' || token.length !== 64) conflict()
  const check = async () => {
    const grant = await prisma.compressionJob.findFirst({ where: { id: req.params.id, previewHash: tokenHash(token),
      previewUntil: { gt: new Date() }, status: 'review' } })
    if (!grant?.previewSession || !await prisma.userSession.findFirst({ where: { userId: grant.userId,
      id: grant.previewSession, revokedAt: null, expiresAt: { gt: new Date() } } })) conflict()
    return review(grant.userId, grant.id)
  }
  const job = await check()
  await stream(req, res, job, await (kind === 'original' ? inspectSource(job) : inspectOutput(job)), check)
})
